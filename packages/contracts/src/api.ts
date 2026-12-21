/**
 * Daemon HTTP API on 127.0.0.1:4700 (DESIGN.md "Daemon, CLI and desktop app").
 *
 * - REST under `/api`, JSON in and out. Request bodies are validated with `request`;
 *   responses conform to `response`.
 * - Errors: non-2xx with `ApiErrorSchema`. 400 bad input, 404 unknown id, 409 conflict
 *   (e.g. reap guardrail), 501 not implemented (skeleton stubs), 503 dependency down.
 * - Mutating calls send `x-devstation-actor: cli|ui|desktop|mcp` for the audit log.
 * - A mutating call with an `Origin` header from another origin than the daemon's own is refused
 *   (403). `guarded` routes (settings writes, restart) also need a same-origin `Origin` and `Host`
 *   and the per-daemon token in `x-devstation-token`; the daemon puts the token in the web UI's page
 *   (`<meta name="devstation-token">`), so other local web pages cannot change settings.
 * - `/api/events` is a server-sent event stream of `ServerEventSchema` objects (`data:` JSON lines).
 * - The web UI is served at `/`; MCP (streamable HTTP) at `/mcp`.
 */
import { z } from "zod";
import { ConfigSchema } from "./config.ts";
import {
  AgentPurgeInputSchema,
  AgentPurgePreviewSchema,
  AgentPurgeResultSchema,
  ConfigPatchRequestSchema,
  ConfigPatchResponseSchema,
  ConfigPreviewSchema,
  ConfigViewSchema,
  DaemonRestartResponseSchema,
} from "./settings.ts";
import {
  AgentInsightsInputSchema,
  AgentInsightsOutputSchema,
  TelemetryGetInputSchema,
  TelemetryGetOutputSchema,
  TelemetryListInputSchema,
  TelemetryListOutputSchema,
  TelemetrySearchInputSchema,
  TelemetrySearchOutputSchema,
  TokenSpendInputSchema,
  TokenSpendOutputSchema,
} from "./mcp.ts";
import { OrphansSchema, ReapDecisionSchema, ReapRunSchema, ReaperLogEntrySchema, AuditEntrySchema } from "./reaper.ts";
import { RepoEntrySchema, WorktreeEntrySchema, PrStateSchema } from "./registry.ts";
import { AgentToolSchema } from "./index-objects.ts";

const isoTime = z.iso.datetime({ offset: true });

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.enum(["bad_request", "forbidden", "not_found", "conflict", "not_implemented", "unavailable", "internal"]),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const WarningSchema = z.object({
  code: z.string(),
  level: z.enum(["info", "warning", "error"]),
  message: z.string(),
  /** Stable UI path to open, e.g. `/worktrees/<id>`. */
  link: z.string().nullable(),
});
export type Warning = z.infer<typeof WarningSchema>;

// ---------------------------------------------------------------- health, stack, doctor

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  started_at: isoTime,
  pid: z.number().int(),
});

export const ServiceCheckSchema = z.object({
  name: z.enum(["collector", "store", "postgres", "queue", "daemon"]),
  ok: z.boolean(),
  checked_at: isoTime,
  detail: z.string().nullable(),
});
export type ServiceCheck = z.infer<typeof ServiceCheckSchema>;

export const StackStatusSchema = z.object({
  running: z.boolean(),
  services: z.array(ServiceCheckSchema),
});
export type StackStatus = z.infer<typeof StackStatusSchema>;

export const DoctorCheckSchema = z.object({
  name: z.string(),
  ok: z.boolean(),
  /** Skipped checks are not failures (e.g. Codex not installed). */
  skipped: z.boolean().default(false),
  detail: z.string(),
  fix: z.string().nullable(),
});
export const DoctorReportSchema = z.object({
  ok: z.boolean(),
  checks: z.array(DoctorCheckSchema),
});
export type DoctorReport = z.infer<typeof DoctorReportSchema>;

// ---------------------------------------------------------------- overview

const SizeRow = z.object({ bytes: z.number().int().nonnegative(), objects: z.number().int().nonnegative() });

