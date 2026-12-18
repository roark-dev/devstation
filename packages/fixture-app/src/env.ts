/**
 * Config loading per the repo contract (rule 2): read `.env.devstation` from the worktree root
 * (the current directory) when present, then the process environment on top. In local mode a
 * missing `PORT_<SERVICE>` or `DATABASE_URL` fails fast with a clear message.
 */
import fs from "node:fs";
import path from "node:path";

export const ENV_FILE = ".env.devstation";

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`${ENV_FILE}: malformed line: ${line}`);
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

export interface AppConfig {
  service: string;
  port: number;
  databaseUrl: string;
  worktree: string | null;
  repo: string | null;
  otlpEndpoint: string | null;
  resourceAttributes: Record<string, string>;
  traceparent: string | null;
  gitSha: string | null;
}

export class ConfigError extends Error {}

export function loadConfig(service: string, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): AppConfig {
  const file = path.join(cwd, ENV_FILE);
  const fromFile = fs.existsSync(file) ? parseEnvFile(fs.readFileSync(file, "utf8")) : {};
  const merged: Record<string, string | undefined> = { ...fromFile, ...env };

  const portVar = `PORT_${service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const missing = [portVar, "DATABASE_URL"].filter((k) => !merged[k]);
  if (missing.length > 0) {
    throw new ConfigError(
      `missing ${missing.join(", ")}: run inside a devstation worktree (${ENV_FILE} at ${cwd}) or set them in the environment`,
    );
  }
  const port = Number(merged[portVar]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${portVar} is not a port: ${merged[portVar]}`);

  const resourceAttributes: Record<string, string> = {};
  for (const pair of (merged.OTEL_RESOURCE_ATTRIBUTES ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) resourceAttributes[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim());
  }

  return {
    service,
    port,
    databaseUrl: merged.DATABASE_URL ?? "",
    worktree: merged.DEVSTATION_WORKTREE ?? resourceAttributes["devstation.worktree"] ?? null,
    repo: merged.DEVSTATION_REPO ?? resourceAttributes["devstation.repo"] ?? null,
    otlpEndpoint: merged.OTEL_EXPORTER_OTLP_ENDPOINT ?? null,
    resourceAttributes,
    traceparent: merged.TRACEPARENT ?? null,
    gitSha: merged.GIT_SHA ?? null,
  };
}

/** loadConfig for a service entry point: prints the reason and exits 78 (EX_CONFIG) when invalid. */
export function loadConfigOrExit(service: string): AppConfig {
  try {
    return loadConfig(service);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`fixture ${service}: ${err.message}\n`);
      process.exit(78);
    }
    throw err;
  }
}
