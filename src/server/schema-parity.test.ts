import assert from "node:assert/strict";
import test from "node:test";
import { getTableColumns, getTableName, Table } from "drizzle-orm";

import * as pg from "./db/schema.pg";
import * as sqlite from "./db/schema";

const tables = (mod: Record<string, unknown>) =>
  Object.fromEntries(
    Object.values(mod)
      .filter((v): v is Table => v instanceof Table)
      .map((t) => [
        getTableName(t),
        Object.values(getTableColumns(t))
          .map((c) => `${c.name}${c.notNull ? "" : "?"}`)
          .sort(),
      ]),
  );

void test("the Postgres DDL has the same tables and columns as the SQLite schema", () => {
  assert.deepEqual(tables(pg), tables(sqlite));
});
