// Runs once when the server starts: bring the control database schema up to
// date before serving. The migrator holds an advisory lock, so the web app
// and the supervisor can both call it safely.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || !process.env.MIGRATIONS_DIR) return;
  const { migrate } = await import("@rushes/control/migrate");
  const { db } = await import("./server/db");
  const applied = await migrate(db(), process.env.MIGRATIONS_DIR);
  if (applied.length > 0) console.log(JSON.stringify({ level: "info", at: "migrate", applied }));
}
