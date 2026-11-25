/**
 * Postgres tables for the hosted (Supabase) database: the DDL behind `npm run db:pg:generate`, and
 * the schema the Postgres connection is given for relational queries. Queries otherwise use the
 * SQLite definitions in `schema.ts` on both databases, so these tables store and return values the
 * same way: timestamps as unix seconds read as Dates, JSON as text, numbers as double precision.
 * Keep it in step with `schema.ts` (`schema-parity.test.ts` checks the columns).
 */
import { relations, sql } from "drizzle-orm";
import type { ModelArtifact, ModelKind } from "~/lib/model";
import {
  customType,
  doublePrecision as real,
  index,
  integer,
  pgTable,
  serial,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** Unix seconds in a bigint, read as a Date: what SQLite's `integer({ mode: "timestamp" })` does. */
const epochSeconds = customType<{ data: Date; driverData: number | string }>({
  dataType: () => "bigint",
  toDriver: (value) => Math.floor(value.getTime() / 1000),
  fromDriver: (value) => new Date(Number(value) * 1000),
});

/** JSON stored as text: what SQLite's `text({ mode: "json" })` does. */
const jsonText = customType<{ data: unknown; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => JSON.parse(value) as unknown,
});

/**
 * Facilities: Master table representing power plants / generating facilities (EPA ORISPL).
 * Enriched with electric reliability grid region (NERC), industrial category, owner/operator, and EPA region.
 */
export const facilities = pgTable(
  "facilities",
  {
    id: integer("id").primaryKey(), // EPA ORISPL / Facility ID
    name: text("name").notNull(),
    stateCode: text("state_code").notNull(),
    county: text("county"),
    latitude: real("latitude"),
    longitude: real("longitude"),
    epaRegion: integer("epa_region"), // EPA Region (1-10)
    nercRegion: text("nerc_region"), // e.g. ERCOT, SERC, WECC, RFC, MRO, SPP
    sourceCategory: text("source_category"), // e.g. Electric Utility, Cogeneration, Industrial Boiler
    ownerOperator: text("owner_operator"), // Operating utility and owner entity
  },
  (t) => [
    index("facility_state_idx").on(t.stateCode),
    index("facility_name_idx").on(t.name),
    index("facility_nerc_idx").on(t.nercRegion),
    index("facility_source_cat_idx").on(t.sourceCategory),
    index("facility_county_idx").on(t.county), // County search (equality)
  ],
);

/**
 * Units: Generating units (boilers, combustion turbines, combined cycle trains).
 * Enriched with operating status, nameplate capacity, heat input rating, and environmental controls.
 */
export const units = pgTable(
  "units",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    unitId: text("unit_id").notNull(), // EPA Unit ID (e.g. "1", "2", "CT1")
    facilityId: integer("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    unitType: text("unit_type"),
    primaryFuel: text("primary_fuel"),
    secondaryFuel: text("secondary_fuel"),
    operatingStatus: text("operating_status"), // e.g. Operating, Retired
    commercialOpDate: text("commercial_op_date"), // Commissioning date
    retirementDate: text("retirement_date"), // Retirement date, if retired
    maxHourlyHIRate: real("max_hourly_hi_rate"), // Max heat input rate (mmBtu/hr)
    nameplateCapacityMW: real("nameplate_capacity_mw"), // Electric nameplate capacity in MW
    so2Controls: text("so2_controls"), // e.g. Wet Limestone Scrubber
    noxControls: text("nox_controls"), // e.g. Low NOx Burner, SCR, SNCR
    pmControls: text("pm_controls"), // e.g. Electrostatic Precipitator, Fabric Filter
    hgControls: text("hg_controls"), // e.g. Activated Carbon Sorbent Injection
    programCode: text("program_code"), // e.g. ARP, CSNOX, MATS
  },
  (t) => [
    uniqueIndex("unit_facility_unit_idx").on(t.facilityId, t.unitId),
    index("unit_facility_id_idx").on(t.facilityId),
    index("unit_primary_fuel_idx").on(t.primaryFuel),
    index("unit_operating_status_idx").on(t.operatingStatus),
  ],
);

/**
 * Datasets: Ingestion batch tracking for API syncs or bulk CSV file uploads.
 */
