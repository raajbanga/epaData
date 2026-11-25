import path from "node:path";
import ExcelJS from "exceljs";

import type { ParsedUpload } from "~/lib/data-import";

/**
 * Reads a CSV/Excel upload, compares its columns to the project schema, and validates every row:
 * schema match, data-quality report (rejected rows, duplicate facility-unit-year records,
 * missing-value counts), a row preview, and the normalized records to store. Physical-sanity
 * audits and database writes happen in `~/server/data-import` so they share code with the CAMPD sync.
 *
 * A TypeScript port of `scripts/parse_import.py` for the hosted build, which has no Python;
 * `parse-upload.test.ts` checks that both give the same result.
 */

const PREVIEW_ROWS = 50;
/** Cap on listed errors/duplicates; counts in `summary` and `rejectedRows` stay exact. */
const MAX_LISTED = 500;

type Table = "facilities" | "units" | "annual_records";
type Value = string | number | null;

/**
 * Database column → accepted headers, compared with case and punctuation stripped,
 * so "Facility ID", "facility_id", and "facilityId" all match "facilityid".
 */
const SCHEMA: Record<Table, Record<string, string[]>> = {
  facilities: {
    id: ["facilityid", "facilityidorispl", "orispl", "plantid"],
    name: ["facilityname", "plantname"],
    stateCode: ["state", "statecode"],
    county: ["county"],
    latitude: ["latitude", "lat"],
    longitude: ["longitude", "lon", "long"],
    epaRegion: ["eparegion"],
    nercRegion: ["nercregion"],
    sourceCategory: ["sourcecategory"],
    ownerOperator: ["owneroperator", "owner"],
  },
  units: {
    unitId: ["unitid"],
    unitType: ["unittype"],
    primaryFuel: ["primaryfueltype", "primaryfuel", "primaryfuelinfo"],
    secondaryFuel: ["secondaryfueltype", "secondaryfuel", "secondaryfuelinfo"],
    operatingStatus: ["operatingstatus"],
    commercialOpDate: ["commercialoperationdate", "commercialopdate"],
    retirementDate: ["retirementdate", "retiredate"],
    maxHourlyHIRate: ["maxhourlyhiratemmbtuhr", "maxhourlyhirate"],
    nameplateCapacityMW: [
      "associatedgeneratorsnameplatecapacitymwe",
      "nameplatecapacitymw",
    ],
    so2Controls: ["so2controls", "so2controlinfo"],
    noxControls: ["noxcontrols", "noxcontrolinfo"],
    pmControls: ["pmcontrols", "pmcontrolinfo"],
    hgControls: ["hgcontrols", "hgcontrolinfo"],
    programCode: ["programcode", "programcodeinfo"],
  },
  annual_records: {
    year: ["year", "reportingyear", "opyear", "calendaryear"],
    operatingHours: [
      "sumoftheoperatingtime",
      "operatingtime",
      "operatinghours",
      "sumoptime",
      "optime",
    ],
    grossGenerationMWh: ["grossloadmwh", "grossgenerationmwh", "grossload"],
    heatInputMMBtu: ["heatinputmmbtu", "heatinput"],
    steamLoadKlb: ["steamload1000lb", "steamloadklb", "steamload"],
    co2MassTons: ["co2massshorttons", "co2shorttons", "co2masstons", "co2mass"],
    so2MassTons: ["so2massshorttons", "so2shorttons", "so2masstons", "so2mass"],
    noxMassTons: ["noxmassshorttons", "noxshorttons", "noxmasstons", "noxmass"],
  },
};
const TABLES = Object.keys(SCHEMA) as Table[];
const METRICS = Object.keys(SCHEMA.annual_records).filter((c) => c !== "year");
/** Per-year control and program information: read from the unit columns, stored on each annual record. */
const RECORD_ATTRIBUTES = [
  "so2Controls",
  "noxControls",
  "pmControls",
  "hgControls",
  "programCode",
];
/**
 * Period columns of sub-annual (daily/hourly) CAMPD files. They aren't stored, but a row's identity
 * includes them: a daily file has one row per unit per day, which isn't a duplicate.
 */
const PERIOD_ALIASES = {
  date: ["date", "opdate", "operatingdate"],
  hour: ["hour", "ophour"],
};

