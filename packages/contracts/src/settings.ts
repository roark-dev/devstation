/**
 * Settings: the config fields the UI's Settings screen edits through `PATCH /api/config`, how a
 * change is validated (the config schema plus port clashes), what applies live and what needs a
 * daemon restart, and overrides-only persistence (config.json holds only what differs from the
 * defaults). Browser-safe: the UI and the daemon share it.
 */
import { z } from "zod";
import { ConfigSchema, defaultConfig, endpointPort, isLocalEndpoint, type DevstationConfig } from "./config.ts";
import { AGENT_TOOLS } from "./keys.ts";

export const SETTING_PATHS = [
  "retention.agent_days",
  "retention.index_days",
  "retention.app_days",
  "retention.tombstone_days",
  "warnings.bucket_gb",
  "warnings.free_disk_gb",
  "warnings.indexer_lag_minutes",
  "warnings.reaper_stale_hours",
  "warnings.silent_service_minutes",
  "mcp.response_cap_bytes",
  "mcp.max_search_window_days",
  "notifications.enabled",
  "ports.daemon",
  "ports.otlp_http",
  "ports.otlp_grpc",
  "ports.postgres",
  "ports.store_console",
  "store.endpoint",
  "queue.endpoint",
] as const;
export type SettingPath = (typeof SETTING_PATHS)[number];

export const SETTING_GROUPS = [
  { id: "retention", label: "Retention", note: "Applies at once: the bucket lifecycle rules are re-applied and the sweeper uses the new days." },
  { id: "warnings", label: "Warnings", note: "Applies at once to the overview's warnings." },
  { id: "mcp", label: "MCP", note: "Applies at once to MCP and telemetry queries." },
  { id: "notifications", label: "Notifications", note: "Applies at once. Warnings always stay on the overview." },
  { id: "ports", label: "Ports and endpoints", note: "Saved now, used after a daemon restart (the stack is re-rendered on start)." },
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number]["id"];

export type SettingKind = "integer" | "number" | "boolean" | "port" | "endpoint" | "endpoint_or_aws";

export interface SettingMeta {
  group: SettingGroup;
  label: string;
  kind: SettingKind;
  /** `live`: the running daemon uses it at once. `restart`: saved, used after a restart. */
  apply: "live" | "restart";
  unit: string | null;
  help: string;
}

const live = (group: SettingGroup, label: string, kind: SettingKind, unit: string | null, help: string): SettingMeta => ({ group, label, kind, apply: "live", unit, help });
const restart = (label: string, kind: SettingKind, help: string): SettingMeta => ({ group: "ports", label, kind, apply: "restart", unit: null, help });

