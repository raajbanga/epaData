import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { sql, type SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { env } from "~/env";
import * as schema from "./schema";
import * as pgSchema from "./schema.pg";

/** Relative `file:` URLs resolve against the project root, so scripts and the server share one file. */
const resolveDatabaseUrl = (rawUrl: string) =>
  rawUrl.startsWith("file:")
    ? `file:${path.resolve(process.cwd(), rawUrl.slice(5))}`
    : rawUrl;

/**
 * SQLite (`file:` URL) by default. A `postgres://` URL selects Postgres instead: the hosted
 * Vercel build uses Supabase. Postgres tables mirror SQLite's storage (`schema.pg.ts`: timestamps
 * as seconds, JSON as text), so the same table definitions and queries serve both.
 */
export const isPostgres = /^postgres(ql)?:\/\//.test(env.DATABASE_URL);

/** Cache the connection in development so HMR doesn't open a new one per update. */
const globalForDb = globalThis as unknown as {
  client: Client | undefined;
  pg: postgres.Sql | undefined;
};

function connectSqlite() {
  const client =
    globalForDb.client ??
    createClient({
      url: resolveDatabaseUrl(env.DATABASE_URL),
      authToken: env.DATABASE_AUTH_TOKEN,
    });
  if (env.NODE_ENV !== "production") globalForDb.client = client;
  return drizzle(client, { schema });
}

function connectPostgres() {
  const client =
    globalForDb.pg ??
    postgres(env.DATABASE_URL, {
      // Supabase's transaction pooler (port 6543) doesn't support prepared statements.
      prepare: false,
      max: 5,
      idle_timeout: 20,
      onnotice: () => undefined,
      // COUNT gives bigint and ROUND(numeric) numeric; read them as numbers, as SQLite returns them.
      types: {
        bigint: {
          to: 20,
          from: [20, 1700],
          serialize: (v: number) => String(v),
          parse: (v: string) => Number(v),
        },
      },
    });
  if (env.NODE_ENV !== "production") globalForDb.pg = client;
  // Typed as the SQLite database: queries use the SQLite tables on both, and results match.
  // Relational queries (`db.query`) use the Postgres tables, which read values back the same way.
  return drizzlePostgres(client, { schema: pgSchema }) as unknown as ReturnType<
    typeof connectSqlite
  >;
}

export const db = isPostgres ? connectPostgres() : connectSqlite();

/** Comma-separated distinct values of `expr` (GROUP_CONCAT in SQLite, STRING_AGG in Postgres). */
export const distinctList = (expr: SQLWrapper) =>
  isPostgres
    ? sql<string>`STRING_AGG(DISTINCT ${expr}, ',')`
    : sql<string>`GROUP_CONCAT(DISTINCT ${expr})`;
