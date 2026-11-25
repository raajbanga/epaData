import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  getCampdPublishedYear,
  GRANULARITIES,
} from "~/lib/campd-reporting-period";
import {
  maxReported,
  sumReported,
  totalsAndRates,
} from "~/lib/emissions-metrics";
import {
  AUDIT_SORT_FIELDS,
  campdRetrievalSchema,
  DEFAULT_FILTERS,
  facilityFilterSchema,
  isRankMetric,
  multiValueOptions,
  SORT_FIELDS,
  RANGE_FIELDS,
  UNIT_SORT_FIELDS,
  type FacilityFilters,
  type FilterInput,
  type RankMetric,
  type SortDirection,
  type SortField,
  type UnitSortField,
} from "~/lib/facility-filters";
import { env } from "~/env";
import { parseDescription, type Metric } from "~/lib/describe-search";
import {
  hasAirQualityControls,
  isOperatingStatus,
} from "~/lib/plant-narrative";
import { uniqueStrings } from "~/lib/utils";
import { createTRPCRouter, publicProcedure } from "~/server/api/trpc";
import {
  fetchGranularEmissionsForFacility,
  getCampdRetrievalOptions,
  previewCampdAnnual,
  resolveCampdPublishedThrough,
  syncCampdAnnualEmissions,
} from "~/server/campd/client";
import { type db as Database, distinctList } from "~/server/db";
import { llmFallback } from "~/server/llm-search";
import {
  annualRecords,
  dataAuditLogs,
  datasets,
  facilities,
  units,
} from "~/server/db/schema";

/** The Year filter or year range as a clause on annual_records; empty for every year. */
function yearClause(f: FilterInput) {
  const bound = (op: string, year?: number) =>
    year === undefined
      ? sql``
      : sql` AND "annual_records"."year" ${sql.raw(op)} ${year}`;
  const year = filterYear(f);
  return year === undefined
    ? sql`${bound(f.yearMinStrict ? ">" : ">=", toNumber(f.yearMin))}${bound(f.yearMaxStrict ? "<" : "<=", toNumber(f.yearMax))}`
    : bound("=", year);
}

/** Correlated per-facility subqueries over child tables; record totals cover `years` (a yearClause), else all years. */
const facilityMetrics = (years: SQL = sql``) => ({
  unitCount: sql<number>`(
    SELECT COUNT(*) FROM "units" WHERE "units"."facility_id" = "facilities"."id"
  )`,
  totalCapacityMW: sql<number | null>`(
    SELECT ROUND(CAST(SUM("units"."nameplate_capacity_mw") AS NUMERIC), 1)
    FROM "units" WHERE "units"."facility_id" = "facilities"."id"
  )`,
  totalCo2Tons: sql<number | null>`(
    SELECT ROUND(CAST(SUM("annual_records"."co2_mass_tons") AS NUMERIC), 0)
    FROM "annual_records" WHERE "annual_records"."facility_id" = "facilities"."id"${years}
  )`,
});

const perFacility = (years?: SQL) => {
  const m = facilityMetrics(years);
  return {
    unitCount: m.unitCount.as("unit_count"),
    totalCapacityMW: m.totalCapacityMW.as("total_capacity_mw"),
    totalCo2Tons: m.totalCo2Tons.as("total_co2_tons"),
  };
};

/** A facility's primary fuel: that of its largest unit that reports one. */
const largestUnitFuel = sql<string | null>`(
  SELECT "units"."primary_fuel" FROM "units"
  WHERE "units"."facility_id" = "facilities"."id" AND "units"."primary_fuel" IS NOT NULL AND "units"."primary_fuel" != ''
  ORDER BY "units"."nameplate_capacity_mw" DESC NULLS LAST LIMIT 1
)`;

const facilitySortColumns = (years?: SQL) => {
  const m = facilityMetrics(years);
  return {
    name: facilities.name,
    id: facilities.id,
    capacity: m.totalCapacityMW,
    co2: m.totalCo2Tons,
  } satisfies Record<SortField, unknown>;
};

const UNIT_SORT_COLUMNS = {
  facility: facilities.name,
  unitId: units.unitId,
  state: facilities.stateCode,
  year: annualRecords.year,
  capacity: units.nameplateCapacityMW,
  operatingHours: annualRecords.operatingHours,
  grossGenerationMWh: annualRecords.grossGenerationMWh,
  heatInputMMBtu: annualRecords.heatInputMMBtu,
  co2MassTons: annualRecords.co2MassTons,
  so2MassTons: annualRecords.so2MassTons,
  noxMassTons: annualRecords.noxMassTons,
  co2Intensity: annualRecords.co2IntensityLbsMWh,
  heatRate: annualRecords.heatRateMMBtuMWh,
} satisfies Record<UnitSortField, SQLiteColumn>;

/** One page of `rows` plus the total from `total` (both built over the same ranked subquery and filter). */
async function pageOf<T>(
  rows: { limit(n: number): { offset(n: number): PromiseLike<T[]> } },
  total: PromiseLike<{ total: number }[]>,
  { page, pageSize }: { page: number; pageSize: number },
) {
  const totalCount = (await total)[0]?.total ?? 0;
  const items = await rows.limit(pageSize).offset((page - 1) * pageSize);
  return { items, totalCount, totalPages: Math.ceil(totalCount / pageSize) };
}

const pagingSchema = {
  page: z.number().min(1).default(1),
  pageSize: z.number().min(5).max(100).default(10),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
};

/**
 * Ranking: ROW_NUMBER() over the sort order (NULLs last, `tiebreak` for a stable order),
 * restarting per state when a Top N ranks per state. Rows are paged in rank order.
 */
const rankOver = (
  sortExpr: SQL | SQLiteColumn,
  dir: SortDirection,
  tiebreak: SQLiteColumn,
  byState: boolean,
) =>
  sql<number>`ROW_NUMBER() OVER (${
    byState ? sql`PARTITION BY ${facilities.stateCode} ` : sql``
  }ORDER BY ${sortExpr} IS NULL, ${sortExpr} ${sql.raw(dir.toUpperCase())}, ${tiebreak})`.as(
    "rank",
  );

/** Whether a Top N ranks within each state (the grouping means nothing without a Top N). */
const perState = ({ topN, rankGroup }: FilterInput) =>
  rankGroup === "state" && Number(topN) > 0;

/**
 * A ranked view's rows in rank order (grouped by state when a Top N ranks per state) and its row
 * count, for paging (`pageOf`) or a full CSV. The rank is only the row's position in the table's
 * sort: which rows a Top N keeps is part of the filter (`topSelection`).
 */
