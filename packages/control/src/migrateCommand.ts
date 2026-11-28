// Applies pending migrations to DATABASE_URL: `pnpm db:migrate`.
import { resolve } from "node:path";
import pg from "pg";
import { migrate } from "./migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("set DATABASE_URL to the control database");
const pool = new pg.Pool({ connectionString: url, max: 1 });
const applied = await migrate(pool, resolve(import.meta.dirname, "../../../db/migrations"));
process.stdout.write(applied.length ? `applied ${applied.join(", ")}\n` : "already up to date\n");
await pool.end();