export const SETTING_FIELDS: Record<SettingPath, SettingMeta> = {
  "retention.agent_days": live("retention", "Agent telemetry (agent/)", "integer", "days", "Bucket lifecycle rule for raw Claude Code and Codex records."),
  "retention.index_days": live("retention", "Index (index/)", "integer", "days", "Session summaries, spend rollups and storage snapshots."),
  "retention.app_days": live("retention", "App telemetry backstop (app/)", "integer", "days", "App records also go when their worktree is reaped."),
  "retention.tombstone_days": live("retention", "Reaped worktree records", "integer", "days", "Stored only: nothing prunes reaped registry entries yet."),
  "warnings.bucket_gb": live("warnings", "Bucket size", "number", "GB", "Warn when the telemetry bucket is larger."),
  "warnings.free_disk_gb": live("warnings", "Free disk", "number", "GB", "Warn when the data volume has less free space."),
  "warnings.indexer_lag_minutes": live("warnings", "Indexer lag", "number", "minutes", "Warn when the indexer checkpoint is older."),
  "warnings.reaper_stale_hours": live("warnings", "Reaper last run", "number", "hours", "Warn when the reaper has not run for longer."),
  "warnings.silent_service_minutes": live("warnings", "Silent service", "number", "minutes", "Warn when a listening service sends no telemetry for longer."),
  "mcp.response_cap_bytes": live("mcp", "Response cap", "integer", "bytes", "Largest MCP or telemetry response without a cursor."),
  "mcp.max_search_window_days": live("mcp", "Search window", "number", "days", "Widest time window a search or trace lookup scans."),
  "notifications.enabled": live("notifications", "Notifications", "boolean", null, "In-app toasts and macOS notification banners for new warnings."),
  "ports.daemon": restart("Daemon (web UI, API, MCP)", "port", "The UI moves to this port after the restart."),
  "ports.otlp_http": restart("OTLP/HTTP (collector)", "port", "Agents and apps send telemetry here; agent settings name this port."),
  "ports.otlp_grpc": restart("OTLP/gRPC (collector)", "port", "The collector's gRPC receiver."),
  "ports.postgres": restart("Postgres", "port", "Worktree env files name this port."),
  "ports.store_console": restart("RustFS console", "port", "The store's web console."),
  "store.endpoint": restart("Store endpoint (S3)", "endpoint_or_aws", "A local endpoint runs RustFS on its port. Empty means AWS S3."),
  "queue.endpoint": restart("Queue endpoint (SQS)", "endpoint", "A local endpoint runs ElasticMQ on its port."),
};

export const SettingValueSchema = z.union([z.number(), z.boolean(), z.string(), z.null()]);
export type SettingValue = z.infer<typeof SettingValueSchema>;

const isoTime = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

export const ConfigPatchRequestSchema = z
  .object({
    /** Setting path to its new value. A value equal to the default removes the override. */
    set: z.partialRecord(z.enum(SETTING_PATHS), SettingValueSchema),
    /** Required when a bucket retention setting gets shorter (see the preview). */
    confirm_retention_decrease: z.boolean().default(false),
  })
  .strict();
export type ConfigPatchRequest = z.input<typeof ConfigPatchRequestSchema>;

export const SettingChangeSchema = z.object({
  path: z.enum(SETTING_PATHS),
  from: SettingValueSchema,
  to: SettingValueSchema,
  apply: z.enum(["live", "restart"]),
});
export type SettingChange = z.infer<typeof SettingChangeSchema>;

/** What shortening bucket retention would delete, from a listing of the bucket. */
export const RetentionPreviewSchema = z.object({
  listed_at: isoTime,
  rules: z.array(z.object({ path: z.enum(SETTING_PATHS), prefix: z.string(), from_days: z.number(), to_days: z.number(), objects: count, bytes: count })),
  /** Per area, the key path before its date (e.g. `agent/claude-code/logs`), largest first. */
  areas: z.array(z.object({ area: z.string(), objects: count, bytes: count })),
  total: z.object({ objects: count, bytes: count }),
});
export type RetentionPreview = z.infer<typeof RetentionPreviewSchema>;

/**
 * One-off purge of agent telemetry (`agent/` raw objects) by key date, as the retention sweeper
 * deletes: an object goes when its key's day ended at least `older_than_days` days ago. Config is
 * untouched. `tool` limits it to one agent tool.
 */
export const AgentPurgeInputSchema = z.object({
  older_than_days: z.number().int().min(1),
  tool: z.enum(AGENT_TOOLS).optional(),
});
export type AgentPurgeInput = z.infer<typeof AgentPurgeInputSchema>;

/** What a purge deletes (preview) or deleted: per area (`agent/<tool>/<signal>`, largest first) and in total. */
export const AgentPurgePreviewSchema = z.object({
  listed_at: isoTime,
  older_than_days: z.number().int().min(1),
  tool: z.enum(AGENT_TOOLS).nullable(),
  /** The first day kept: objects whose key day is earlier go. */
  keep_from: z.iso.date(),
  areas: z.array(z.object({ area: z.string(), objects: count, bytes: count })),
  total: z.object({ objects: count, bytes: count }),
});
export type AgentPurgePreview = z.infer<typeof AgentPurgePreviewSchema>;