function rankedView<
  T extends Parameters<ReturnType<typeof Database.select>["from"]>[0] & {
    rank: SQL.Aliased<number>;
    stateCode: SQLiteColumn;
  },
>(database: typeof Database, ranked: T, input: FilterInput) {
  const orderBy = perState(input)
    ? [asc(ranked.stateCode), asc(ranked.rank)]
    : [asc(ranked.rank)];
  return {
    ranked,
    rows: () =>
      database
        .select()
        .from(ranked)
        .orderBy(...orderBy),
    total: () => database.select({ total: count() }).from(ranked),
  };
}

/**
 * A dataset whose records were all taken over by a later sync or upload. Kept as history.
 * Uploads count only when they wrote annual records (facility files own none by design);
 * retrievals that matched nothing are never marked. Qualified by hand: single-table selects
 * drop table prefixes, which would bind "id" to annual_records inside the subquery.
 */
const isSuperseded = sql<boolean>`("datasets"."valid_records" > 0 AND ("datasets"."source" = 'API'
  OR COALESCE("datasets"."inserted_records", 0) + COALESCE("datasets"."updated_records", 0) + COALESCE("datasets"."unchanged_records", 0) > 0)
  AND NOT EXISTS (SELECT 1 FROM "annual_records" WHERE "annual_records"."dataset_id" = "datasets"."id"))`;

/** File name of the upload a CAMPD sync took the record over from (hand-qualified like isSuperseded). */
const supersededUpload = sql<
  string | null
>`(SELECT "original_filename" FROM "datasets" "su" WHERE "su"."id" = "annual_records"."superseded_upload_id")`;

const notBlank = (col: SQLiteColumn) =>
  sql`${col} IS NOT NULL AND CAST(${col} AS TEXT) != ''`;

const active = (v?: string): v is string => Boolean(v?.trim()) && v !== "ALL";

/** Case-insensitive substring match, for multi-valued unit columns ("Coal" matches "Coal, Pipeline Natural Gas"). */
const contains = (col: SQLiteColumn, value: string) =>
  sql`lower(${col}) LIKE ${`%${value.trim().toLowerCase()}%`}`;

