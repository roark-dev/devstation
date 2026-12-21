/**
 * Module boundaries between the daemon and the tracks. Each track exports a factory
 * `create<Name>Module(deps)` returning its interface; the daemon skeleton ships a stub
 * of each that throws `NotImplementedError`. Phase 2 swaps stubs for the real modules.
 */
import type { DevstationConfig } from "./config.ts";
import type {
  DoctorReport,
  IndexRebuildResponseSchema,
  Notification,
  ServerEvent,
  ServiceCheck,
  StackStatus,
  StoragePanel,
  Warning,
  WorktreeDetail,
} from "./api.ts";
import type {
  AgentInsightsInput,
  AgentInsightsOutput,
  TelemetryGetInput,
  TelemetryGetOutput,
  TelemetryListInput,
  TelemetryListOutput,
  TelemetrySearchInput,
  TelemetrySearchOutput,
  TokenSpendInput,
  TokenSpendOutput,
} from "./mcp.ts";
import type { Orphans, ReapDecision, ReapRun, ReaperLogEntry } from "./reaper.ts";
import type { RepoEntry, WorktreeEntry } from "./registry.ts";
import type { StoreClient } from "./store.ts";
import type { AgentTool } from "./keys.ts";
import type { z } from "zod";

export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`not implemented: ${what}`);
    this.name = "NotImplementedError";
  }
}

/** Raised for guardrail refusals; the API maps it to 409 (with `details` when given). */
export class ConflictError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.name = "ConflictError";
    this.details = details;
  }
}

/** Raised for input the schema accepts but the daemon refuses (e.g. a taken port); the API maps it to 400. */
export class BadRequestError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.name = "BadRequestError";
    this.details = details;
  }
}

/** Raised for unknown ids; the API maps it to 404. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface Clock {
  now(): Date;
}

/** What the daemon hands every module. */
export interface ModuleDeps {
  config: DevstationConfig;
  /** Absolute path of the state directory (`DEVSTATION_HOME` or `~/.devstation`). */
  stateDir: string;
  store: StoreClient;
  clock: Clock;
  log: Logger;
  notify(n: Omit<Notification, "id" | "at">): void;
  emit(e: ServerEvent): void;
}

// ---------------------------------------------------------------- Ingest track

export interface CollectorStats {
  export_failures: number;
  queue_depth: number;
  last_record: { source: string; at: string | null }[];
}

export interface IngestModule {
  /** Brings up the Compose stack, waits for health, ensures bucket and lifecycle rules. */
  up(): Promise<StackStatus>;
  down(): Promise<StackStatus>;
  status(): Promise<StackStatus>;
  health(): Promise<ServiceCheck[]>;
  doctor(): Promise<DoctorReport>;
  /** Collector YAML rendered from config. Pure. */
  renderCollectorConfig(): string;
  /** Compose YAML rendered from config. Pure. */
  renderCompose(): string;
  collectorStats(): Promise<CollectorStats | null>;
  /** Fallback sweeper when bucket lifecycle rules do not work on the store; no-op otherwise. */
  sweepRetention(): Promise<{ deleted: number }>;
  /**
   * Re-applies the bucket lifecycle rules rendered from the running config (a retention setting
   * changed live). Never throws: a store that refuses them is reported.
   */
  applyRetention(): Promise<{ applied: boolean; read_back: boolean; error: string | null }>;
}

// ---------------------------------------------------------------- Worktrees track

export interface WorktreeLiveStatus {
  entry: WorktreeEntry;
  services: { name: string; port: number; listening: boolean; foreign_listener: boolean }[];
  database: { exists: boolean; bytes: number | null };
  env_file: { path: string; present: boolean; matches_registry: boolean };
  decision: ReapDecision | null;
  warnings: Warning[];
}

export interface WorktreesModule {
  listRepos(): Promise<RepoEntry[]>;
  addRepo(path: string): Promise<RepoEntry>;
  list(): Promise<WorktreeEntry[]>;
  get(id: string): Promise<WorktreeEntry>;
  create(repo: string, branch: string, path?: string): Promise<WorktreeEntry>;
  adopt(path: string): Promise<WorktreeEntry>;
  remove(id: string, opts: { dryRun: boolean }): Promise<{ decision: ReapDecision; removed: boolean; entry: WorktreeEntry }>;
  keep(id: string, hours: number | null): Promise<WorktreeEntry>;
  resetDb(id: string, opts: { fromScratch: boolean }): Promise<WorktreeEntry>;
  reap(opts: { dryRun: boolean }): Promise<ReapRun>;
  reaperLog(limit: number): Promise<ReaperLogEntry[]>;
  /** Runs `git worktree list --porcelain` per repo, adopts unknown worktrees, marks missing ones. */
  reconcile(): Promise<{ adopted: string[]; missing: string[] }>;
  /** Rebuilds a repo's template when its input hash changed. */
  templateCheck(): Promise<{ rebuilt: string[] }>;
  orphans(): Promise<Orphans>;
  liveStatus(): Promise<WorktreeLiveStatus[]>;
  /** Called by the read path's activity data so idle detection sees telemetry. */
  touch(id: string, at: Date): Promise<void>;
}

// ---------------------------------------------------------------- Read path track

export interface WorktreeActivity {
  worktree: string;
  last_log_at: string | null;
  requests_last_hour: number;
  errors_last_hour: number;
  last_telemetry_by_service: Record<string, string | null>;
  agent: { active: boolean; tool: AgentTool | null; session_id: string | null; last_seen_at: string | null };
  app_log_bytes: number;
}

export interface ReadPathModule {
  list(input: TelemetryListInput): Promise<TelemetryListOutput>;
  get(input: TelemetryGetInput): Promise<TelemetryGetOutput>;
  search(input: TelemetrySearchInput): Promise<TelemetrySearchOutput>;
  spend(input: TokenSpendInput): Promise<TokenSpendOutput>;
  insights(input: AgentInsightsInput): Promise<AgentInsightsOutput>;
  /** One indexer pass from the checkpoint. */
  indexOnce(): Promise<{ objects_read: number }>;
  rebuildIndex(): Promise<z.infer<typeof IndexRebuildResponseSchema>>;
  /** Storage accounting job; `full` does a complete listing. Writes the day's snapshot. */
  accountStorage(opts: { full: boolean }): Promise<StoragePanel>;
  storage(): Promise<StoragePanel>;
  activity(worktrees: readonly string[]): Promise<WorktreeActivity[]>;
  indexerLag(): Promise<{ checkpoint_at: string | null; lag_seconds: number | null }>;
  /** Node http handler for streamable-HTTP MCP at /mcp. */
  mcpHandler(): (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void;
}

// ---------------------------------------------------------------- Daemon-side composition

export interface Modules {
  ingest: IngestModule;
  worktrees: WorktreesModule;
  readPath: ReadPathModule;
}

export type WorktreeDetailBuilder = (id: string) => Promise<WorktreeDetail>;
