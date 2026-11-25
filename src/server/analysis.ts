import { execSync } from "node:child_process";
import { and, count, eq, max, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/sqlite-core";

import {
  aggregate,
  buildVariables,
  dimension,
  DIMENSIONS,
  groupRows,
  variableInfo,
  type AnalysisRow,
  type DimensionKey,
  type Variable,
  missingReasons,
} from "~/lib/analysis";
import type { FilterInput } from "~/lib/facility-filters";
import {
  anova,
  describe,
  kruskalWallis,
  mannWhitney,
  meanCi,
  pairwiseCorrelations,
  pearson,
  welchT,
} from "~/lib/stats";
import type { TraciFactor } from "~/lib/traci";
import { unitYearConditions } from "~/server/api/routers/facilities";
import { db, isPostgres } from "~/server/db";
import { annualRecords as pgAnnualRecords } from "~/server/db/schema.pg";
import { dataVersion } from "~/server/result-cache";
import pkg from "../../package.json";
import {
  annualRecords,
  datasets,
  facilities,
  traciFactors,
  units,
} from "~/server/db/schema";

/**
 * Phase 2 analyses over the unit-years matching the Explore filters. Each request loads the
 * matching rows once (cached briefly, since a page asks for several views of the same
 * selection) and computes in memory; the browser receives only the results.
 */

/** The same unit's previous year, for the year-over-year variables and the prior-year NOₓ rate. */
export const prev = alias(annualRecords, "prev");
/**
 * The table to join for `prev`. On Postgres, an alias of the Postgres table: the Postgres query
 * builder would leave a SQLite alias's table name out of the join.
 */
export const prevTable = (
  isPostgres ? pgAlias(pgAnnualRecords, "prev") : prev
) as typeof prev;
export const onPrevYear = and(
  eq(prev.unitInternalId, annualRecords.unitInternalId),
  eq(prev.year, sql`${annualRecords.year} - 1`),
);

/** Async so the cache holds a settled promise: a Drizzle query re-runs on every `await`. */
async function selectRows(filters: FilterInput): Promise<AnalysisRow[]> {
  return db
    .select({
      facilityId: annualRecords.facilityId,
      facilityName: facilities.name,
      stateCode: facilities.stateCode,
      unitInternalId: annualRecords.unitInternalId,
      unitId: units.unitId,
      unitType: units.unitType,
      primaryFuel: units.primaryFuel,
      noxControls: annualRecords.noxControls,
      so2Controls: annualRecords.so2Controls,
      year: annualRecords.year,
      nameplateCapacityMW: units.nameplateCapacityMW,
      operatingHours: annualRecords.operatingHours,
      grossGenerationMWh: annualRecords.grossGenerationMWh,
      heatInputMMBtu: annualRecords.heatInputMMBtu,
      co2MassTons: annualRecords.co2MassTons,
      so2MassTons: annualRecords.so2MassTons,
      noxMassTons: annualRecords.noxMassTons,
      prevGrossGenerationMWh: prev.grossGenerationMWh,
      prevCo2MassTons: prev.co2MassTons,
      prevSo2MassTons: prev.so2MassTons,
      prevNoxMassTons: prev.noxMassTons,
      steamLoadKlb: annualRecords.steamLoadKlb,
      programCode: annualRecords.programCode,
      hasPrevYear: sql<boolean>`${prev.id} IS NOT NULL`.mapWith(Boolean),
    })
    .from(annualRecords)
    .innerJoin(units, eq(annualRecords.unitInternalId, units.id))
    .innerJoin(facilities, eq(annualRecords.facilityId, facilities.id))
    .leftJoin(prevTable, onPrevYear)
    .where(and(...unitYearConditions(filters)));
}

const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; rows: Promise<AnalysisRow[]> }>();

/**
 * The selection's unit-years, cached per selection and data version, so a page's several views
 * share one query and an import is visible at once.
 */
export async function analysisRows(filters: FilterInput) {
  // A Top N is part of the selection (unitYearConditions), as on Explore and Map.
  const key = JSON.stringify([filters, await dataVersion()]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.rows;
  if (cache.size > 20) cache.clear();
  const rows = selectRows(filters);
  cache.set(key, { at: Date.now(), rows });
  rows.catch(() => cache.delete(key));
  return rows;
}

export const loadFactors = (): Promise<TraciFactor[]> =>
  db.select().from(traciFactors).orderBy(traciFactors.id);

export async function loadVariables() {
  return buildVariables(await loadFactors());
}

/** The app version and commit, read once (Vercel provides the commit; locally, git does). */
const appVersion = (() => {
  let commit = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7);
  try {
    commit ??= execSync("git rev-parse --short HEAD", { stdio: "pipe" })
      .toString()
      .trim();
  } catch {
    commit = "unknown";
  }
  return { name: "epaData", version: pkg.version, commit };
})();