/** Numeric columns: [min, max or null, whole number?] */
const BOUNDS: Record<string, [number, number | null, boolean]> = {
  id: [1, null, true],
  year: [1980, 2100, true],
  epaRegion: [1, 10, true],
  latitude: [-90, 90, false],
  longitude: [-180, 180, false],
  maxHourlyHIRate: [0, null, false],
  nameplateCapacityMW: [0, null, false],
  ...Object.fromEntries(
    METRICS.map((m) => [m, [0, null, false] as [number, null, boolean]]),
  ),
};

const US_STATES = new Set(
  "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP".split(
    " ",
  ),
);

/** Rows of a delimited text file: quoted fields may hold delimiters, quotes ("") and newlines. */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let atFieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      atFieldStart = true;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row.length === 1 && row[0] === "" ? [] : row);
      row = [];
      field = "";
      atFieldStart = true;
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** A cell as text: dates as ISO (no time at midnight), formulas as their cached result. */
function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    return value
      .toISOString()
      .replace(/\.\d{3}Z$/, "")
      .replace(/T00:00:00$/, "");
  }
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "object") {
    if ("result" in value) return cellText(value.result);
    if ("richText" in value) return value.richText.map((r) => r.text).join("");
    if ("text" in value) return String(value.text);
    if ("error" in value) return String(value.error);
    return "";
  }
  return String(value);
}

async function readCells(fileName: string, bytes: Buffer) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".csv" || ext === ".tsv") {
    const text = new TextDecoder("utf-8").decode(bytes); // drops a BOM; bad bytes become U+FFFD
    return parseDelimited(text, ext === ".tsv" ? "\t" : ",");
  }
  if (ext === ".xlsx" || ext === ".xlsm") {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(bytes as unknown as ArrayBuffer);
    } catch {
      throw new Error("Could not read the Excel workbook.");
    }
    const sheet =
      wb.worksheets[
        (wb.views as ExcelJS.WorkbookView[] | undefined)?.[0]?.activeTab ?? 0
      ] ?? wb.worksheets[0];
    if (!sheet) return [];
    const rows: string[][] = [];
    for (let r = 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const cells: string[] = [];
      for (let c = 1; c <= sheet.columnCount; c++) {
        cells.push(cellText(row.getCell(c).value));
      }
      rows.push(cells);
    }
    return rows;
  }
  throw new Error(
    `Unsupported file type '${ext}'. Upload a CSV or Excel (.xlsx) file.`,
  );
}

/** The header list, and one {header: text} object per non-blank data row. */
function toRecords(cells: string[][]) {
  const cols = (cells[0] ?? [])
    .map((h, i) => [i, h.trim()] as const)
    .filter(([, h]) => h);
  const rows = cells
    .slice(1)
    .filter((row) => row.some((v) => v.trim()))
    .map((row) =>
      Object.fromEntries(cols.map(([i, h]) => [h, (row[i] ?? "").trim()])),
    );
  return { headers: cols.map(([, h]) => h), rows };
}

const normalize = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