/** "1,000" / " 5e5 " → number; undefined when blank or not a number. */
function toNumber(v?: string) {
  const trimmed = v?.replace(/,/g, "").trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

const filterYear = (f: FilterInput) =>
  active(f.year) ? toNumber(f.year) : undefined;

/** Conditions on the facility row. */
function facilityConditions(f: FilterInput): SQL[] {
  const conditions: SQL[] = [];
  if (active(f.stateCode)) {
    conditions.push(eq(facilities.stateCode, f.stateCode));
  }
  if (active(f.nercRegion)) {
    conditions.push(eq(facilities.nercRegion, f.nercRegion));
  }
  if (active(f.county)) conditions.push(eq(facilities.county, f.county));
  const facilityId = toNumber(f.facilityId);
  if (facilityId !== undefined) {
    conditions.push(eq(facilities.id, facilityId));
  }
  const search = f.search?.trim();
  if (search) {
    const term = `%${search.toLowerCase()}%`;
    const textCond = sql`(lower(${facilities.name}) LIKE ${term} OR lower(${facilities.county}) LIKE ${term} OR lower(${facilities.ownerOperator}) LIKE ${term})`;
    const num = Number.parseInt(search, 10);
    conditions.push(
      Number.isNaN(num)
        ? textCond
        : sql`(${facilities.id} = ${num} OR ${textCond})`,
    );
  }
  return conditions;
}

/** Conditions on the unit's attributes; fuels and unit type match by "contains". */
function unitConditions(f: FilterInput): SQL[] {
  const conditions: SQL[] = [];
  if (f.unitId?.trim()) {
    conditions.push(
      sql`lower(${units.unitId}) = ${f.unitId.trim().toLowerCase()}`,
    );
  }
  const containsFilters = [
    [units.primaryFuel, f.primaryFuel],
    [units.secondaryFuel, f.secondaryFuel],
    [units.unitType, f.unitType],
  ] as const;
  for (const [col, value] of containsFilters) {
    if (active(value)) conditions.push(contains(col, value));
  }
  const capMin = toNumber(f.capacityMin);
  const capMax = toNumber(f.capacityMax);
  const capacity = units.nameplateCapacityMW;
  if (capMin !== undefined)
    conditions.push(
      f.capacityMinStrict ? gt(capacity, capMin) : gte(capacity, capMin),
    );
  if (capMax !== undefined)
    conditions.push(
      f.capacityMaxStrict ? lt(capacity, capMax) : lte(capacity, capMax),
    );
  // Prefix match: "Retired" must not catch "Operating (Retired 04/15/2016)".
  if (active(f.operatingStatus)) {
    conditions.push(
      sql`lower(${units.operatingStatus}) LIKE ${`${f.operatingStatus.trim().toLowerCase()}%`}`,
    );
  }
  return conditions;
}

/** `datasets.source` values behind each Origin filter choice. */
const ORIGIN_SOURCES: Record<string, string[]> = {
  API: ["API"],
  UPLOAD: ["BULK_CSV", "BULK_EXCEL"],
};

/**
 * Conditions on the unit-year record: reporting year, controls as reported that year ("contains"),
 * origin, and min/max ranges.
 */
function recordConditions(f: FilterInput): SQL[] {
  const conditions: SQL[] = [];
  const controlFilters = [
    [annualRecords.so2Controls, f.so2Control],
    [annualRecords.noxControls, f.noxControl],
    [annualRecords.pmControls, f.pmControl],
  ] as const;
  for (const [col, value] of controlFilters) {
    if (active(value)) conditions.push(contains(col, value));
  }
  // Programs are a ", "-separated list: match a whole code ("CSNOX" must not catch "CSNOXOS").
  if (active(f.programCode)) {
    conditions.push(
      sql`(', ' || ${annualRecords.programCode} || ',') LIKE ${`%, ${f.programCode.trim()},%`}`,
    );
  }
  const year = filterYear(f);
  if (year !== undefined) conditions.push(eq(annualRecords.year, year));
  const sources = active(f.origin) ? ORIGIN_SOURCES[f.origin] : undefined;
  if (sources) {
    // Hand-qualified: this also runs inside single-table selects, where "id" would bind to annual_records.
    conditions.push(
      sql`"annual_records"."dataset_id" IN (SELECT "datasets"."id" FROM "datasets" WHERE "datasets"."source" IN ${sources})`,
    );
  }
  // Unit-years flagged with a given rule and/or severity (hand-qualified for the same reason).
  const flag = active(f.auditFlag) ? f.auditFlag : undefined;
  const severity = active(f.auditSeverity) ? f.auditSeverity : undefined;
  if (flag ?? severity) {
    conditions.push(
      sql`EXISTS (SELECT 1 FROM "data_audit_logs" WHERE "data_audit_logs"."annual_record_id" = "annual_records"."id"${flag ? sql` AND "data_audit_logs"."flag_type" = ${flag}` : sql``}${severity ? sql` AND "data_audit_logs"."severity" = ${severity}` : sql``})`,
    );
  }
  for (const { key } of RANGE_FIELDS) {
    if (key === "capacity") continue; // a unit attribute (unitConditions)
    const min = toNumber(f[`${key}Min`]);
    const max = toNumber(f[`${key}Max`]);
    const column = annualRecords[key];
    if (min !== undefined) {
      conditions.push(
        f[`${key}MinStrict`] ? gt(column, min) : gte(column, min),
      );
    }
    if (max !== undefined) {
      conditions.push(
        f[`${key}MaxStrict`] ? lt(column, max) : lte(column, max),
      );
    }
  }
  return conditions;
}

/** GROUP_CONCAT of fuels, some of which hold several themselves ("Coal, Natural Gas"). */
export const splitFuels = (raw: string | null) => [
  ...new Set((raw ?? "").split(",").flatMap((s) => s.trim() || [])),
];

/** The filters without their Top N: what a ranking ranks. */
const unranked = (f: FilterInput): FilterInput => ({ ...f, topN: "ALL" });

/** Σ numerator × scale / Σ denominator over the unit-years that report both (denominator > 0). */
const pooledRatio = (
  num: SQL | SQLiteColumn,
  den: SQL | SQLiteColumn,
  scale: number,
) =>
  sql`SUM(CASE WHEN ${den} > 0 AND ${num} IS NOT NULL THEN ${num} END) * ${scale} / NULLIF(SUM(CASE WHEN ${den} > 0 AND ${num} IS NOT NULL THEN ${den} END), 0)`;

/** A facility's ranking value over its matching unit-years (one GROUP BY facility). */
const facilityRankValue = (metric: RankMetric): SQL => {
  const { co2MassTons, grossGenerationMWh, heatInputMMBtu, noxMassTons } =
    annualRecords;
  switch (metric) {
    case "capacity":
      return sql`MAX(${facilityMetrics().totalCapacityMW})`;
    case "co2Intensity":
      return pooledRatio(co2MassTons, grossGenerationMWh, 2000);
    case "heatRate":
      return pooledRatio(heatInputMMBtu, grossGenerationMWh, 1);
    case "noxRate":
      return pooledRatio(noxMassTons, heatInputMMBtu, 2000);
    default:
      return sql`SUM(${annualRecords[metric]})`;
  }
};

/** A unit-year's ranking value: its column, or NOₓ rate (lb/MMBtu) computed like Analyze's. */
const unitRankValue = (metric: RankMetric): SQL | SQLiteColumn =>
  metric === "noxRate"
    ? sql`CASE WHEN ${annualRecords.heatInputMMBtu} > 0 THEN ${annualRecords.noxMassTons} * 2000.0 / ${annualRecords.heatInputMMBtu} END`
    : UNIT_SORT_COLUMNS[metric];

/**
 * Top N as part of the selection, so Explore, Map, Analyze, and every download keep the same
 * rows: the first N facilities (their unit-years added up) or unit-years by `topBy`, highest or
 * lowest first, overall or per state, among the rows matching the other filters. Returns the kept
 * IDs as a subquery with columns "id" (facility or unit-year) and "facility_id"; undefined
 * without Top N. Hand-qualified SQL: it runs inside single-table selects too.
 */
function topSelection(f: FilterInput) {
  const n = Number(f.topN);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  const metric: RankMetric =
    f.topBy && isRankMetric(f.topBy) ? f.topBy : "co2MassTons";
  const dir = sql.raw(f.topDir === "asc" ? "ASC" : "DESC");
  const level = f.topLevel === "unit" ? "unit" : "facility";
  const where = and(...unitYearConditions(unranked(f)));
  const joined = sql`FROM "annual_records"
    INNER JOIN "units" ON "annual_records"."unit_internal_id" = "units"."id"
    INNER JOIN "facilities" ON "annual_records"."facility_id" = "facilities"."id"
    WHERE ${where ?? sql`TRUE`}`;
  const partition = perState(f) ? sql`PARTITION BY "state_code" ` : sql``;
  const rows =
    level === "unit"
      ? sql`SELECT "annual_records"."id" AS "id", "annual_records"."facility_id" AS "facility_id",
          "facilities"."state_code" AS "state_code", ${unitRankValue(metric)} AS "value" ${joined}`
      : sql`SELECT "annual_records"."facility_id" AS "id", "annual_records"."facility_id" AS "facility_id",
          MAX("facilities"."state_code") AS "state_code", ${facilityRankValue(metric)} AS "value" ${joined}
          GROUP BY "annual_records"."facility_id"`;
  const kept = sql`SELECT "id", "facility_id" FROM (
    SELECT "id", "facility_id", ROW_NUMBER() OVER (${partition}ORDER BY "value" IS NULL, "value" ${dir}, "id") AS "top_rank"
    FROM (${rows})
  ) WHERE "top_rank" <= ${n}`;
  return { level, kept } as const;
}

/** Top N on unit-year rows: the kept unit-years, or the unit-years of the kept facilities. */
function topUnitYearCondition(f: FilterInput): SQL[] {
  const top = topSelection(f);
  if (!top) return [];
  return top.level === "unit"
    ? [sql`"annual_records"."id" IN (SELECT "id" FROM (${top.kept}))`]
    : [sql`"annual_records"."facility_id" IN (SELECT "id" FROM (${top.kept}))`];
}

/** Top N on facility rows: the kept facilities, or those with a kept unit-year. */
function topFacilityCondition(f: FilterInput): SQL[] {
  const top = topSelection(f);
  if (!top) return [];
  return [sql`"facilities"."id" IN (SELECT "facility_id" FROM (${top.kept}))`];
}

/** Unit-year filter over annual_records ⨝ units ⨝ facilities (Units view, exports, Analyze). */
export const unitYearConditions = (f: FilterInput): SQL[] => [
  ...facilityConditions(f),
  ...unitConditions(f),
  ...recordConditions(f),
  ...topUnitYearCondition(f),
];

/**
 * Facility-level filter (Facilities + Map views). Unit and unit-year filters keep facilities with at
 * least one matching unit(-year). IN-subqueries instead of joins: single-table selects render
 * columns unqualified, which a join would make ambiguous.
 */
function filterConditions(f: FilterInput = {}): SQL[] {
  const conditions = facilityConditions(f);
  const unit = unitConditions(f);
  const record = recordConditions(f);
  const unitIds = unit.length
    ? sql`${annualRecords.unitInternalId} IN (SELECT ${units.id} FROM ${units} WHERE ${and(...unit)})`
    : undefined;
  if (record.length) {
    conditions.push(
      sql`${facilities.id} IN (SELECT ${annualRecords.facilityId} FROM ${annualRecords} WHERE ${and(...record, unitIds)})`,
    );
  } else if (unit.length) {
    conditions.push(
      sql`${facilities.id} IN (SELECT ${units.facilityId} FROM ${units} WHERE ${and(...unit)})`,
    );
  }
  conditions.push(...topFacilityCondition(f));
  return conditions;
}

/**
 * Facilities matching the filters, ranked by the sort. Shared by the Facilities view (paged)
 * and the CSV export (every row).
 */
export function rankedFacilities(
  database: typeof Database,
  input: FilterInput & { sortBy: SortField; sortDir: SortDirection },
) {
  const { sortBy, sortDir } = input;
  const yearRecords = yearClause(input);
  const ranked = database
    .select({
      id: facilities.id,
      name: facilities.name,
      stateCode: facilities.stateCode,
      county: facilities.county,
      nercRegion: facilities.nercRegion,
      sourceCategory: facilities.sourceCategory,
      ownerOperator: facilities.ownerOperator,
      ...perFacility(yearRecords),
      primaryFuelsRaw: sql<string | null>`(
        SELECT ${distinctList(sql`"units"."primary_fuel"`)} FROM "units" WHERE "units"."facility_id" = "facilities"."id" AND "units"."primary_fuel" IS NOT NULL AND "units"."primary_fuel" != ''
      )`.as("primary_fuels_raw"),
      carbonIntensityLbsMWh: sql<number | null>`(
        SELECT ROUND(${pooledRatio(sql`"annual_records"."co2_mass_tons"`, sql`"annual_records"."gross_generation_mwh"`, 2000)})
        FROM "annual_records" WHERE "annual_records"."facility_id" = "facilities"."id"${yearRecords}
      )`.as("carbon_intensity_lbs_mwh"),
      controlledUnitsCount: sql<number>`(
        SELECT COUNT(*) FROM "units" WHERE "units"."facility_id" = "facilities"."id" AND (TRIM(COALESCE("units"."so2_controls", '')) != '' OR TRIM(COALESCE("units"."nox_controls", '')) != '' OR TRIM(COALESCE("units"."pm_controls", '')) != '' OR TRIM(COALESCE("units"."hg_controls", '')) != '')
      )`.as("controlled_units_count"),
      totalOperatingHours: sql<number | null>`(
        SELECT ROUND(CAST(SUM("annual_records"."operating_hours") AS NUMERIC), 0) FROM "annual_records" WHERE "annual_records"."facility_id" = "facilities"."id"${yearRecords}
      )`.as("total_operating_hours"),
      // The busiest unit's hours in the latest year in scope: the dispatch measure behind the plant role (same as the detail dialog).
      peakUnitHours: sql<number | null>`(
        SELECT "annual_records"."operating_hours" FROM "annual_records" WHERE "annual_records"."facility_id" = "facilities"."id"${yearRecords}
        ORDER BY "annual_records"."year" DESC, "annual_records"."operating_hours" DESC NULLS LAST LIMIT 1
      )`.as("peak_unit_hours"),
      rank: rankOver(
        facilitySortColumns(yearRecords)[sortBy],
        sortDir,
        facilities.id,
        perState(input),
      ),
    })
    .from(facilities)
    .where(and(...filterConditions(input)))
    .as("ranked");
  return rankedView(database, ranked, input);
}

/**
 * Unit-years (annual_records ⨝ units ⨝ facilities) matching the filters and `scope`, ranked by the
 * sort. Shared by the Units view (paged) and the CSV exports (every row).
 */
export function rankedUnitYears(
  database: typeof Database,
  input: FilterInput & { sortBy: UnitSortField; sortDir: SortDirection },
  scope: SQL[] = [],
) {
  const { sortBy, sortDir } = input;
  const ranked = database
    .select({
      id: annualRecords.id,
      unitInternalId: annualRecords.unitInternalId,
      facilityId: annualRecords.facilityId,
      facilityName: facilities.name,
      stateCode: facilities.stateCode,
      county: facilities.county,
      unitId: units.unitId,
      unitType: units.unitType,
      primaryFuel: units.primaryFuel,
      secondaryFuel: units.secondaryFuel,
      // Controls and programs as reported for this year; the unit holds the latest values.
      so2Controls: annualRecords.so2Controls,
      noxControls: annualRecords.noxControls,
      pmControls: annualRecords.pmControls,
      hgControls: annualRecords.hgControls,
      programCode: annualRecords.programCode,
      operatingStatus: units.operatingStatus,
      commercialOpDate: units.commercialOpDate,
      retirementDate: units.retirementDate,
      nameplateCapacityMW: units.nameplateCapacityMW,
      year: annualRecords.year,
      datasetId: annualRecords.datasetId,
      origin: datasets.source,
      datasetImportedAt: datasets.importedAt,
      // Aliased: an unaliased datasets.name would collide with facilities.name in the subquery.
      datasetName: sql<string | null>`${datasets.name}`.as("dataset_name"),
      supersededUpload: supersededUpload.as("superseded_upload"),
      operatingHours: annualRecords.operatingHours,
      grossGenerationMWh: annualRecords.grossGenerationMWh,
      heatInputMMBtu: annualRecords.heatInputMMBtu,
      steamLoadKlb: annualRecords.steamLoadKlb,
      co2MassTons: annualRecords.co2MassTons,
      so2MassTons: annualRecords.so2MassTons,
      noxMassTons: annualRecords.noxMassTons,
      co2IntensityLbsMWh: annualRecords.co2IntensityLbsMWh,
      heatRateMMBtuMWh: annualRecords.heatRateMMBtuMWh,
      rank: rankOver(
        UNIT_SORT_COLUMNS[sortBy],
        sortDir,
        annualRecords.id,
        perState(input),
      ),
    })
    .from(annualRecords)
    .innerJoin(units, eq(annualRecords.unitInternalId, units.id))
    .innerJoin(facilities, eq(annualRecords.facilityId, facilities.id))
    .leftJoin(datasets, eq(annualRecords.datasetId, datasets.id))
    .where(and(...unitYearConditions(input), ...scope))
    .as("ranked");
  return rankedView(database, ranked, input);
}

/** Datasets newest first with their parameters, counts, and superseded status (history and provenance). */
export const datasetHistory = (database: typeof Database) =>
  database
    .select({
      id: datasets.id,
      name: datasets.name,
      source: datasets.source,
      reportingYear: datasets.reportingYear,
      importedAt: datasets.importedAt,
      rawRecordCount: datasets.rawRecordCount,
      validRecords: datasets.validRecords,
      flaggedRecords: datasets.flaggedRecords,
      insertedRecords: datasets.insertedRecords,
      updatedRecords: datasets.updatedRecords,
      unchangedRecords: datasets.unchangedRecords,
      droppedRecords: datasets.droppedRecords,
      originalFilename: datasets.originalFilename,
      archivedPath: datasets.archivedPath,
      queryParams: datasets.queryParams,
      notes: datasets.notes,
      superseded: isSuperseded.mapWith(Boolean),
      // Unit-years this dataset still supplies, and (uploads) how many a CAMPD sync took over.
      currentRecords: sql<number>`(SELECT COUNT(*) FROM "annual_records" WHERE "annual_records"."dataset_id" = "datasets"."id")`,
      replacedByApi: sql<number>`(SELECT COUNT(*) FROM "annual_records" WHERE "annual_records"."superseded_upload_id" = "datasets"."id")`,
    })
    .from(datasets)
    .orderBy(desc(datasets.importedAt), desc(datasets.reportingYear))
    .$dynamic();

async function distinctValues(database: typeof Database, column: SQLiteColumn) {
  const rows = await database
    .selectDistinct({ value: column })
    .from(column.table)
    .where(notBlank(column))
    .orderBy(asc(column));
  return rows.map((r) => String(r.value));
}

/** Distinct values behind every explorer filter (also the description-search vocabulary). */
async function filterOptions(database: typeof Database) {
  const tokens = async (column: SQLiteColumn) =>
    multiValueOptions(await distinctValues(database, column));
  return {
    states: await distinctValues(database, facilities.stateCode),
    fuels: await tokens(units.primaryFuel),
    nercRegions: await distinctValues(database, facilities.nercRegion),
    counties: await database
      .selectDistinct({
        county: facilities.county,
        stateCode: facilities.stateCode,
      })
      .from(facilities)
      .where(notBlank(facilities.county))
      .orderBy(asc(facilities.county), asc(facilities.stateCode))
      .then((rows) =>
        rows.map((r) => ({ county: r.county!, stateCode: r.stateCode })),
      ),
    years: (await distinctValues(database, annualRecords.year))
      .map(Number)
      .reverse(),
    secondaryFuels: await tokens(units.secondaryFuel),
    unitTypes: await tokens(units.unitType),
    // Control filters match the per-year values, so offer every control any year reported.
    so2Controls: await tokens(annualRecords.so2Controls),
    noxControls: await tokens(annualRecords.noxControls),
    pmControls: await tokens(annualRecords.pmControls),
    programCodes: await tokens(annualRecords.programCode),
    operatingStatuses: await tokens(units.operatingStatus),
  };
}

/** "high"/"low": the 75th / 25th percentile of `metric` over unit-years matching the other filters that report it (3 significant figures). */
async function percentileOf(
  database: typeof Database,
  filters: FacilityFilters,
  metric: Metric,
  level: "high" | "low",
) {
  const base = {
    ...filters,
    [`${metric}Min`]: "",
    [`${metric}Max`]: "",
    topN: "ALL",
    rankGroup: "ALL",
  };
  const { ranked } = rankedUnitYears(database, {
    ...base,
    sortBy: metric,
    sortDir: "asc",
  });
  // Only reported values count; SQLite would otherwise sort NULLs first.
  const reported = isNotNull(ranked[metric]);
  const [{ n } = { n: 0 }] = await database
    .select({ n: count() })
    .from(ranked)
    .where(reported);
  if (n === 0) return undefined;
  const [row] = await database
    .select({ value: ranked[metric] })
    .from(ranked)
    .where(reported)
    .orderBy(asc(ranked[metric]))
    .limit(1)
    .offset(Math.floor((n - 1) * (level === "high" ? 0.75 : 0.25)));
  return row?.value != null ? Number(row.value.toPrecision(3)) : undefined;
}

/** Runs `task` for each year in order, stopping at the first error: the years done so far plus "year: message". */
async function eachYear<T>(
  fromYear: number,
  toYear: number,
  task: (year: number) => Promise<T>,
) {
  const results: T[] = [];
  for (let year = fromYear; year <= toYear; year++) {
    try {
      results.push(await task(year));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { results, error: `${year}: ${message}` };
    }
  }
  return { results, error: null };
}

export const facilitiesRouter = createTRPCRouter({
  getStats: publicProcedure.query(async ({ ctx }) => {
    const [stats] = await ctx.db
      .select({
        totalFacilities: count(),
        totalUnits: sql<number>`(SELECT COUNT(*) FROM ${units})`,
        totalCapacityMW: sql<number>`(SELECT ROUND(COALESCE(SUM(${units.nameplateCapacityMW}), 0)) FROM ${units})`,
        totalAnomalies: sql<number>`(SELECT COUNT(*) FROM ${dataAuditLogs})`,
      })
      .from(facilities);
    const coverage = await ctx.db
      .select({
        year: annualRecords.year,
        records: count(),
        co2: sql<number>`COALESCE(SUM(${annualRecords.co2MassTons}), 0)`,
        so2: sql<number>`COALESCE(SUM(${annualRecords.so2MassTons}), 0)`,
        nox: sql<number>`COALESCE(SUM(${annualRecords.noxMassTons}), 0)`,
      })
      .from(annualRecords)
      .groupBy(annualRecords.year)
      .orderBy(annualRecords.year);
    const sources = await ctx.db
      .select({
        source: datasets.source,
        datasets: sql<number>`COUNT(*) FILTER (WHERE NOT ${isSuperseded})`,
        superseded: sql<number>`COUNT(*) FILTER (WHERE ${isSuperseded})`,
        lastImportedAt: sql<number>`MAX(${datasets.importedAt})`.mapWith(
          datasets.importedAt,
        ),
      })
      .from(datasets)
      .groupBy(datasets.source)
      .orderBy(datasets.source);
    return { ...stats!, coverage, sources };
  }),

  getFilterOptions: publicProcedure.query(({ ctx }) => filterOptions(ctx.db)),

  /**
   * Description search: the rule-based parser, an optional LLM pass for leftover words,
   * then "high"/"low" resolved to the 75th / 25th percentile of the metric within the other filters.
   */
  describeSearch: publicProcedure
    .input(z.object({ text: z.string().trim().min(1).max(500) }))
    .query(async ({ ctx, input }) => {
      const vocab = await filterOptions(ctx.db);
      const parsed = parseDescription(input.text, vocab);
      const notes: string[] = [];
      let via: "parser" | "parser + LLM" = "parser";
      if (parsed.unrecognized.length) {
        const llm = await llmFallback(input.text, parsed, vocab);
        if (llm.ok && Object.keys(llm.filters).length) {
          Object.assign(parsed.filters, llm.filters);
          parsed.unrecognized = llm.unrecognized;
          via = "parser + LLM";
        } else if (!llm.ok) {
          notes.push(llm.note);
        }
      }

      const filters = { ...DEFAULT_FILTERS, ...parsed.filters };
      let sort = parsed.sort;
      for (const { metric, level } of parsed.qualitative) {
        const threshold = await percentileOf(ctx.db, filters, metric, level);
        if (threshold === undefined) {
          notes.push(`No records to compare for "${level} ${metric}".`);
          continue;
        }
        filters[`${metric}${level === "high" ? "Min" : "Max"}`] =
          String(threshold);
        sort ??= { by: metric, dir: level === "high" ? "desc" : "asc" };
        notes.push(
          `"${level}" = ${level === "high" ? "top" : "bottom"} 25% of unit-years matching the other filters.`,
        );
      }
      return {
        filters,
        tab: parsed.tab,
        sort,
        unrecognized: parsed.unrecognized,
        via,
        notes,
      };
    }),

  /**
   * Suggestions for every search box: the same name, operator, county, and ID match as the
   * explorer's search, best matches first (exact ID, name prefix, name, then operator or county),
   * larger plants first within each.
   */
  suggest: publicProcedure
    .input(
      z.object({
        q: z.string().trim().min(1).max(100),
        limit: z.number().int().min(1).max(20).default(8),
      }),
    )
    .query(({ ctx, input }) => {
      const q = input.q.toLowerCase();
      const id = Number.parseInt(q, 10);
      const capacity = facilityMetrics().totalCapacityMW;
      return ctx.db
        .select({
          id: facilities.id,
          name: facilities.name,
          stateCode: facilities.stateCode,
          county: facilities.county,
          ownerOperator: facilities.ownerOperator,
          latitude: facilities.latitude,
          longitude: facilities.longitude,
          primaryFuel: largestUnitFuel.as("primary_fuel"),
          totalCapacityMW: capacity.as("total_capacity_mw"),
        })
        .from(facilities)
        .where(and(...facilityConditions({ search: input.q })))
        .orderBy(
          sql`CASE
            WHEN ${facilities.id} = ${Number.isNaN(id) ? -1 : id} THEN 0
            WHEN lower(${facilities.name}) LIKE ${`${q}%`} THEN 1
            WHEN lower(${facilities.name}) LIKE ${`%${q}%`} THEN 2
            ELSE 3 END`,
          sql`${capacity} DESC NULLS LAST`,
          asc(facilities.name),
        )
        .limit(input.limit);
    }),

  /**
   * Unit suggestions for pages that work on one unit (Predict, the Explore units view, unit
   * groups): the facility match of `suggest`, or "facility unit" ("Ghent 2", "1356 CT1") to name
   * the unit. Named units first, then operating units, larger units first.
   */
  suggestUnits: publicProcedure
    .input(
      z.object({
        q: z.string().trim().min(1).max(100),
        limit: z.number().int().min(1).max(20).default(8),
      }),
    )
    .query(({ ctx, input }) => {
      const words = input.q.split(/\s+/);
      const last = words.at(-1)!.toLowerCase();
      const rest = words.slice(0, -1).join(" ");
      const byFacility = and(...facilityConditions({ search: input.q }));
      const named = rest
        ? and(
            ...facilityConditions({ search: rest }),
            sql`lower(${units.unitId}) = ${last}`,
          )
        : undefined;
      const q = input.q.toLowerCase();
      return ctx.db
        .select({
          facilityId: facilities.id,
          facilityName: facilities.name,
          stateCode: facilities.stateCode,
          county: facilities.county,
          unitId: units.unitId,
          primaryFuel: units.primaryFuel,
          unitType: units.unitType,
          operatingStatus: units.operatingStatus,
          capacityMW: units.nameplateCapacityMW,
        })
        .from(units)
        .innerJoin(facilities, eq(units.facilityId, facilities.id))
        .where(named ? or(byFacility, named) : byFacility)
        .orderBy(
          ...(named ? [sql`CASE WHEN ${named} THEN 0 ELSE 1 END`] : []),
          sql`CASE WHEN lower(${facilities.name}) LIKE ${`${q}%`} THEN 0 ELSE 1 END`,
          sql`CASE WHEN ${units.operatingStatus} LIKE 'Operating%' THEN 0 ELSE 1 END`,
          sql`${units.nameplateCapacityMW} DESC NULLS LAST`,
          asc(facilities.name),
          asc(units.unitId),
        )
        .limit(input.limit);
    }),

  getFacilities: publicProcedure
    .input(
      facilityFilterSchema.extend({
        ...pagingSchema,
        sortBy: z.enum(SORT_FIELDS).default("name"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const view = rankedFacilities(ctx.db, input);
      const { items, ...page } = await pageOf(view.rows(), view.total(), input);
      return {
        ...page,
        items: items.map(({ primaryFuelsRaw, ...row }) => ({
          ...row,
          primaryFuels: splitFuels(primaryFuelsRaw),
        })),
      };
    }),

  /** Units view: one row per facility-unit-year (annual_records ⨝ units ⨝ facilities), filtered, ranked, paged. */
  getUnitYears: publicProcedure
    .input(
      facilityFilterSchema.extend({
        ...pagingSchema,
        sortBy: z.enum(UNIT_SORT_FIELDS).default("co2MassTons"),
        sortDir: z.enum(["asc", "desc"]).default("desc"),
      }),
    )
    .query(({ ctx, input }) => {
      const view = rankedUnitYears(ctx.db, input);
      return pageOf(view.rows(), view.total(), input);
    }),

  getMapFacilities: publicProcedure
    .input(facilityFilterSchema.optional())
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db
        .select({
          id: facilities.id,
          name: facilities.name,
          stateCode: facilities.stateCode,
          county: facilities.county,
          latitude: facilities.latitude,
          longitude: facilities.longitude,
          nercRegion: facilities.nercRegion,
          primaryFuel: largestUnitFuel.as("primary_fuel"),
          ...perFacility(input && yearClause(input)),
        })
        .from(facilities)
        .where(and(...filterConditions(input)));

      // CAMPD has no coordinates for some (mostly retired) plants; the map lists them instead of drawing them.
      const facilitiesOut = [];
      const unlocated = [];
      for (const r of rows) {
        if (r.latitude === null || r.longitude === null) {
          unlocated.push({ id: r.id, name: r.name, stateCode: r.stateCode });
        } else {
          facilitiesOut.push({
            ...r,
            latitude: r.latitude,
            longitude: r.longitude,
            primaryFuel: r.primaryFuel ?? "Unknown",
          });
        }
      }
      unlocated.sort((a, b) => a.name.localeCompare(b.name));
      return { facilities: facilitiesOut, unlocated };
    }),

  getFacility: publicProcedure
    .input(z.object({ id: z.number() }))
    .query(({ ctx, input }) =>
      ctx.db.query.facilities
        .findFirst({
          where: eq(facilities.id, input.id),
          with: {
            units: true,
            annualRecords: {
              orderBy: (rec, { desc }) => [desc(rec.year)],
              with: {
                unit: true,
                auditLogs: true,
                dataset: {
                  columns: { name: true, source: true, importedAt: true },
                },
                supersededUpload: { columns: { originalFilename: true } },
              },
            },
          },
        })
        // null, not undefined, for an unknown ID: React Query treats undefined data as an error.
        .then((row) => row ?? null),
    ),

  /** Unit detail: identification, fuels + controls, and every reporting year with its source dataset. */
  getUnit: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.query.units
        .findFirst({
          where: eq(units.id, input.id),
          with: {
            facility: true,
            annualRecords: {
              orderBy: (rec, { desc }) => [desc(rec.year)],
              with: {
                auditLogs: true,
                dataset: {
                  columns: { name: true, source: true, importedAt: true },
                },
                supersededUpload: { columns: { originalFilename: true } },
              },
            },
          },
        })
        // null, not undefined, for an unknown ID: React Query treats undefined data as an error.
        .then((row) => row ?? null),
    ),

  /** Compare dock: 2–4 entries, each a whole facility (`ids`) or a single unit (`unitIds`). */
  compareFacilities: publicProcedure
    .input(
      z
        .object({
          ids: z.array(z.number()).default([]),
          unitIds: z.array(z.string()).default([]),
        })
        .refine((i) => {
          const n = i.ids.length + i.unitIds.length;
          return n >= 2 && n <= 4;
        }, "Compare 2 to 4 facilities or units."),
    )
    .query(async ({ ctx, input }) => {
      const facilityRows = input.ids.length
        ? await ctx.db.query.facilities.findMany({
            where: inArray(facilities.id, input.ids),
            with: { units: true, annualRecords: true },
          })
        : [];
      const unitRows = input.unitIds.length
        ? await ctx.db.query.units.findMany({
            where: inArray(units.id, input.unitIds),
            with: { facility: true, annualRecords: true },
          })
        : [];
      const plants = [
        ...facilityRows.map((f) => ({
          ...f,
          key: `facility:${f.id}`,
          unitInternalId: null,
        })),
        ...unitRows.map(({ facility, annualRecords, ...unit }) => ({
          ...facility,
          name: `${facility.name} · Unit ${unit.unitId}`,
          key: `unit:${unit.id}`,
          unitInternalId: unit.id,
          units: [unit],
          annualRecords,
        })),
      ];

      return plants.map((plant) => {
        const countUnits = (
          pred: (u: (typeof plant.units)[number]) => unknown,
        ) => plant.units.filter(pred).length;
        const availableYears = [
          ...new Set(plant.annualRecords.map((r) => r.year)),
        ].sort((a, b) => b - a);
        const latestYear = availableYears[0] ?? null;
        const latestRecords = plant.annualRecords.filter(
          (r) => r.year === latestYear,
        );
        const totals = totalsAndRates(latestRecords);
        const rounded = (n: number | null) => n && Math.round(n);

        return {
          id: plant.id,
          key: plant.key,
          unitInternalId: plant.unitInternalId,
          name: plant.name,
          stateCode: plant.stateCode,
          county: plant.county,
          nercRegion: plant.nercRegion ?? "Unassigned",
          sourceCategory: plant.sourceCategory ?? "Unassigned",
          ownerOperator: plant.ownerOperator ?? "Unspecified",
          unitCount: plant.units.length,
          operatingUnitsCount: countUnits((u) =>
            isOperatingStatus(u.operatingStatus),
          ),
          totalCapacityMW: rounded(
            sumReported(plant.units.map((u) => u.nameplateCapacityMW)),
          ),
          primaryFuels: uniqueStrings(plant.units.map((u) => u.primaryFuel)),
          secondaryFuels: uniqueStrings(
            plant.units.map((u) => u.secondaryFuel),
          ),
          // The busiest unit's hours (a sum over units could exceed a year), as in the detail dialog.
          peakUnitHours: maxReported(
            latestRecords.map((r) => r.operatingHours),
          ),
          totalGenerationMWh: rounded(totals.grossGenerationMWh),
          totalCo2Tons: rounded(totals.co2MassTons),
          totalSo2Tons: rounded(totals.so2MassTons),
          totalNoxTons: rounded(totals.noxMassTons),
          carbonIntensityLbsMWh: totals.co2IntensityLbsMWh,
          heatRateMMBtuMWh: totals.heatRateMMBtuMWh,
          so2ControlledUnits: countUnits((u) => u.so2Controls),
          noxControlledUnits: countUnits((u) => u.noxControls),
          pmControlledUnits: countUnits((u) => u.pmControls),
          controlledUnitsCount: countUnits(hasAirQualityControls),
          availableYears,
          units: plant.units,
        };
      });
    }),

  /**
   * Audit flags tab: physical-sanity flags matching the explorer filters (rule and severity apply to the
   * flag itself), sorted and paged, with per-rule counts. Each row carries the values that tripped
   * the rule and the dataset the flagged record came from.
   */
  getAuditLogs: publicProcedure
    .input(
      facilityFilterSchema.extend({
        ...pagingSchema,
        sortBy: z.enum(AUDIT_SORT_FIELDS).default("year"),
        sortDir: z.enum(["asc", "desc"]).default("desc"),
      }),
    )
    .query(async ({ ctx, input }) => {
      const flagged = ctx.db
        .select({
          id: dataAuditLogs.id,
          flagType: dataAuditLogs.flagType,
          severity: dataAuditLogs.severity,
          details: dataAuditLogs.details,
          year: annualRecords.year,
          unitInternalId: annualRecords.unitInternalId,
          facilityId: annualRecords.facilityId,
          facilityName: facilities.name,
          unitId: units.unitId,
          heatInputMMBtu: annualRecords.heatInputMMBtu,
          co2MassTons: annualRecords.co2MassTons,
          grossGenerationMWh: annualRecords.grossGenerationMWh,
          operatingHours: annualRecords.operatingHours,
          heatRateMMBtuMWh: annualRecords.heatRateMMBtuMWh,
          origin: datasets.source,
          datasetImportedAt: datasets.importedAt,
          // Aliased: an unaliased datasets.name would collide with facilities.name in the subquery.
          datasetName: sql<string | null>`${datasets.name}`.as("dataset_name"),
          supersededUpload: supersededUpload.as("superseded_upload"),
        })
        .from(dataAuditLogs)
        .innerJoin(
          annualRecords,
          eq(dataAuditLogs.annualRecordId, annualRecords.id),
        )
        .innerJoin(facilities, eq(annualRecords.facilityId, facilities.id))
        .innerJoin(units, eq(annualRecords.unitInternalId, units.id))
        .leftJoin(datasets, eq(annualRecords.datasetId, datasets.id))
        .where(
          and(
            ...facilityConditions(input),
            ...unitConditions(input),
            // Rule/severity filter the flag rows directly, not "records with such a flag".
            ...recordConditions({
              ...input,
              auditFlag: undefined,
              auditSeverity: undefined,
            }),
            ...topUnitYearCondition(input),
            active(input.auditFlag)
              ? eq(dataAuditLogs.flagType, input.auditFlag)
              : undefined,
            active(input.auditSeverity)
              ? eq(dataAuditLogs.severity, input.auditSeverity)
              : undefined,
          ),
        )
        .as("flagged");

      const summary = await ctx.db
        .select({
          flagType: flagged.flagType,
          severity: flagged.severity,
          count: count(),
        })
        .from(flagged)
        .groupBy(flagged.flagType, flagged.severity)
        .orderBy(desc(count()));
      const total = summary.reduce((n, r) => n + r.count, 0);

      const sortColumn = {
        year: flagged.year,
        severity: flagged.severity,
        rule: flagged.flagType,
        facility: flagged.facilityName,
        source: flagged.datasetImportedAt,
      }[input.sortBy];
      const direction = input.sortDir === "asc" ? asc : desc;
      const page = await pageOf(
        ctx.db
          .select()
          .from(flagged)
          .orderBy(
            direction(sortColumn),
            asc(flagged.facilityName),
            asc(flagged.unitId),
            asc(flagged.id),
          ),
        Promise.resolve([{ total }]),
        input,
      );
      return { ...page, summary };
    }),

  /** Retrieval history: every dataset, newest first, with its parameters and counts. */
  getDatasets: publicProcedure
    .input(z.object({ limit: z.number().min(1).max(200).default(50) }))
    .query(({ ctx, input }) => datasetHistory(ctx.db).limit(input.limit)),

  getRetrievalOptions: publicProcedure.query(() => getCampdRetrievalOptions()),

  /**
   * DB vs API, before anything is saved: CAMPD's rows for each year compared with the stored
   * unit-years (new / changed / unchanged / dropped). Writes nothing; stops at the first error.
   */
  previewCampd: publicProcedure
    .input(campdRetrievalSchema)
    .query(async ({ input: { fromYear, toYear, ...filters } }) => {
      const { results, error } = await eachYear(fromYear, toYear, (year) =>
        previewCampdAnnual(year, filters),
      );
      return { years: results, error };
    }),

  /**
   * What the database already holds for a retrieval's years and filters, per year and owning dataset.
   * Fuel, unit type, and control match local values by "contains" (local values are combos such as
   * "Coal, Natural Gas"), so this approximates what CAMPD will match.
   */
  getLocalCoverage: publicProcedure
    .input(campdRetrievalSchema)
    .query(({ ctx, input }) => {
      const {
        fromYear,
        toYear,
        stateCode,
        facilityId,
        unitFuelType,
        unitType,
      } = input;
      const control = input.controlTechnologies;
      return ctx.db
        .select({
          year: annualRecords.year,
          records: count(),
          source: datasets.source,
          importedAt: datasets.importedAt,
          datasetName: datasets.name,
        })
        .from(annualRecords)
        .innerJoin(units, eq(annualRecords.unitInternalId, units.id))
        .innerJoin(facilities, eq(annualRecords.facilityId, facilities.id))
        .leftJoin(datasets, eq(annualRecords.datasetId, datasets.id))
        .where(
          and(
            gte(annualRecords.year, fromYear),
            lte(annualRecords.year, toYear),
            active(stateCode) ? eq(facilities.stateCode, stateCode) : undefined,
            facilityId?.length
              ? inArray(annualRecords.facilityId, facilityId)
              : undefined,
            active(unitFuelType)
              ? contains(units.primaryFuel, unitFuelType)
              : undefined,
            active(unitType) ? contains(units.unitType, unitType) : undefined,
            active(control)
              ? sql`(${contains(annualRecords.so2Controls, control)} OR ${contains(annualRecords.noxControls, control)} OR ${contains(annualRecords.pmControls, control)} OR ${contains(annualRecords.hgControls, control)})`
              : undefined,
          ),
        )
        .groupBy(annualRecords.year, annualRecords.datasetId, datasets.id)
        .orderBy(desc(annualRecords.year));
    }),

  /** Pulls CAMPD annual emissions for each year in the range, one dataset per year; stops at the first error. */
  retrieveCampd: publicProcedure
    .input(campdRetrievalSchema)
    .mutation(({ input: { fromYear, toYear, ...filters } }) => {
      if (env.READ_ONLY) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Retrieval is disabled on the hosted read-only build.",
        });
      }
      return eachYear(fromYear, toYear, (year) =>
        syncCampdAnnualEmissions({ year, filters }),
      );
    }),

  getCampdPublishedThrough: publicProcedure
    .input(z.object({ facilityId: z.number().optional() }).optional())
    .query(async ({ input }) => {
      const publishedThrough = await resolveCampdPublishedThrough(
        input?.facilityId,
      );
      return {
        publishedThrough,
        year: getCampdPublishedYear(publishedThrough),
      };
    }),

  getGranularEmissions: publicProcedure
    .input(
      z.object({
        facilityId: z.number(),
        granularity: z.enum(GRANULARITIES).default("monthly"),
        year: z.number().optional(),
        date: z.string().optional(),
        unitId: z.string().optional(),
      }),
    )
    .query(({ input }) => fetchGranularEmissionsForFacility(input)),
});