/** Reproducibility: which software and which state of the database produced an export. */
export async function provenance() {
  const [[d], [r]] = await Promise.all([
    db
      .select({ datasets: count(), lastImport: max(datasets.importedAt) })
      .from(datasets),
    db.select({ unitYears: count() }).from(annualRecords),
  ]);
  return {
    software: appVersion,
    database: {
      unitYears: r?.unitYears ?? 0,
      datasets: d?.datasets ?? 0,
      lastImport: d?.lastImport ?? null,
    },
  };
}

/** Variables, dimensions, and TRACI factors for the page's pickers and notes. */
export async function catalog() {
  const factors = await loadFactors();
  return {
    variables: buildVariables(factors).map(variableInfo),
    dimensions: DIMENSIONS.map(({ key, label }) => ({ key, label })),
    factors,
  };
}

/** How much was selected, and how much of each variable is missing. */
export function datasetSummary(rows: AnalysisRow[], variables: Variable[]) {
  const years = [...new Set(rows.map((r) => r.year))].sort((a, b) => a - b);
  return {
    records: rows.length,
    facilities: new Set(rows.map((r) => r.facilityId)).size,
    units: new Set(rows.map((r) => r.unitInternalId)).size,
    years,
    distinct: DIMENSIONS.map((d) => ({
      key: d.key,
      count: new Set(rows.map(d.value)).size,
    })),
    missing: variables.map((v) => ({
      key: v.key,
      missing: rows.reduce((n, r) => n + (v.value(r) === null ? 1 : 0), 0),
    })),
    reasons: missingReasons(rows),
  };
}

/** Groups ordered by their aggregate (desc) or label, keeping the first `limit`. */
function rankedGroups(
  rows: AnalysisRow[],
  by: DimensionKey,
  v: Variable,
  order: "desc" | "asc" | "label",
  limit: number,
) {
  const groups = [...groupRows(rows, by)].map(([group, list]) => ({
    group,
    rows: list,
    value: aggregate(v, list),
  }));
  // Groups without a value go last in either order.
  const key = (g: { value: number | null }) =>
    g.value === null ? -Infinity : order === "desc" ? g.value : -g.value;
  groups.sort((a, b) =>
    order === "label"
      ? a.group.localeCompare(b.group, undefined, { numeric: true })
      : key(b) - key(a),
  );
  return { groups: groups.slice(0, limit), total: groups.length };
}

/**
 * Unusual observations: unit-years beyond Tukey's far-out fences (Q1 − 3·IQR, Q3 + 3·IQR), the
 * count on each side and the most extreme ten.
 */
function unusualRows(
  rows: AnalysisRow[],
  v: Variable,
  { q1, q3, iqr, median }: ReturnType<typeof describe>,
) {
  if (q1 === null || q3 === null || iqr === null || median === null)
    return null;
  const low = q1 - 3 * iqr;
  const high = q3 + 3 * iqr;
  const label = dimension("unit").value;
  const outside = rows.flatMap((r) => {
    const x = v.value(r);
    return x !== null && (x < low || x > high)
      ? [{ label: `${label(r)}, ${r.year}`, value: x }]
      : [];
  });
  return {
    low,
    high,
    below: outside.filter((o) => o.value < low).length,
    above: outside.filter((o) => o.value > high).length,
    extreme: outside
      .sort((a, b) => Math.abs(b.value - median) - Math.abs(a.value - median))
      .slice(0, 10),
  };
}

/** A variable's summary statistics overall and, with `by`, per group. */
export function describeVariable(
  rows: AnalysisRow[],
  v: Variable,
  by?: DimensionKey,
) {
  const overall = { ...describe(rows.map(v.value)), value: aggregate(v, rows) };
  const unusual = unusualRows(rows, v, overall);
  if (!by) return { overall, unusual, groups: [], totalGroups: 0 };
  const { groups, total } = rankedGroups(
    rows,
    by,
    v,
    by === "year" ? "label" : "desc",
    100,
  );
  return {
    overall,
    unusual,
    groups: groups.map((g) => ({
      group: g.group,
      value: g.value,
      ...describe(g.rows.map(v.value)),
    })),
    totalGroups: total,
  };
}

/**
 * Aggregates of several variables per group (bar charts, rankings, maps, impact tables). With
 * `seriesBy`, each `by` group is split into series, keeping the `limit` largest series by the
 * first variable (line charts: by year, one line per fuel).
 */