export const AgentPurgeResultSchema = z.object({
  deleted: AgentPurgePreviewSchema,
  /** The index rebuild that followed (sessions and rollups now reflect only what is left). */
  index: z.object({ objects_read: count, sessions_written: count, rollups_written: count, duration_ms: z.number().nonnegative() }),
});
export type AgentPurgeResult = z.infer<typeof AgentPurgeResultSchema>;

export const ConfigPreviewSchema = z.object({
  changes: z.array(SettingChangeSchema),
  /** True when the patch shortens bucket retention: PATCH then needs `confirm_retention_decrease`. */
  needs_confirmation: z.boolean(),
  retention: RetentionPreviewSchema.nullable(),
});
export type ConfigPreview = z.infer<typeof ConfigPreviewSchema>;

/** `GET /api/config`. Credentials are redacted in every config here. */
export const ConfigViewSchema = z.object({
  file: z.string(),
  /** The config as saved in config.json (defaults filled in). */
  saved: ConfigSchema,
  /** What this daemon process runs with; differs from `saved` only in restart settings. */
  running: ConfigSchema,
  defaults: ConfigSchema,
  /** config.json's content: only what differs from the defaults. */
  overrides: z.record(z.string(), z.unknown()),
  /** Saved restart settings this process does not use yet. */
  restart_pending: z.array(SettingChangeSchema),
  /** The daemon runs under its LaunchAgent, so `POST /api/daemon/restart` can restart it. */
  supervised: z.boolean(),
});
export type ConfigView = z.infer<typeof ConfigViewSchema>;

export const ConfigPatchResponseSchema = z.object({
  changes: z.array(SettingChangeSchema),
  restart_required: z.boolean(),
  /** Retention changed: the lifecycle rules re-applied to the bucket (null when retention did not change). */
  lifecycle: z.object({ applied: z.boolean(), read_back: z.boolean(), error: z.string().nullable() }).nullable(),
  view: ConfigViewSchema,
});
export type ConfigPatchResponse = z.infer<typeof ConfigPatchResponseSchema>;

export const DaemonRestartResponseSchema = z.object({ restarting: z.boolean(), supervised: z.boolean(), message: z.string() });
export type DaemonRestartResponse = z.infer<typeof DaemonRestartResponseSchema>;

/** API error details for a refused patch: one message per setting path. */
export const FieldErrorsSchema = z.object({ fields: z.record(z.string(), z.string()) });

