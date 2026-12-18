/**
 * `migrate` command (repo contract rule 5): applies migrations/*.sql in name order against
 * DATABASE_URL, recording each in schema_migrations. Idempotent; needs no running service.
 */
import path from "node:path";
import { appRoot, lit, query, runFile, sqlFiles } from "./db.ts";
import { loadConfig } from "./env.ts";

const { databaseUrl } = loadConfig("api");
await query(databaseUrl, "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
const applied = new Set((await query(databaseUrl, "SELECT name FROM schema_migrations")).map((r) => r[0]));
for (const file of sqlFiles(path.join(appRoot(), "migrations"))) {
  const name = path.basename(file);
  if (applied.has(name)) continue;
  await runFile(databaseUrl, file);
  await query(databaseUrl, `INSERT INTO schema_migrations (name) VALUES (${lit(name)})`);
  process.stdout.write(`applied ${name}\n`);
}
