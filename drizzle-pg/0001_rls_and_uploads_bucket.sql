-- The app connects as the database owner, which bypasses RLS. Enabling it with no policies keeps
-- Supabase's public Data API (anon/authenticated keys) from reading or writing these tables.
ALTER TABLE "facilities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "datasets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "annual_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "data_audit_logs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "import_issues" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "traci_factors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "models" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "result_cache" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- Private bucket for uploaded files: on the hosted build the browser uploads with a signed URL from /api/upload/url,
-- and the server reads and archives them with the secret key. 100 MB matches the upload limit.
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('uploads', 'uploads', false, 104857600)
ON CONFLICT (id) DO NOTHING;