export const StoragePanelSchema = z.object({
  taken_at: isoTime.nullable(),
  total_bytes: z.number().int().nonnegative(),
  agent: SizeRow.extend({
    by_tool: z.array(
      SizeRow.extend({
        tool: z.string(),
        /** logs / traces / metrics (empty for snapshots taken before this field existed). */
        by_signal: z.array(SizeRow.extend({ signal: z.string() })),
        /** Day of the oldest hour partition (key date, i.e. when the collector wrote it); null if unknown. */
        oldest_day: z.iso.date().nullable(),
        growth_bytes_per_day: z.number().nullable(),
      }),
    ),
    oldest_day: z.iso.date().nullable(),
    /**
     * Net change of agent bytes per day between the first and the latest daily snapshot in the trend
     * (retention and purges count); null with fewer than two snapshot days.
     */
    growth_bytes_per_day: z.number().nullable(),
  }),
  /** by_worktree is sorted largest first; `_unassigned` is its own row. */
  app: SizeRow.extend({
    by_worktree: z.array(SizeRow.extend({ worktree: z.string(), database_bytes: z.number().int().nonnegative().nullable() })),
  }),
  index: SizeRow,
  trend: z.array(
    z.object({ date: z.iso.date(), agent_bytes: z.number().int(), app_bytes: z.number().int(), index_bytes: z.number().int() }),
  ),
  warnings: z.array(WarningSchema),
});
export type StoragePanel = z.infer<typeof StoragePanelSchema>;

export const WorktreeRowSchema = z.object({
  id: z.string(),
  repo: z.string(),
  branch: z.string(),
  path: z.string(),
  is_primary: z.boolean(),
  pr: z.object({ number: z.number().int(), state: PrStateSchema }).nullable(),
  /** Display status: registry status, with `active` split into active and idle. */
  status: z.enum(["active", "idle", "flagged", "reaping", "reaped"]),
  reap_in_seconds: z.number().nullable(),
  services: z.array(
    z.object({
      name: z.string(),
      port: z.number().int(),
      listening: z.boolean(),
      /** Listening process is outside the worktree. */
      foreign_listener: z.boolean(),
      last_telemetry_at: isoTime.nullable(),
    }),
  ),
  last_log_at: isoTime.nullable(),
  requests_last_hour: z.number().int().nonnegative(),
  errors_last_hour: z.number().int().nonnegative(),
  agent: z.object({ active: z.boolean(), tool: AgentToolSchema.nullable(), session_id: z.string().nullable() }),
  storage: z.object({ app_log_bytes: z.number().int().nonnegative(), database_bytes: z.number().int().nonnegative().nullable() }),
  last_activity_at: isoTime,
  warnings: z.array(WarningSchema),
});
export type WorktreeRow = z.infer<typeof WorktreeRowSchema>;

export const PipelinePanelSchema = z.object({
  checks: z.array(ServiceCheckSchema),
  last_record: z.array(z.object({ source: z.string(), at: isoTime.nullable() })),
  collector: z.object({ export_failures: z.number().int().nonnegative(), queue_depth: z.number().int().nonnegative() }).nullable(),
  unassigned_bytes: z.number().int().nonnegative(),
  indexer: z.object({ checkpoint_at: isoTime.nullable(), lag_seconds: z.number().nullable() }),
  reaper: z.object({
    mode: z.enum(["enabled", "report_only"]),
    last_run_at: isoTime.nullable(),
    last_ok: z.boolean().nullable(),
  }),
  orphans: OrphansSchema,
  disk_free_bytes: z.number().int().nonnegative().nullable(),
  warnings: z.array(WarningSchema),
});
export type PipelinePanel = z.infer<typeof PipelinePanelSchema>;

export const OverviewSchema = z.object({
  generated_at: isoTime,
  storage: StoragePanelSchema,
  /** Flagged first, then most recently active. */
  worktrees: z.array(WorktreeRowSchema),
  pipeline: PipelinePanelSchema,
});
export type Overview = z.infer<typeof OverviewSchema>;

// ---------------------------------------------------------------- repos and worktrees

export const RepoAddRequestSchema = z.object({ path: z.string().startsWith("/") }).strict();
export const WorktreeCreateRequestSchema = z
  .object({ repo: z.string(), branch: z.string().min(1), path: z.string().startsWith("/").optional() })
  .strict();
export const WorktreeAdoptRequestSchema = z.object({ path: z.string().startsWith("/") }).strict();
export const WorktreeRemoveRequestSchema = z.object({ dry_run: z.boolean().default(false) }).strict();
export const WorktreeKeepRequestSchema = z.object({ hours: z.number().positive().max(24 * 30).nullable() }).strict();
export const DbResetRequestSchema = z.object({ from_scratch: z.boolean().default(false) }).strict();
export const ReapRequestSchema = z.object({ dry_run: z.boolean().default(false) }).strict();