/** {column: first header whose case/punctuation-stripped form is one of the column's aliases}. */
function match(headers: string[], aliasesByCol: Record<string, string[]>) {
  const byKey = new Map<string, string>();
  for (const h of headers) {
    const key = normalize(h);
    if (!byKey.has(key)) byKey.set(key, h);
  }
  const out: Record<string, string> = {};
  for (const [col, aliases] of Object.entries(aliasesByCol)) {
    const alias = aliases.find((a) => byKey.has(a));
    if (alias) out[col] = byKey.get(alias)!;
  }
  return out;
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** A non-empty cell as its database value; throws with the reason when it isn't valid. */
function parseValue(col: string, raw: string): Value {
  if (col === "stateCode") {
    if (!US_STATES.has(raw.toUpperCase())) {
      throw new Error(`Unrecognized US state or territory '${raw}'`);
    }
    return raw.toUpperCase();
  }
  if (col === "nameplateCapacityMW") {
    // EPA lists generators as "1 (153.1), 2 (153.1)"
    const parts = [...raw.matchAll(/\((\d+(?:\.\d+)?)\)/g)].map((m) =>
      Number(m[1]),
    );
    if (parts.length) {
      return Math.round(parts.reduce((a, b) => a + b, 0) * 100) / 100;
    }
  }
  const bounds = BOUNDS[col];
  if (!bounds) return raw;
  const [lo, hi, whole] = bounds;
  const text = raw.replace(/,/g, "").trim();
  const n = NUMBER.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got '${raw}'`);
  if (whole && !Number.isInteger(n)) {
    throw new Error(`Expected a whole number, got '${raw}'`);
  }
  if (n < lo || (hi !== null && n > hi)) {
    throw new Error(
      hi !== null ? `Out of range (${lo} to ${hi})` : `Must be at least ${lo}`,
    );
  }
  return n;
}

/** Reads and validates an upload (CSV, TSV, or Excel workbook). */
export async function parseUploadFile(
  fileName: string,
  bytes: Buffer,
): Promise<ParsedUpload> {
  const { headers, rows } = toRecords(await readCells(fileName, bytes));
  const cols = Object.fromEntries(
    TABLES.map((t) => [t, match(headers, SCHEMA[t])]),
  ) as Record<Table, Record<string, string>>;
  const yearHeader = cols.annual_records.year;
  const isAnnual =
    yearHeader !== undefined && METRICS.some((m) => m in cols.annual_records);
  const periodHeaders = isAnnual
    ? []
    : Object.values(match(headers, PERIOD_ALIASES));
  // Metrics without a year (daily/hourly files) aren't annual records.
  if (!isAnnual) cols.annual_records = {};

  const schema: ParsedUpload["targetSchema"] =
    !("id" in cols.facilities) || !("unitId" in cols.units)
      ? "UNRECOGNIZED"
      : isAnnual
        ? "ANNUAL_EMISSIONS"
        : "FACILITIES_AND_UNITS";
  const required: [Table, string][] = [
    ["facilities", "id"],
    ["units", "unitId"],
    ...(isAnnual
      ? ([["annual_records", "year"]] as [Table, string][])
      : ([
          ["facilities", "name"],
          ["facilities", "stateCode"],
        ] as [Table, string][])),
  ];
  const isRequired = (t: Table, c: string) =>
    required.some(([rt, rc]) => rt === t && rc === c);

  const mappings = TABLES.flatMap((t) =>
    Object.entries(cols[t]).map(([c, h]) => ({
      fileColumn: h,
      targetTable: t,
      targetColumn: c,
      required: isRequired(t, c),
    })),
  );
  const mappedHeaders = new Set(mappings.map((m) => m.fileColumn));

  const missing = new Map<string, number>();
  const statusCounts = { valid: 0, invalid: 0, duplicate: 0 };
  const years = new Map<string, number>();
  const errors: ParsedUpload["validationErrors"] = [];
  const duplicates: ParsedUpload["duplicates"] = [];
  const preview: ParsedUpload["previewRows"] = [];
  const rejected: ParsedUpload["rejectedRows"] = [];
  const firstSeen = new Map<string, number>();
  const facilities = new Map<unknown, Record<string, Value>>();
  const units = new Map<string, Record<string, Value>>();
  const annual: Record<string, Value>[] = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 1;
    for (const [h, v] of Object.entries(row)) {
      if (!v) missing.set(h, (missing.get(h) ?? 0) + 1);
    }
    const values = {} as Record<Table, Record<string, Value>>;
    const issues: { field: string; value: string; reason: string }[] = [];
    for (const table of TABLES) {
      values[table] = {};
      for (const [col, header] of Object.entries(cols[table])) {
        const raw = row[header] ?? "";
        if (!raw) {
          values[table][col] = null;
          if (isRequired(table, col)) {
            issues.push({
              field: header,
              value: "",
              reason: "Missing required value",
            });
          }
          continue;
        }
        try {
          values[table][col] = parseValue(col, raw);
        } catch (e) {
          issues.push({
            field: header,
            value: raw,
            reason: (e as Error).message,
          });
        }
      }
    }

    const fid = values.facilities.id ?? null;
    const uid = values.units.unitId ?? null;
    // A facility file's year, or the year of a daily/hourly row's date.
    const year: Value = isAnnual
      ? (values.annual_records.year ?? null)
      : // `||`: a blank year cell falls through to the period date.
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
        (yearHeader && row[yearHeader]) ||
        (periodHeaders
          .map((h) => (row[h] ?? "").slice(0, 4))
          .find((y) => /^\d+$/.test(y)) ??
          "");
    const key = JSON.stringify([
      fid,
      uid,
      year,
      ...periodHeaders.map((h) => row[h]),
    ]);

    let status: "valid" | "invalid" | "duplicate";
    if (schema === "UNRECOGNIZED" || issues.length) {
      status = "invalid";
      const ids = {
        facilityId: (cols.facilities.id && row[cols.facilities.id]) ?? "",
        unitId: (cols.units.unitId && row[cols.units.unitId]) ?? "",
      };
      errors.push(
        ...issues
          .slice(0, MAX_LISTED - errors.length)
          .map((issue) => ({ rowNumber, ...ids, ...issue })),
      );
      const reason =
        issues.map((i) => `${i.field}: ${i.reason}`).join("; ") ||
        "Columns don't match the project schema";
      rejected.push({ rowNumber, kind: "REJECTED", reason, data: row });
    } else if (firstSeen.has(key)) {
      status = "duplicate";
      const what = periodHeaders.length
        ? "facility-unit-period"
        : "facility-unit-year";
      const reason = `Same ${what} as row ${firstSeen.get(key)}; skipped`;
      if (duplicates.length < MAX_LISTED) {
        duplicates.push({
          rowNumber,
          firstSeenRow: firstSeen.get(key),
          facilityId: fid as number,
          unitId: uid as string,
          // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- "" → null
          year: year || null,
          reason,
        });
      }
      rejected.push({ rowNumber, kind: "DUPLICATE", reason, data: row });
    } else {
      status = "valid";
      firstSeen.set(key, rowNumber);
      years.set(String(year), (years.get(String(year)) ?? 0) + 1);
      if (!facilities.has(fid)) facilities.set(fid, values.facilities);
      const unitKey = JSON.stringify([fid, uid]);
      if (!units.has(unitKey)) {
        units.set(unitKey, { ...values.units, facilityId: fid });
      }
      if (isAnnual) {
        // Blank metrics stay null (not reported), distinct from a reported 0. Attribute keys are
        // included only when the file has the column, so records without them inherit the unit's.
        const metrics = Object.fromEntries(
          METRICS.map((m) => [m, values.annual_records[m] ?? null]),
        );
        const attributes = Object.fromEntries(
          RECORD_ATTRIBUTES.filter((a) => a in cols.units).map((a) => [
            a,
            values.units[a] ?? null,
          ]),
        );
        annual.push({
          ...metrics,
          ...attributes,
          rowNumber,
          facilityId: fid,
          unitId: uid,
          year,
        });
      }
    }
    statusCounts[status]++;
    if (rowNumber <= PREVIEW_ROWS)
      preview.push({ rowNumber, status, data: row });
  });

  let topYear: string | null = null;
  let topCount = 0;
  for (const [y, n] of years) {
    if (n > topCount) [topYear, topCount] = [y, n];
  }

  return {
    targetSchema: schema,
    destinationTables:
      schema === "UNRECOGNIZED"
        ? []
        : [
            "datasets",
            "facilities",
            "units",
            ...(isAnnual ? ["annual_records", "data_audit_logs"] : []),
          ],
    availableColumns: headers,
    tableMappings: mappings,
    periodColumns: periodHeaders,
    missingRequired: [...required]
      .sort(([t1, c1], [t2, c2]) =>
        t1 === t2 ? (c1 < c2 ? -1 : 1) : t1 < t2 ? -1 : 1,
      )
      .filter(([t, c]) => !(c in cols[t]))
      .map(([table, column]) => ({ table, column })),
    unmappedColumns: headers.filter((h) => !mappedHeaders.has(h)),
    missingValueCounts: Object.fromEntries(
      headers.map((h) => [h, missing.get(h) ?? 0]),
    ),
    reportingYear: topYear && /^\d+$/.test(topYear) ? Number(topYear) : null,
    summary: {
      totalRows: rows.length,
      validCount: statusCounts.valid,
      invalidCount: statusCounts.invalid,
      duplicateCount: statusCounts.duplicate,
    },
    validationErrors: errors,
    duplicates,
    previewRows: preview,
    rejectedRows: rejected,
    records: {
      facilities: [...facilities.values()],
      units: [...units.values()],
      annual,
    } as unknown as ParsedUpload["records"],
  };
}
