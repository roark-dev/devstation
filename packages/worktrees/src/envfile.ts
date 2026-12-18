/**
 * `.env.devstation` at the worktree root (DESIGN.md "Env file"), rendered by the contract's
 * `renderEnvFile` from the registry entry and config.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  ENV_FILE_NAME,
  databaseUrl,
  envFileVars,
  parseEnvFile,
  renderEnvFile,
  type DevstationConfig,
  type EnvFileInput,
  type RepoEntry,
  type WorktreeEntry,
} from "@devstation/contracts";
import { isNotFound, writeAtomic } from "./registry.ts";

export function pgUrl(config: DevstationConfig, database: string): string {
  return databaseUrl({ ...config.postgres, port: config.ports.postgres }, database);
}

export function envInput(entry: WorktreeEntry, repo: RepoEntry, config: DevstationConfig, database = entry.database): EnvFileInput {
  if (entry.port_base === null) throw new Error(`worktree ${entry.id} has no port block`);
  return {
    worktree: entry.id,
    repo: entry.repo,
    services: repo.manifest.services,
    portBase: entry.port_base,
    databaseUrl: pgUrl(config, database),
    otlpEndpoint: `http://localhost:${config.ports.otlp_http}`,
    queueNamespace: entry.queue_namespace,
    queueEndpoint: entry.queue_namespace === null ? null : config.queue.endpoint,
  };
}

/** The variables a repo command sees for this worktree, optionally pointed at another database. */
export function envVars(entry: WorktreeEntry, repo: RepoEntry, config: DevstationConfig, database?: string): Record<string, string> {
  return Object.fromEntries(envFileVars(envInput(entry, repo, config, database)));
}

export function envFilePath(entry: WorktreeEntry): string {
  return path.join(entry.path, ENV_FILE_NAME);
}

export async function writeEnvFile(entry: WorktreeEntry, repo: RepoEntry, config: DevstationConfig): Promise<string> {
  const file = envFilePath(entry);
  await writeAtomic(file, renderEnvFile(envInput(entry, repo, config)));
  return file;
}

export async function envFileStatus(
  entry: WorktreeEntry,
  repo: RepoEntry,
  config: DevstationConfig,
): Promise<{ path: string; present: boolean; matches_registry: boolean }> {
  const file = envFilePath(entry);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return { path: file, present: false, matches_registry: false };
    throw err;
  }
  let matches = false;
  try {
    const actual = parseEnvFile(text);
    const expected = Object.fromEntries(envFileVars(envInput(entry, repo, config)));
    matches = JSON.stringify(Object.entries(actual).toSorted()) === JSON.stringify(Object.entries(expected).toSorted());
  } catch {
    matches = false;
  }
  return { path: file, present: true, matches_registry: matches };
}
