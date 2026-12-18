/**
 * `.env.devstation` format (DESIGN.md "Env file").
 *
 * Format rules, so any language can parse it with a few lines:
 * - UTF-8, LF line endings, one `KEY=VALUE` per line.
 * - Lines starting with `#` and blank lines are ignored.
 * - No quoting, no escapes, no `export`, no variable expansion. The value is
 *   everything after the first `=`. Values never contain newlines.
 * - Keys match [A-Z][A-Z0-9_]*.
 *
 * The daemon writes the variables in the order below, preceded by one comment line.
 */
import { z } from "zod";
import { portVar } from "./ids.ts";

export const ENV_FILE_NAME = ".env.devstation";
export const ENV_FILE_HEADER = "# Written by devstationd from the worktree registry. Do not edit; changes are overwritten.";

export const OTLP_PROTOCOL = "http/protobuf";

const KEY_RE = /^[A-Z][A-Z0-9_]*$/;

export const EnvFileSchema = z
  .object({
    DEVSTATION_WORKTREE: z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    DEVSTATION_REPO: z.string().max(24).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
    DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url(),
    OTEL_EXPORTER_OTLP_PROTOCOL: z.literal(OTLP_PROTOCOL),
    OTEL_RESOURCE_ATTRIBUTES: z.string().regex(/^devstation\.worktree=[a-z0-9-]+,devstation\.repo=[a-z0-9-]+$/),
    DEVSTATION_QUEUE_NAMESPACE: z.string().regex(/^[a-z0-9_:-]+$/).optional(),
    DEVSTATION_QUEUE_ENDPOINT: z.url().optional(),
  })
  .catchall(z.string())
  .superRefine((vars, ctx) => {
    if ((vars.DEVSTATION_QUEUE_NAMESPACE === undefined) !== (vars.DEVSTATION_QUEUE_ENDPOINT === undefined)) {
      ctx.addIssue({ code: "custom", path: ["DEVSTATION_QUEUE_ENDPOINT"], message: "queue namespace and endpoint come together" });
    }
    for (const k of Object.keys(vars)) {
      if (k.startsWith("PORT_") && !/^\d{1,5}$/.test(vars[k] ?? "")) {
        ctx.addIssue({ code: "custom", path: [k], message: "port variables are integers" });
      }
    }
  });

export type EnvFileVars = z.infer<typeof EnvFileSchema>;

export interface EnvFileInput {
  worktree: string;
  repo: string;
  services: readonly string[];
  portBase: number;
  databaseUrl: string;
  otlpEndpoint: string;
  /** Set only for a repo whose manifest says `queue: "sqs"`; then `queueEndpoint` is required too. */
  queueNamespace?: string | null;
  queueEndpoint?: string | null;
}

export function resourceAttributes(worktree: string, repo: string): string {
  return `devstation.worktree=${worktree},devstation.repo=${repo}`;
}

/** The ordered variables for a worktree. */
export function envFileVars(input: EnvFileInput): [string, string][] {
  const vars: [string, string][] = [
    ["DEVSTATION_WORKTREE", input.worktree],
    ["DEVSTATION_REPO", input.repo],
    ...input.services.map((s, i): [string, string] => [portVar(s), String(input.portBase + i)]),
    ["DATABASE_URL", input.databaseUrl],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", input.otlpEndpoint],
    ["OTEL_EXPORTER_OTLP_PROTOCOL", OTLP_PROTOCOL],
    ["OTEL_RESOURCE_ATTRIBUTES", resourceAttributes(input.worktree, input.repo)],
  ];
  if (input.queueNamespace) {
    if (!input.queueEndpoint) throw new RangeError("a queue namespace needs the queue endpoint");
    vars.push(["DEVSTATION_QUEUE_NAMESPACE", input.queueNamespace], ["DEVSTATION_QUEUE_ENDPOINT", input.queueEndpoint]);
  }
  return vars;
}

export function renderEnvFile(input: EnvFileInput): string {
  const lines = envFileVars(input).map(([k, v]) => `${k}=${v}`);
  return `${ENV_FILE_HEADER}\n${lines.join("\n")}\n`;
}

export class EnvFileParseError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(`.env.devstation line ${line}: ${message}`);
    this.line = line;
  }
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  text.split("\n").forEach((raw, i) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() === "" || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new EnvFileParseError(i + 1, "expected KEY=VALUE");
    const key = line.slice(0, eq);
    if (!KEY_RE.test(key)) throw new EnvFileParseError(i + 1, `invalid key ${JSON.stringify(key)}`);
    out[key] = line.slice(eq + 1);
  });
  return out;
}

/** Postgres connection URL for one database. */
export function databaseUrl(
  pg: { user: string; password: string; host: string; port: number },
  database: string,
): string {
  const u = encodeURIComponent(pg.user);
  const p = encodeURIComponent(pg.password);
  return `postgres://${u}:${p}@${pg.host}:${pg.port}/${database}`;
}
