/**
 * Copies a SQLite database (default: the committed `db.sqlite`) into the hosted Postgres database
 * at `DATABASE_URL`, replacing its rows. Both store values the same way (see
 * `src/server/db/schema.pg.ts`), so rows are copied as they are. Run `npm run db:pg:migrate` first.
 *
 * Usage: npm run db:pg:copy [-- --from db.sqlite]   (reads .env.supabase.local)
 */
import path from "node:path";
import { createClient } from "@libsql/client";
import postgres from "postgres";

/** Parents first, so foreign keys hold as rows arrive. */
const TABLES = [
  "facilities",
  "units",
  "datasets",
  "annual_records",
  "data_audit_logs",
  "import_issues",
  "traci_factors",
  "models",
  "result_cache",
];

const i = process.argv.indexOf("--from");
const file = path.resolve(i >= 0 ? process.argv[i + 1]! : "db.sqlite");
const sqlite = createClient({ url: `file:${file}` });
const pg = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });

await pg.begin(async (tx) => {
  await tx.unsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} CASCADE`);
  for (const table of TABLES) {
    const { rows, columns } = await sqlite.execute(`SELECT * FROM "${table}"`);
    const records = rows.map((row) =>
      Object.fromEntries(columns.map((c) => [c, row[c] ?? null])),
    );
    // Postgres allows 65,535 parameters per statement; result_cache rows are large.
    const size =
      table === "result_cache" ? 5 : Math.floor(60_000 / columns.length);
    for (let start = 0; start < records.length; start += size) {
      const chunk = records.slice(start, start + size);
      await tx`INSERT INTO ${tx(table)} ${tx(chunk, columns)}`;
    }
    console.log(`${table}: ${records.length} rows`);
  }
  // traci_factors ids were copied explicitly, so move its sequence past them.
  await tx`SELECT setval(pg_get_serial_sequence('traci_factors', 'id'), coalesce(max(id), 0) + 1, false) FROM traci_factors`;
});
await pg.end();
console.log("Copy complete.");
