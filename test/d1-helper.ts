/**
 * Test helper: a real SQLite database (node:sqlite, in memory) behind a small
 * D1-shaped wrapper, with schema/db.sql already applied. So the store tests run
 * the actual SQL, not a mock of it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface TestDb {
  db: D1Database;
  raw: DatabaseSync;
}

type SqlValue = string | number | null | bigint;

export function makeTestDb(): TestDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(join(import.meta.dirname, "..", "schema", "db.sql"), "utf8"));

  const db = {
    prepare(sql: string) {
      let params: SqlValue[] = [];
      const statement = {
        bind(...args: SqlValue[]) {
          params = args;
          return statement;
        },
        async first<T>(column?: string): Promise<T | null> {
          const row = raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;
          if (!row) return null;
          if (column) return (row[column] ?? null) as T | null;
          return { ...row } as T;
        },
        async run() {
          const result = raw.prepare(sql).run(...params);
          return {
            success: true,
            meta: {
              changes: Number(result.changes),
              last_row_id: Number(result.lastInsertRowid),
            },
            results: [],
          };
        },
        async all() {
          const rows = raw.prepare(sql).all(...params) as Record<string, unknown>[];
          return {
            success: true,
            meta: { changes: 0 },
            results: rows.map((row) => ({ ...row })),
          };
        },
      };
      return statement;
    },
  } as unknown as D1Database;

  return { db, raw };
}
