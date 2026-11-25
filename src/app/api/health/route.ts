import { count } from "drizzle-orm";

import { db } from "~/server/db";
import { datasets } from "~/server/db/schema";

/** Never cached: every call reaches the database. */
export const dynamic = "force-dynamic";

/**
 * Health check that runs a real query, so the scheduled keep-alive workflow
 * (`.github/workflows/supabase-keepalive.yml`) counts as database activity and the
 * free-tier Supabase project isn't paused for inactivity.
 */
export async function GET() {
  try {
    const [row] = await db.select({ datasets: count() }).from(datasets);
    return Response.json({ ok: true, datasets: row?.datasets ?? 0 });
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Database error",
      },
      { status: 503 },
    );
  }
}
