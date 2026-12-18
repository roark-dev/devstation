/**
 * Postgres access through the `psql` CLI, which keeps the fixture app dependency-free.
 * Every query takes the database from DATABASE_URL (repo contract rule 5).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface QueryStats {
  dbQueries: number;
  dbMs: number;
}

/** Runs SQL and returns rows as arrays of strings (psql unaligned, tab-separated). */
export async function query(databaseUrl: string, sql: string, stats?: QueryStats): Promise<string[][]> {
  const t0 = performance.now();
  try {
    const { stdout } = await run("psql", [databaseUrl, "-X", "-q", "-At", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-c", sql], {
      timeout: 15_000,
    });
    return stdout
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split("\t"));
  } finally {
    if (stats) {
      stats.dbQueries += 1;
      stats.dbMs += performance.now() - t0;
    }
  }
}

export async function runFile(databaseUrl: string, file: string): Promise<void> {
  await run("psql", [databaseUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-1", "-f", file], { timeout: 60_000 });
}

/** SQL string literal. */
export function lit(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

export function appRoot(): string {
  return path.resolve(import.meta.dirname, "..");
}

export function sqlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .toSorted()
    .map((f) => path.join(dir, f));
}