export const datasets = pgTable("datasets", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  source: text("source").notNull(), // "API" | "BULK_CSV" | "BULK_EXCEL"
  reportingYear: integer("reporting_year").notNull(),
  importedAt: epochSeconds("imported_at")
    .default(sql`extract(epoch from now())::bigint`)
    .notNull(),
  rawRecordCount: integer("raw_record_count").default(0).notNull(),
  validRecords: integer("valid_records").default(0).notNull(),
  flaggedRecords: integer("flagged_records").default(0).notNull(),
  // How the stored records compared with what the database held before this import (null = not tracked yet)
  insertedRecords: integer("inserted_records"),
  updatedRecords: integer("updated_records"),
  unchangedRecords: integer("unchanged_records"),
  droppedRecords: integer("dropped_records"), // rejected + duplicate source rows (listed in import_issues)
  originalFilename: text("original_filename"), // Uploaded file name (uploads only)
  archivedPath: text("archived_path"), // Copy of the original file under uploads/
  queryParams: jsonText("query_params").$type<Record<string, unknown>>(), // CAMPD retrieval parameters (API only)
  notes: text("notes"),
});

/**
 * Annual Records: Apportioned emissions and operational metrics per unit per year.
 */
export const annualRecords = pgTable(
  "annual_records",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    datasetId: text("dataset_id").references(() => datasets.id, {
      onDelete: "cascade",
    }),
    // The upload this record last came from before a CAMPD sync took it over (null once an upload owns it again).
    supersededUploadId: text("superseded_upload_id").references(
      () => datasets.id,
      { onDelete: "set null" },
    ),
    facilityId: integer("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    unitInternalId: text("unit_internal_id")
      .notNull()
      .references(() => units.id, { onDelete: "cascade" }),
    year: integer("year").notNull(),
    // Metrics are NULL when the source did not report them (distinct from a reported 0).
    operatingHours: real("operating_hours"),
    grossGenerationMWh: real("gross_generation_mwh"),
    heatInputMMBtu: real("heat_input_mmbtu"),
    steamLoadKlb: real("steam_load_klb"), // Steam load (1000 lb)
    co2MassTons: real("co2_mass_tons"),
    so2MassTons: real("so2_mass_tons"),
    noxMassTons: real("nox_mass_tons"),

    // Control and program information as reported for this year (units hold the latest values)
    so2Controls: text("so2_controls"),
    noxControls: text("nox_controls"),
    pmControls: text("pm_controls"),
    hgControls: text("hg_controls"),
    programCode: text("program_code"),

    // Derived rates, computed on write by deriveRates (~/lib/emissions-metrics)
    co2IntensityLbsMWh: real("co2_intensity_lbs_mwh"), // (co2MassTons * 2000) / grossGenerationMWh
    heatRateMMBtuMWh: real("heat_rate_mmbtu_mwh"), // heatInputMMBtu / grossGenerationMWh
  },
  (t) => [
    uniqueIndex("annual_record_unit_year_idx").on(t.unitInternalId, t.year),
    // (facility, year) serves the per-facility year subqueries; with only (year, co2) SQLite scanned a whole year per facility.
    index("annual_record_facility_year_idx").on(t.facilityId, t.year),
    index("annual_record_year_co2_idx").on(t.year, t.co2MassTons),
    // Per-dataset record counts in the dataset history (owned, and taken over by a sync).
    index("annual_record_dataset_idx").on(t.datasetId),
    index("annual_record_superseded_upload_idx").on(t.supersededUploadId),
  ],
);

/**
 * Data Audit Logs: Recorded anomalies and validation flags for annual records.
 */
export const dataAuditLogs = pgTable(
  "data_audit_logs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    annualRecordId: text("annual_record_id")
      .notNull()
      .references(() => annualRecords.id, { onDelete: "cascade" }),
    flagType: text("flag_type").notNull(), // one of AUDIT_RULES (~/lib/emissions-metrics)
    severity: text("severity").notNull(), // "WARN" | "ERROR"
    details: text("details").notNull(),
    createdAt: epochSeconds("created_at")
      .default(sql`extract(epoch from now())::bigint`)
      .notNull(),
  },
  (t) => [index("audit_annual_record_idx").on(t.annualRecordId)],
);

/**
 * Import Issues: Upload rows that were rejected or skipped as duplicates (the data-quality report),
 * kept so invalid records are never silently discarded.
 */
export const importIssues = pgTable(
  "import_issues",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    datasetId: text("dataset_id")
      .notNull()
      .references(() => datasets.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(),
    kind: text("kind").notNull(), // "REJECTED" | "DUPLICATE"
    reason: text("reason").notNull(),
    rawRow: jsonText("raw_row").$type<Record<string, string>>().notNull(),
  },
  (t) => [index("import_issue_dataset_idx").on(t.datasetId)],
);

/**
 * TRACI Factors: EPA TRACI characterization factors for the CAMPD pollutants,
 * loaded from data/traci by `npm run traci:import`. One row per substance and impact category.
 */
