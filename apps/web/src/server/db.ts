import pg from "pg";
import { env } from "./env";

// Bigint columns (microseconds, byte counts) arrive as strings by default.
// Every one Rushes stores fits in a safe integer (20 h of media is 7.2e10 µs),
// so they are parsed as numbers, and the parse fails loudly if one ever is not.
pg.types.setTypeParser(pg.types.builtins.INT8, (text) => {
  const value = Number(text);
  if (!Number.isSafeInteger(value))
    throw new Error(`bigint ${text} exceeds the safe integer range`);
  return value;
});

let pool: pg.Pool | undefined;

export function db(): pg.Pool {
  pool ??= new pg.Pool({
    connectionString: env().DATABASE_URL,
    max: 10,
    statement_timeout: 15_000,
  });
  return pool;
}
