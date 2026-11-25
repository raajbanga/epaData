CREATE TABLE "annual_records" (
	"id" text PRIMARY KEY NOT NULL,
	"dataset_id" text,
	"superseded_upload_id" text,
	"facility_id" integer NOT NULL,
	"unit_internal_id" text NOT NULL,
	"year" integer NOT NULL,
	"operating_hours" double precision,
	"gross_generation_mwh" double precision,
	"heat_input_mmbtu" double precision,
	"steam_load_klb" double precision,
	"co2_mass_tons" double precision,
	"so2_mass_tons" double precision,
	"nox_mass_tons" double precision,
	"so2_controls" text,
	"nox_controls" text,
	"pm_controls" text,
	"hg_controls" text,
	"program_code" text,
	"co2_intensity_lbs_mwh" double precision,
	"heat_rate_mmbtu_mwh" double precision
);
--> statement-breakpoint
CREATE TABLE "data_audit_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"annual_record_id" text NOT NULL,
	"flag_type" text NOT NULL,
	"severity" text NOT NULL,
	"details" text NOT NULL,
	"created_at" bigint DEFAULT extract(epoch from now())::bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "datasets" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"reporting_year" integer NOT NULL,
	"imported_at" bigint DEFAULT extract(epoch from now())::bigint NOT NULL,
	"raw_record_count" integer DEFAULT 0 NOT NULL,
	"valid_records" integer DEFAULT 0 NOT NULL,
	"flagged_records" integer DEFAULT 0 NOT NULL,
	"inserted_records" integer,
	"updated_records" integer,
	"unchanged_records" integer,
	"dropped_records" integer,
	"original_filename" text,
	"archived_path" text,
	"query_params" text,
	"notes" text
);
--> statement-breakpoint
CREATE TABLE "facilities" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"state_code" text NOT NULL,
	"county" text,
	"latitude" double precision,
	"longitude" double precision,
	"epa_region" integer,
	"nerc_region" text,
	"source_category" text,
	"owner_operator" text
);
--> statement-breakpoint
CREATE TABLE "import_issues" (
	"id" text PRIMARY KEY NOT NULL,
	"dataset_id" text NOT NULL,
	"row_number" integer NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"raw_row" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "models" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"features" text NOT NULL,
	"params" text NOT NULL,
	"train_years" text NOT NULL,
	"validation_years" text NOT NULL,
	"fit_years" text DEFAULT '' NOT NULL,
	"test_years" text NOT NULL,
	"metrics" text NOT NULL,
	"artifact" text NOT NULL,
	"artifact_path" text NOT NULL,
	"pipeline_version" text NOT NULL,
	"trained_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_cache" (
	"key" text PRIMARY KEY NOT NULL,
	"procedure" text NOT NULL,
	"input" text NOT NULL,
	"data_version" text NOT NULL,
	"value" text NOT NULL,
	"computed_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "traci_factors" (
	"id" serial PRIMARY KEY NOT NULL,
	"traci_version" text NOT NULL,
	"pollutant" text NOT NULL,
	"substance" text NOT NULL,
	"cas" text NOT NULL,
	"medium" text NOT NULL,
	"impact_category" text NOT NULL,
	"factor" double precision NOT NULL,
	"factor_unit" text NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "units" (
	"id" text PRIMARY KEY NOT NULL,
	"unit_id" text NOT NULL,
	"facility_id" integer NOT NULL,
	"unit_type" text,
	"primary_fuel" text,
	"secondary_fuel" text,
	"operating_status" text,
	"commercial_op_date" text,
	"retirement_date" text,
	"max_hourly_hi_rate" double precision,
	"nameplate_capacity_mw" double precision,
	"so2_controls" text,
	"nox_controls" text,
	"pm_controls" text,
	"hg_controls" text,
	"program_code" text
);
--> statement-breakpoint
ALTER TABLE "annual_records" ADD CONSTRAINT "annual_records_dataset_id_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_records" ADD CONSTRAINT "annual_records_superseded_upload_id_datasets_id_fk" FOREIGN KEY ("superseded_upload_id") REFERENCES "public"."datasets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_records" ADD CONSTRAINT "annual_records_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_records" ADD CONSTRAINT "annual_records_unit_internal_id_units_id_fk" FOREIGN KEY ("unit_internal_id") REFERENCES "public"."units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_audit_logs" ADD CONSTRAINT "data_audit_logs_annual_record_id_annual_records_id_fk" FOREIGN KEY ("annual_record_id") REFERENCES "public"."annual_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_issues" ADD CONSTRAINT "import_issues_dataset_id_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "units" ADD CONSTRAINT "units_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "annual_record_unit_year_idx" ON "annual_records" USING btree ("unit_internal_id","year");--> statement-breakpoint
CREATE INDEX "annual_record_facility_year_idx" ON "annual_records" USING btree ("facility_id","year");--> statement-breakpoint
CREATE INDEX "annual_record_year_co2_idx" ON "annual_records" USING btree ("year","co2_mass_tons");--> statement-breakpoint
CREATE INDEX "annual_record_dataset_idx" ON "annual_records" USING btree ("dataset_id");--> statement-breakpoint
CREATE INDEX "annual_record_superseded_upload_idx" ON "annual_records" USING btree ("superseded_upload_id");--> statement-breakpoint
CREATE INDEX "audit_annual_record_idx" ON "data_audit_logs" USING btree ("annual_record_id");--> statement-breakpoint
CREATE INDEX "facility_state_idx" ON "facilities" USING btree ("state_code");--> statement-breakpoint
CREATE INDEX "facility_name_idx" ON "facilities" USING btree ("name");--> statement-breakpoint
CREATE INDEX "facility_nerc_idx" ON "facilities" USING btree ("nerc_region");--> statement-breakpoint
CREATE INDEX "facility_source_cat_idx" ON "facilities" USING btree ("source_category");--> statement-breakpoint
CREATE INDEX "facility_county_idx" ON "facilities" USING btree ("county");--> statement-breakpoint
CREATE INDEX "import_issue_dataset_idx" ON "import_issues" USING btree ("dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "traci_factor_idx" ON "traci_factors" USING btree ("traci_version","pollutant","medium","impact_category");--> statement-breakpoint
CREATE UNIQUE INDEX "unit_facility_unit_idx" ON "units" USING btree ("facility_id","unit_id");--> statement-breakpoint
CREATE INDEX "unit_facility_id_idx" ON "units" USING btree ("facility_id");--> statement-breakpoint
CREATE INDEX "unit_primary_fuel_idx" ON "units" USING btree ("primary_fuel");--> statement-breakpoint
CREATE INDEX "unit_operating_status_idx" ON "units" USING btree ("operating_status");