export function aggregateTable(
  rows: AnalysisRow[],
  variables: Variable[],
  by: DimensionKey,
  opts: {
    seriesBy?: DimensionKey;
    order?: "desc" | "asc" | "label";
    limit?: number;
  },
) {
  const { seriesBy, limit = 25 } = opts;
  const order = opts.order ?? (by === "year" ? "label" : "desc");
  const lead = variables[0]!;
  const cells = (list: AnalysisRow[]) => ({
    n: list.length,
    values: Object.fromEntries(
      variables.map((v) => [v.key, aggregate(v, list)]),
    ),
  });
  if (!seriesBy) {
    const { groups, total } = rankedGroups(rows, by, lead, order, limit);
    return {
      total,
      rows: groups.map((g) => ({
        group: g.group,
        series: null,
        ...cells(g.rows),
      })),
    };
  }
  const series = rankedGroups(rows, seriesBy, lead, "desc", limit);
  return {
    total: series.total,
    rows: series.groups.flatMap((s) =>
      [...groupRows(s.rows, by)]
        .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
        .map(([group, list]) => ({ group, series: s.group, ...cells(list) })),
    ),
  };
}

/** Every k-th item so at most `max` remain (deterministic, keeps order). */
export function sample<T>(items: T[], max: number) {
  if (items.length <= max) return items;
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]!);
}

/** Histograms and box plots: reported values per group (largest groups by count). */
export function distribution(
  rows: AnalysisRow[],
  v: Variable,
  by?: DimensionKey,
) {
  const groups = by
    ? [...groupRows(rows, by)]
        .sort(([, a], [, b]) => b.length - a.length)
        .slice(0, 12)
    : [["All", rows] as const];
  const all = groups.map(([group, list]) => ({
    group,
    values: list.map(v.value).filter((x): x is number => x !== null),
  }));
  const total = all.reduce((n, g) => n + g.values.length, 0);
  const share = Math.min(1, 20_000 / Math.max(total, 1));
  return {
    sampled: share < 1,
    total,
    groups: all.map((g) => ({
      group: g.group,
      values: sample(g.values, Math.ceil(g.values.length * share)),
    })),
  };
}

/** Scatter plots: complete (x, y) pairs colored by `color`, sampled to 4,000. */
export function scatterPoints(
  rows: AnalysisRow[],
  x: Variable,
  y: Variable,
  color: DimensionKey,
) {
  const label = dimension("unit").value;
  const colorOf = dimension(color).value;
  const points = rows.flatMap((r) => {
    const px = x.value(r);
    const py = y.value(r);
    return px === null || py === null
      ? []
      : [{ x: px, y: py, group: colorOf(r), label: `${label(r)}, ${r.year}` }];
  });
  return {
    total: points.length,
    points: sample(points, 4000),
    r: pearson(
      points.map((p) => p.x),
      points.map((p) => p.y),
    ),
  };
}

/** Correlation heat map: Pearson or Spearman over pairwise-complete unit-years. */
export function correlationMatrix(
  rows: AnalysisRow[],
  variables: Variable[],
  method: "pearson" | "spearman",
) {
  const columns = variables.map((v) => rows.map(v.value));
  return {
    keys: variables.map((v) => v.key),
    ...pairwiseCorrelations(columns, method),
  };
}

/**
 * Comparison of groups along one dimension (states, fuels, with vs without a control,
 * period vs period): per-group statistics with a 95 % CI, differences from the first group,
 * and tests. Values are unit-years, so a test compares unit-year distributions.
 */
export function compareGroups(
  rows: AnalysisRow[],
  v: Variable,
  by: DimensionKey,
  groups: string[],
) {
  const grouped = groupRows(rows, by);
  const sides = groups.map((group) => {
    const list = grouped.get(group) ?? [];
    const all = list.map(v.value);
    const values = all.filter((x): x is number => x !== null);
    return {
      group,
      value: aggregate(v, list),
      ...describe(all),
      ci: meanCi(values),
      values,
    };
  });
  const base = sides[0];
  const withDiffs = sides.map(({ values: _values, ...s }) => ({
    ...s,
    diff: base?.value != null && s.value !== null ? s.value - base.value : null,
    // Only between values of 0 or more, from a base above 0.
    diffPct:
      base?.value != null && base.value > 0 && s.value !== null && s.value >= 0
        ? ((s.value - base.value) / base.value) * 100
        : null,
  }));
  const samples = sides.map((s) => s.values).filter((xs) => xs.length > 1);
  const two = samples.length === 2 && sides.length === 2;
  return {
    groups: withDiffs,
    tests: {
      welch: two ? welchT(samples[0]!, samples[1]!) : null,
      mannWhitney: two ? mannWhitney(samples[0]!, samples[1]!) : null,
      anova: samples.length >= 2 ? anova(samples) : null,
      kruskal: samples.length >= 2 ? kruskalWallis(samples) : null,
    },
  };
}