// ---------------------------------------------------------------- helpers

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The value at a dotted path, or undefined. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split(".")) {
    if (!isObj(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function setPath(obj: Obj, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  let cur = obj;
  for (const k of keys) {
    const next = cur[k];
    if (isObj(next)) cur = next;
    else {
      const fresh: Obj = {};
      cur[k] = fresh;
      cur = fresh;
    }
  }
  cur[last] = value;
}

function diff(value: unknown, base: unknown): unknown {
  if (isObj(value) && isObj(base)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const d = diff(v, base[k]);
      if (d !== undefined) out[k] = d;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  return same(value, base) ? undefined : structuredClone(value);
}

/** What differs from the defaults; `ConfigSchema.parse(overridesOf(c))` equals `c`. */
export function overridesOf(config: DevstationConfig): Obj {
  const d = diff(config, defaultConfig());
  return isObj(d) ? d : {};
}

/** Zod issues as one message per dotted path. */
export function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of err.issues) {
    const p = i.path.map(String).join(".") || "(root)";
    out[p] ??= i.message;
  }
  return out;
}

/** The fixed local ports a config uses, by setting path. */
function fixedPorts(c: DevstationConfig): [SettingPath, number][] {
  const out: [SettingPath, number][] = [
    ["ports.daemon", c.ports.daemon],
    ["ports.otlp_http", c.ports.otlp_http],
    ["ports.otlp_grpc", c.ports.otlp_grpc],
    ["ports.postgres", c.ports.postgres],
    ["ports.store_console", c.ports.store_console],
  ];
  if (c.store.endpoint !== null && isLocalEndpoint(c.store.endpoint)) out.push(["store.endpoint", endpointPort(c.store.endpoint)]);
  if (isLocalEndpoint(c.queue.endpoint)) out.push(["queue.endpoint", endpointPort(c.queue.endpoint)]);
  return out;
}

/** The local port a port or endpoint setting uses, or null (AWS S3, a remote endpoint, another kind). */
export function settingPort(c: DevstationConfig, path: SettingPath): number | null {
  return fixedPorts(c).find(([p]) => p === path)?.[1] ?? null;
}

/** Port clashes involving the changed paths: two settings on one port, or a port in the worktree range. */
function portConflicts(c: DevstationConfig, changed: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  const ports = fixedPorts(c);
  const { start, end } = c.worktree_ports;
  for (const [path, port] of ports) {
    if (!changed.has(path)) continue;
    const other = ports.find(([p, n]) => p !== path && n === port);
    if (other !== undefined) out[path] = `port ${port} is also used by ${other[0]}`;
    else if (port >= start && port <= end) out[path] = `port ${port} is inside the worktree port range ${start}–${end}`;
  }
  return out;
}

export type ApplyResult = { ok: true; config: DevstationConfig; changes: SettingChange[] } | { ok: false; errors: Record<string, string> };

/** The changes between two configs, over the editable settings. */
export function settingChanges(from: DevstationConfig, to: DevstationConfig): SettingChange[] {
  return SETTING_PATHS.filter((p) => !same(getPath(from, p), getPath(to, p))).map((p) => ({
    path: p,
    from: getPath(from, p) as SettingValue,
    to: getPath(to, p) as SettingValue,
    apply: SETTING_FIELDS[p].apply,
  }));
}

/**
 * Applies `set` to `base` and validates the result with the config schema and the port rules.
 * Never throws; an invalid value yields an error on its path and no config.
 */
export function applySettings(base: DevstationConfig, set: Partial<Record<SettingPath, unknown>>): ApplyResult {
  const input = overridesOf(base);
  for (const [p, v] of Object.entries(set)) setPath(input, p, v);
  const parsed = ConfigSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: fieldErrors(parsed.error) };
  const clashes = portConflicts(parsed.data, new Set(Object.keys(set)));
  if (Object.keys(clashes).length > 0) return { ok: false, errors: clashes };
  return { ok: true, config: parsed.data, changes: settingChanges(base, parsed.data) };
}

const BUCKET_RETENTION: readonly SettingPath[] = ["retention.agent_days", "retention.index_days", "retention.app_days"];

/** Bucket retention settings that are shorter in `next` (these delete telemetry). */
export function retentionDecreases(current: DevstationConfig, next: DevstationConfig): SettingPath[] {
  return BUCKET_RETENTION.filter((p) => Number(getPath(next, p)) < Number(getPath(current, p)));
}

/** Restart settings saved but not yet used by the running process. */
export function restartPending(running: DevstationConfig, saved: DevstationConfig): SettingChange[] {
  return settingChanges(running, saved).filter((c) => c.apply === "restart");
}

const SECRET_KEY = /secret|password|access_key/i;
export const REDACTED = "••••";

/** Any JSON-like value with every credential (by key name) replaced by `REDACTED`. */
export function redactSecrets(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((x) => redactSecrets(x));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, redactSecrets(x, k)]));
  return SECRET_KEY.test(key) && typeof value === "string" ? REDACTED : value;
}

/** The config with every credential replaced by `REDACTED`, for the API and the UI. */
export function redactConfig(config: DevstationConfig): DevstationConfig {
  return redactSecrets(config) as DevstationConfig;
}
