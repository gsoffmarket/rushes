// migrate applies db/migrations/*.sql in filename order, each in its own
// transaction, under an advisory lock so two deploys cannot race. Migrations
// only move forward; an applied file is never edited, so its hash is checked.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

const LOCK_ID = 0x7275736865; // "rushe"

export async function migrate(pool: Pool, directory: string): Promise<string[]> {
  const files = (await readdir(directory))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  const client = await pool.connect();
  const applied: string[] = [];
  let failed = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query<{ name: string; sha256: string }>(
      "SELECT name, sha256 FROM schema_migrations",
    );
    const done = new Map(rows.map((row) => [row.name, row.sha256]));
    for (const name of files) {
      const sql = await readFile(join(directory, name), "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      const previous = done.get(name);
      if (previous !== undefined) {
        if (previous !== sha256)
          throw new Error(
            `migration ${name} changed after it was applied; add a new migration instead`,
          );
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [
          name,
          sha256,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`apply migration ${name}: ${(error as Error).message}`);
      }
      applied.push(name);
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // After a failure the connection state is unknown, so it is destroyed,
    // which also drops the session-level advisory lock.
    if (failed) client.release(true);
    else {
      await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
      client.release();
    }
  }
  return applied;
}
