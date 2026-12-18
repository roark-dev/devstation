/**
 * `seed` command (repo contract rule 5): runs seed/*.sql against DATABASE_URL. Seed files are
 * written to be idempotent (ON CONFLICT DO NOTHING).
 */
import path from "node:path";
import { appRoot, runFile, sqlFiles } from "./db.ts";
import { loadConfig } from "./env.ts";

const { databaseUrl } = loadConfig("api");
for (const file of sqlFiles(path.join(appRoot(), "seed"))) {
  await runFile(databaseUrl, file);
  process.stdout.write(`seeded ${path.basename(file)}\n`);
}