export const WorktreeDetailSchema = z.object({
  entry: WorktreeEntrySchema,
  row: WorktreeRowSchema,
  decision: ReapDecisionSchema.nullable(),
  env_file: z.object({ path: z.string(), present: z.boolean(), matches_registry: z.boolean() }),
  database: z.object({ name: z.string(), exists: z.boolean(), bytes: z.number().int().nullable() }),
});
export type WorktreeDetail = z.infer<typeof WorktreeDetailSchema>;

export const WorktreeRemoveResponseSchema = z.object({
  decision: ReapDecisionSchema,
  removed: z.boolean(),
  entry: WorktreeEntrySchema,
});

// ---------------------------------------------------------------- system

export const SystemInfoSchema = z.object({
  version: z.string(),
  config: ConfigSchema,
  state_dir: z.string(),
  images: z.record(z.string(), z.string()),
  reaper_log: z.array(ReaperLogEntrySchema),
  audit: z.array(AuditEntrySchema),
});

export const IndexRebuildResponseSchema = z.object({
  objects_read: z.number().int().nonnegative(),
  sessions_written: z.number().int().nonnegative(),
  rollups_written: z.number().int().nonnegative(),
  duration_ms: z.number().nonnegative(),
});

// ---------------------------------------------------------------- events

export const NotificationSchema = z.object({
  id: z.string(),
  at: isoTime,
  level: z.enum(["info", "warning", "error"]),
  title: z.string(),
  body: z.string(),
  /** UI path, opened by the desktop app as `devstation://<link>`. */
  link: z.string().nullable(),
});
export type Notification = z.infer<typeof NotificationSchema>;

