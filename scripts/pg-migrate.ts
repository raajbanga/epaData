/**
 * Applies the Postgres migrations in `drizzle-pg/` (hosted Supabase database) to the Postgres
 * `DATABASE_URL`. Local SQLite databases use `npm run db:migrate` instead.
 *
 * Usage: npm run db:pg:migrate   (reads .env.supabase.local)
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL!, { prepare: false, max: 1 });
await migrate(drizzle(client), { migrationsFolder: "drizzle-pg" });
await client.end();
console.log("Postgres migrations applied.");