export const traciFactors = pgTable(
  "traci_factors",
  {
    id: serial("id").primaryKey(),
    traciVersion: text("traci_version").notNull(), // e.g. "2.2"
    pollutant: text("pollutant").notNull(), // CAMPD pollutant: "co2" | "so2" | "nox"
    substance: text("substance").notNull(), // TRACI substance name, e.g. "NITROGEN OXIDES"
    cas: text("cas").notNull(), // TRACI's CAS number as listed, digits only ("x" when TRACI lists none)
    medium: text("medium").notNull(), // always "air" for CAMPD
    impactCategory: text("impact_category").notNull(),
    factor: real("factor").notNull(),
    factorUnit: text("factor_unit").notNull(), // equivalent unit per kg of substance, e.g. "kg SO2 eq"
    source: text("source").notNull(), // workbook, sheet, and column the factor was read from
  },
  (t) => [
    uniqueIndex("traci_factor_idx").on(
      t.traciVersion,
      t.pollutant,
      t.medium,
      t.impactCategory,
    ),
  ],
);

/**
 * Models: prediction models trained offline and registered by ml/train.py (`npm run ml:train`). `artifact` holds everything the app needs to predict without Python.
 */
export const models = pgTable("models", {
  id: text("id").primaryKey(), // e.g. "nox-ridge"
  name: text("name").notNull(),
  kind: text("kind").$type<ModelKind>().notNull(),
  target: text("target").notNull(),
  features: jsonText("features").$type<string[]>().notNull(),
  params: jsonText("params").$type<Record<string, unknown>>().notNull(),
  // Tuning fits on trainYears and scores validationYears; the saved model is then refit on both
  // (fitYears) and scored once on testYears.
  trainYears: text("train_years").notNull(), // "2016-2021"
  validationYears: text("validation_years").notNull(), // "2022-2023"
  fitYears: text("fit_years").notNull().default(""), // "2016-2023"
  testYears: text("test_years").notNull(), // "2024-2025"
  metrics: jsonText("metrics")
    .$type<Record<string, Record<string, number>>>()
    .notNull(),
  artifact: jsonText("artifact").$type<ModelArtifact>().notNull(),
  artifactPath: text("artifact_path").notNull(), // ml/models/<id>.joblib
  pipelineVersion: text("pipeline_version").notNull(), // git commit + scikit-learn version
  trainedAt: epochSeconds("trained_at").notNull(),
});

/**
 * Stored results of slow analyses, keyed by procedure and input and stamped with the data version, so a view
 * computed once (locally, or by `npm run db:precompute`) is read instead of recomputed. The
 * hosted database is read-only, so it serves what was stored before deploying.
 */
export const resultCache = pgTable("result_cache", {
  key: text("key").primaryKey(), // procedure + input as stable JSON
  procedure: text("procedure").notNull(),
  input: text("input").notNull(), // JSON, so the precompute script can recompute it
  dataVersion: text("data_version").notNull(),
  value: text("value").notNull(), // SuperJSON
  computedAt: epochSeconds("computed_at").notNull(),
});

export const facilitiesRelations = relations(facilities, ({ many }) => ({
  units: many(units),
  annualRecords: many(annualRecords),
}));

export const unitsRelations = relations(units, ({ one, many }) => ({
  facility: one(facilities, {
    fields: [units.facilityId],
    references: [facilities.id],
  }),
  annualRecords: many(annualRecords),
}));

export const datasetsRelations = relations(datasets, ({ many }) => ({
  annualRecords: many(annualRecords, { relationName: "dataset" }),
  importIssues: many(importIssues),
}));

export const annualRecordsRelations = relations(
  annualRecords,
  ({ one, many }) => ({
    facility: one(facilities, {
      fields: [annualRecords.facilityId],
      references: [facilities.id],
    }),
    unit: one(units, {
      fields: [annualRecords.unitInternalId],
      references: [units.id],
    }),
    dataset: one(datasets, {
      fields: [annualRecords.datasetId],
      references: [datasets.id],
      relationName: "dataset",
    }),
    supersededUpload: one(datasets, {
      fields: [annualRecords.supersededUploadId],
      references: [datasets.id],
    }),
    auditLogs: many(dataAuditLogs),
  }),
);

export const dataAuditLogsRelations = relations(dataAuditLogs, ({ one }) => ({
  annualRecord: one(annualRecords, {
    fields: [dataAuditLogs.annualRecordId],
    references: [annualRecords.id],
  }),
}));

export const importIssuesRelations = relations(importIssues, ({ one }) => ({
  dataset: one(datasets, {
    fields: [importIssues.datasetId],
    references: [datasets.id],
  }),
}));