export const ServerEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), at: isoTime, version: z.string() }),
  z.object({ type: z.literal("notification"), notification: NotificationSchema }),
  z.object({ type: z.literal("overview.updated"), at: isoTime }),
  z.object({ type: z.literal("worktree.updated"), at: isoTime, id: z.string() }),
  z.object({ type: z.literal("health"), at: isoTime, checks: z.array(ServiceCheckSchema) }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

// ---------------------------------------------------------------- route table

const Empty = z.object({}).strict();

export interface RouteDef {
  method: "GET" | "POST" | "PATCH";
  /** `:name` segments are path parameters. */
  path: string;
  request: z.ZodType | null;
  response: z.ZodType;
  /** Which module implements it; the daemon dispatches on this. */
  module: "daemon" | "ingest" | "worktrees" | "read_path";
  mutates: boolean;
  /** Web-UI-only write: same-origin `Origin` and `Host` plus the per-daemon token (`TOKEN_HEADER`). */
  guarded?: boolean;
}

/** Header carrying the per-daemon token on `guarded` routes. */
export const TOKEN_HEADER = "x-devstation-token";
/** `<meta name=…>` in the served web UI page holding that token. */
export const TOKEN_META = "devstation-token";

export const ROUTES = {
  health: { method: "GET", path: "/api/health", request: null, response: HealthResponseSchema, module: "daemon", mutates: false },
  overview: { method: "GET", path: "/api/overview", request: null, response: OverviewSchema, module: "daemon", mutates: false },
  doctor: { method: "GET", path: "/api/doctor", request: null, response: DoctorReportSchema, module: "ingest", mutates: false },
  stackStatus: { method: "GET", path: "/api/stack", request: null, response: StackStatusSchema, module: "ingest", mutates: false },
  stackUp: { method: "POST", path: "/api/stack/up", request: Empty, response: StackStatusSchema, module: "ingest", mutates: true },
  stackDown: { method: "POST", path: "/api/stack/down", request: Empty, response: StackStatusSchema, module: "ingest", mutates: true },

  reposList: { method: "GET", path: "/api/repos", request: null, response: z.array(RepoEntrySchema), module: "worktrees", mutates: false },
  repoAdd: { method: "POST", path: "/api/repos", request: RepoAddRequestSchema, response: RepoEntrySchema, module: "worktrees", mutates: true },
  worktreesList: { method: "GET", path: "/api/worktrees", request: null, response: z.array(WorktreeEntrySchema), module: "worktrees", mutates: false },
  worktreeGet: { method: "GET", path: "/api/worktrees/:id", request: null, response: WorktreeDetailSchema, module: "daemon", mutates: false },
  worktreeCreate: { method: "POST", path: "/api/worktrees", request: WorktreeCreateRequestSchema, response: WorktreeEntrySchema, module: "worktrees", mutates: true },
  worktreeAdopt: { method: "POST", path: "/api/worktrees/adopt", request: WorktreeAdoptRequestSchema, response: WorktreeEntrySchema, module: "worktrees", mutates: true },
  worktreeRemove: { method: "POST", path: "/api/worktrees/:id/rm", request: WorktreeRemoveRequestSchema, response: WorktreeRemoveResponseSchema, module: "worktrees", mutates: true },
  worktreeKeep: { method: "POST", path: "/api/worktrees/:id/keep", request: WorktreeKeepRequestSchema, response: WorktreeEntrySchema, module: "worktrees", mutates: true },
  dbReset: { method: "POST", path: "/api/worktrees/:id/db/reset", request: DbResetRequestSchema, response: WorktreeEntrySchema, module: "worktrees", mutates: true },
  reap: { method: "POST", path: "/api/reap", request: ReapRequestSchema, response: ReapRunSchema, module: "worktrees", mutates: true },
  reaperLog: { method: "GET", path: "/api/reaper/log", request: null, response: z.array(ReaperLogEntrySchema), module: "worktrees", mutates: false },

  telemetryList: { method: "POST", path: "/api/telemetry/list", request: TelemetryListInputSchema, response: TelemetryListOutputSchema, module: "read_path", mutates: false },
  telemetryGet: { method: "POST", path: "/api/telemetry/get", request: TelemetryGetInputSchema, response: TelemetryGetOutputSchema, module: "read_path", mutates: false },
  telemetrySearch: { method: "POST", path: "/api/telemetry/search", request: TelemetrySearchInputSchema, response: TelemetrySearchOutputSchema, module: "read_path", mutates: false },
  tokenSpend: { method: "POST", path: "/api/telemetry/spend", request: TokenSpendInputSchema, response: TokenSpendOutputSchema, module: "read_path", mutates: false },
  agentInsights: { method: "POST", path: "/api/telemetry/insights", request: AgentInsightsInputSchema, response: AgentInsightsOutputSchema, module: "read_path", mutates: false },
  indexRebuild: { method: "POST", path: "/api/index/rebuild", request: Empty, response: IndexRebuildResponseSchema, module: "read_path", mutates: true },
  storage: { method: "GET", path: "/api/storage", request: null, response: StoragePanelSchema, module: "read_path", mutates: false },

  system: { method: "GET", path: "/api/system", request: null, response: SystemInfoSchema, module: "daemon", mutates: false },
  configGet: { method: "GET", path: "/api/config", request: null, response: ConfigViewSchema, module: "daemon", mutates: false },
  configPreview: { method: "POST", path: "/api/config/preview", request: ConfigPatchRequestSchema, response: ConfigPreviewSchema, module: "daemon", mutates: false, guarded: true },
  configPatch: { method: "PATCH", path: "/api/config", request: ConfigPatchRequestSchema, response: ConfigPatchResponseSchema, module: "daemon", mutates: true, guarded: true },
  /** Web UI only (guarded). The CLI's `devstation telemetry purge` runs the same purge locally. */
  agentPurgePreview: { method: "POST", path: "/api/telemetry/purge/preview", request: AgentPurgeInputSchema, response: AgentPurgePreviewSchema, module: "daemon", mutates: false, guarded: true },
  agentPurge: { method: "POST", path: "/api/telemetry/purge", request: AgentPurgeInputSchema, response: AgentPurgeResultSchema, module: "daemon", mutates: true, guarded: true },
  daemonRestart: { method: "POST", path: "/api/daemon/restart", request: Empty, response: DaemonRestartResponseSchema, module: "daemon", mutates: true, guarded: true },
} as const satisfies Record<string, RouteDef>;

export type RouteName = keyof typeof ROUTES;

export const EVENTS_PATH = "/api/events";

/** Matches a concrete path against a route pattern; returns params or null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/");
  const a = path.split("/");
  if (p.length !== a.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    const seg = p[i] ?? "";
    const val = a[i] ?? "";
    if (seg.startsWith(":")) {
      if (val === "") return null;
      params[seg.slice(1)] = decodeURIComponent(val);
    } else if (seg !== val) return null;
  }
  return params;
}

/** Stable UI paths (DESIGN.md "Web UI"). */
export const UI_PATHS = {
  overview: "/",
  worktree: (id: string) => `/worktrees/${encodeURIComponent(id)}`,
  sessions: "/sessions",
  session: (id: string) => `/sessions/${encodeURIComponent(id)}`,
  appLogs: "/app",
  trace: (traceId: string) => `/app/traces/${encodeURIComponent(traceId)}`,
  spend: "/spend",
  settings: "/settings",
  review: "/review",
} as const;

/** Old UI paths and where they live now; the daemon redirects them and the UI parses them. */
export const LEGACY_UI_PATHS: Readonly<Record<string, string>> = { "/system": UI_PATHS.settings };
