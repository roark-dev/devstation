/**
 * Mock daemon state and route handlers, built from the contract fixtures and examples:
 * the bucket is a MemoryStore filled with `fixtureObjects()` plus index objects, the
 * registry and overview facts come from `examples/*.json`, and every example time is
 * shifted so the data looks current. Responses are validated against the contract by the
 * caller (`invoke`), so the mock cannot drift from the schemas the UI parses.
 */
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "@devstation/store";
import {
  CHECKPOINT_KEY,
  BadRequestError,
  AgentPurgeInputSchema,
  ConfigPatchRequestSchema,
  ConflictError,
  IMAGES,
  applySettings,
  overridesOf,
  redactConfig,
  restartPending,
  retentionDecreases,
  type ConfigView,
  type DevstationConfig,
  type RetentionPreview,
  NotFoundError,
  OverviewSchema,
  RegistrySchema,
  ROUTES,
  SessionSummarySchema,
  SessionViewSchema,
  SpendRollupSchema,
  repoMatches,
  UI_PATHS,
  defaultConfig,
  matchPath,
  sessionSummaryKey,
  spendRollupKey,
  type AgentPurgePreview,
  type AuditEntry,
  type Insights,
  type Notification,
  type Overview,
  type ReapDecision,
  type ReaperLogEntry,
  type Registry,
  type RequestListItem,
  type RouteName,
  type ServerEvent,
  type ServiceCheck,
  type SessionListItem,
  type SessionSummary,
  type SessionView,
  type SpendRollup,
  type StoragePanel,
  type TimelineEntry,
  type TokenTotals,
  type ToolRow,
  type WorktreeEntry,
  type WorktreeRow,
} from "@devstation/contracts";
import { FIXTURES_DIR, fixtureObjects, FIXTURE_WORKTREE } from "@devstation/contracts/fixtures";
import { storagePanelFromObjects } from "./storage.ts";

/** The instant the contract examples were written at (`examples/overview.json` generated_at). */
export const EXAMPLE_NOW = "2026-12-18T04:20:00.000Z";
export const EXAMPLES_DIR = path.join(FIXTURES_DIR, "..", "examples");
export const MOCK_VERSION = "0.1.0-mock";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/**
 * Shifts every ISO time by `shiftMs`, and every ISO date by the number of calendar days (UTC)
 * that `shiftMs` moves EXAMPLE_NOW, so the examples' dates stay on the same day as their times.
 */
export function rebaseTimes<T>(value: T, shiftMs: number): T {
  const anchor = new Date(EXAMPLE_NOW).getTime();
  const dayShift = Math.floor((anchor + shiftMs) / DAY_MS) - Math.floor(anchor / DAY_MS);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (ISO_TIME.test(v)) return new Date(new Date(v).getTime() + shiftMs).toISOString();
      if (ISO_DATE.test(v)) return new Date(new Date(`${v}T00:00:00Z`).getTime() + dayShift * DAY_MS).toISOString().slice(0, 10);
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

function readExample(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, name), "utf8")) as unknown;
}

const FEAT_X = "fixture-feat-x-1a2b";
const FEAT_Y = "fixture-feat-y-77aa";
const CODEX_REPO = "scaffold";

/** Live facts the daemon would gather per worktree (port probes, canonical lines, gh). */
interface Facts {
  idle: boolean;
  reapInSeconds: number | null;
  listening: boolean;
  lastTelemetryAt: Record<string, string | null>;
  lastLogAt: string | null;
  requests: number;
  errors: number;
  agent: WorktreeRow["agent"];
  databaseBytes: number | null;
  warnings: WorktreeRow["warnings"];
}

export interface MockResponse {
  status: number;
  body: unknown;
}

type Handler = (params: Record<string, string>, body: unknown) => Promise<unknown>;

function errorResponse(status: number, code: string, message: string, details?: unknown): MockResponse {
  return { status, body: { error: details === undefined ? { code, message } : { code, message, details } } };
}

function sumTotals(rows: readonly TokenTotals[]): TokenTotals {
  const t: TokenTotals = { requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, tool_tokens: 0, cost_usd: 0 };
  for (const r of rows) {
    t.requests += r.requests;
    t.input_tokens += r.input_tokens;
    t.output_tokens += r.output_tokens;
    t.cache_read_tokens += r.cache_read_tokens;
    t.cache_write_tokens += r.cache_write_tokens;
    t.reasoning_tokens += r.reasoning_tokens;
    t.tool_tokens += r.tool_tokens;
    t.cost_usd += r.cost_usd;
  }
  return t;
}

function totalsOf(r: TokenTotals): TokenTotals {
  const { requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, tool_tokens, cost_usd } = r;
  return { requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, tool_tokens, cost_usd };
}

type Split = Insights["cost_split"]["main"];

function splitOf(t: TokenTotals): Split {
  const { requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd } = t;
  return { requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd };
}

function addSplits(a: Split, b: Split): Split {
  return splitOf(sumTotals([{ ...a, reasoning_tokens: 0, tool_tokens: 0 }, { ...b, reasoning_tokens: 0, tool_tokens: 0 }]));
}

function hitRate(t: TokenTotals): number | null {
  const all = t.input_tokens + t.cache_read_tokens + t.cache_write_tokens;
  return all === 0 ? null : t.cache_read_tokens / all;
}

const ZERO_SPLIT: Split = splitOf(sumTotals([]));
const NO_LATENCY = { count: 0, p50: null, p90: null, p99: null, mean: null, max: null };

/** agent_insights' `overall.insights` for a filter that picks no session. */
const NO_INSIGHTS: Insights = {
  cost_split: { main: ZERO_SPLIT, subagent: ZERO_SPLIT, side: ZERO_SPLIT },
  top_sources: [],
  subagents: { completed: 0, by_type: [], tokens_by_type: [] },
  cache: { hit_rate: null, read_tokens: 0, write_tokens: 0, write_5m_tokens: 0, write_1h_tokens: 0, outcomes: {}, miss_causes: {} },
  latency: { ttft_ms: NO_LATENCY, api_ms: NO_LATENCY, turn_ttft_ms: NO_LATENCY, time_ms: { api: 0, tool: 0, blocked_on_user: 0, interaction: 0, receive_wait: 0 }, slowest_tools: [] },
  quality: {
    error_count: 0,
    errors: { api_error: 0, api_retries_exhausted: 0, internal_error: 0, tool_failure: 0, tool_rejected: 0 },
    tool_calls: 0,
    tool_failure_rate: null,
    retries_exhausted_attempts: 0,
    retries_exhausted_ms: 0,
    max_tokens_stops: 0,
    compactions: { count: 0, auto: 0, manual: 0, pre_tokens: 0, post_tokens: 0, duration_ms: 0 },
    tools: [],
  },
  tools: [],
  skills: [],
};

/** Tool or skill rows merged by name: calls, failures, rejections and time add. */
function mergeRows(rows: readonly ToolRow[]): ToolRow[] {
  const by = new Map<string, ToolRow>();
  for (const r of rows) {
    const p = by.get(r.name);
    by.set(r.name, p === undefined ? r : { ...p, calls: p.calls + r.calls, failures: p.failures + r.failures, rejections: p.rejections + r.rejections, total_ms: p.total_ms + r.total_ms, failure_rate: (p.failures + r.failures) / Math.max(1, p.calls + r.calls) });
  }
  return [...by.values()].toSorted((x, y) => y.total_ms - x.total_ms);
}

/**
 * The mock's stand-in for agent_insights' overall figures: one session's own insights, or for
 * several the first one's with cost split and cache figures summed and the tool and skill rows
 * merged by name (calls, failures, rejections and time add), as the read path does.
 */
function combinedInsights(picked: readonly { totals: TokenTotals; view: SessionView }[]): Insights {
  const [first, ...rest] = picked;
  if (first === undefined) return NO_INSIGHTS;
  if (rest.length === 0) return first.view.insights;
  const all = picked.map((p) => p.view.insights);
  const totals = sumTotals(picked.map((p) => p.totals));
  return {
    ...first.view.insights,
    cost_split: {
      main: all.map((i) => i.cost_split.main).reduce(addSplits, ZERO_SPLIT),
      subagent: all.map((i) => i.cost_split.subagent).reduce(addSplits, ZERO_SPLIT),
      side: all.map((i) => i.cost_split.side).reduce(addSplits, ZERO_SPLIT),
    },
    cache: { ...first.view.insights.cache, hit_rate: hitRate(totals), read_tokens: totals.cache_read_tokens, write_tokens: totals.cache_write_tokens },
    tools: mergeRows(all.flatMap((i) => i.tools)),
    skills: mergeRows(all.flatMap((i) => i.skills)),
  };
}

function iso(d: Date): string {
  return d.toISOString();
}

function lastTelemetry(r: WorktreeRow): Record<string, string | null> {
  return Object.fromEntries(r.services.map((s) => [s.name, s.last_telemetry_at]));
}

/** A mock session: its index summary, the compact view telemetry_get returns, and its raw keys. */
interface MockSession extends SessionSummary {
  raw_keys: string[];
  view: SessionView;
}

/** A session view of `s` with the insights of `like` (the mock has one worked example). */
function viewOf(s: SessionSummary, like: SessionView, rawKeys: readonly string[]): SessionView {
  return {
    ...like,
    tool: s.tool,
    session_id: s.session_id,
    service_name: s.service_name,
    worktree: s.worktree,
    repo: s.repo,
    branch: s.branch,
    location_source: s.location_source,
    started_at: s.started_at,
    last_seen_at: s.last_seen_at,
    duration_ms: new Date(s.last_seen_at).getTime() - new Date(s.started_at).getTime(),
    prompt_count: s.prompt_count,
    command_count: s.command_count,
    turn_count: s.turn_count,
    tool_call_count: s.tool_call_count,
    error_count: s.error_count,
    totals: s.totals,
    by_model: s.by_model,
    raw_keys: rawKeys.slice(0, 20),
    raw_keys_total: rawKeys.length,
    raw_keys_truncated: rawKeys.length > 20,
  };
}

function sessionItem(s: MockSession, from: string, to: string): SessionListItem {
  return {
    session_id: s.session_id,
    tool: s.tool,
    worktree: s.worktree,
    repo: s.repo,
    branch: s.branch,
    location_source: s.location_source,
    started_at: s.started_at,
    last_seen_at: s.last_seen_at,
    duration_ms: new Date(s.last_seen_at).getTime() - new Date(s.started_at).getTime(),
    prompt_count: s.prompt_count,
    tool_call_count: s.tool_call_count,
    error_count: s.error_count,
    models: Object.keys(s.by_model),
    totals: s.totals,
    window: { from, to, prompt_count: s.prompt_count, tool_call_count: s.tool_call_count, error_count: s.error_count, totals: s.totals },
    source_keys: s.raw_keys,
  };
}

export interface MockOptions {
  /** The instant the data should look current at. Default: now. */
  now?: Date;
}

export type Mock = Awaited<ReturnType<typeof createMock>>;

export async function createMock(opts: MockOptions = {}) {
  const now = opts.now ?? new Date();
  const shift = now.getTime() - new Date(EXAMPLE_NOW).getTime();
  const at = (exampleIso: string): string => rebaseTimes(exampleIso, shift);
  const startedAt = iso(now);

  // ---- registry: the example registry plus a flagged and an idle worktree
  const example = RegistrySchema.parse(rebaseTimes(readExample("registry.json"), shift));
  const base = example.worktrees.find((w) => w.id === FIXTURE_WORKTREE);
  if (base === undefined) throw new Error("registry example lacks the fixture worktree");
  const makeEntry = (id: string, branch: string, portBase: number, fields: Partial<WorktreeEntry>): WorktreeEntry => ({
    ...base,
    id,
    branch,
    path: `/tmp/devstation-fixture-wt/${branch.replace("/", "-")}`,
    is_primary: false,
    port_base: portBase,
    database: `wt_${id.replaceAll("-", "_")}`,
    ...fields,
  });
  const registry: Registry = {
    ...example,
    worktrees: [
      ...example.worktrees,
      makeEntry(FEAT_X, "feat/x", 41020, {
        status: "flagged",
        flags: ["dirty"],
        pr: { number: 7, state: "merged", merged_at: at("2026-12-15T09:00:00.000Z") },
        created_at: at("2026-12-14T10:00:00.000Z"),
        last_activity_at: at("2026-12-15T10:00:00.000Z"),
      }),
      makeEntry(FEAT_Y, "feat/y", 41030, {
        pr: { number: 9, state: "open" },
        created_at: at("2026-12-16T10:00:00.000Z"),
        last_activity_at: at("2026-12-17T08:00:00.000Z"),
      }),
    ],
  };

  // ---- the bucket
  const store = new MemoryStore("devstation-telemetry", () => now);
  const hourAgo = new Date(now.getTime() - 3 * 3_600_000);
  const objects = [
    ...fixtureObjects({ at: now }),
    ...fixtureObjects({ at: hourAgo, sources: ["app"], appWorktree: FEAT_X }),
    ...fixtureObjects({ at: now, sources: ["app"], appWorktree: null }),
  ];
  for (const o of objects) await store.put(o.key, o.body);
  // Codex telemetry from 45 days ago: in the storage figures and for the purge to delete.
  for (const o of fixtureObjects({ at: new Date(now.getTime() - 45 * DAY_MS), sources: ["codex"] })) await store.put(o.key, o.body);

  const claudeSummary = SessionSummarySchema.parse(rebaseTimes(readExample("session-summary.json"), shift));
  const exampleView = SessionViewSchema.parse(rebaseTimes(readExample("session-view.json"), shift));
  // The Codex session ran in a second repo, so the Coding Sessions repo filter has two to pick from.
  const exampleRollup = SpendRollupSchema.parse(rebaseTimes(readExample("spend-rollup.json"), shift));
  const rollup: SpendRollup = { ...exampleRollup, rows: exampleRollup.rows.map((r) => (r.tool === "codex" ? { ...r, repo: CODEX_REPO } : r)) };
  const keysUnder = async (prefix: string): Promise<string[]> => (await store.list(prefix)).map((o) => o.key);
  const claudeKeys = await keysUnder("agent/claude-code/");
  const claude: MockSession = { ...claudeSummary, raw_keys: claudeKeys, view: viewOf(claudeSummary, exampleView, claudeKeys) };
  const codexRow = rollup.rows.find((r) => r.tool === "codex");
  if (codexRow === undefined) throw new Error("spend example lacks a codex row");
  const codexKeys = await keysUnder("agent/codex/");
  const codexSummary: SessionSummary = {
    schema_version: 3,
    tool: "codex",
    session_id: codexRow.session_id,
    service_name: "codex_exec",
    worktree: codexRow.worktree,
    repo: CODEX_REPO,
    branch: "main",
    location_source: "codex-log",
    started_at: at("2026-12-18T04:15:30.000Z"),
    last_seen_at: at("2026-12-18T04:15:38.000Z"),
    prompt_count: 1,
    command_count: 0,
    turn_count: 1,
    tool_call_count: 0,
    error_count: 0,
    errors: { api_error: 0, api_retries_exhausted: 0, internal_error: 0, tool_failure: 0, tool_rejected: 0 },
    totals: totalsOf(codexRow),
    by_model: { [codexRow.model]: totalsOf(codexRow) },
    entry_count: codexKeys.length,
    raw_key_count: codexKeys.length,
    updated_at: at("2026-12-18T04:16:00.000Z"),
  };
  // Codex-shaped insights: everything on the main thread, no subagents or skills, a Codex tool.
  const codexTotals = codexSummary.totals;
  const codexView: SessionView = {
    ...viewOf(codexSummary, exampleView, codexKeys),
    insights: {
      ...NO_INSIGHTS,
      cost_split: { main: splitOf(codexTotals), subagent: ZERO_SPLIT, side: ZERO_SPLIT },
      cache: { ...NO_INSIGHTS.cache, hit_rate: hitRate(codexTotals), read_tokens: codexTotals.cache_read_tokens, write_tokens: codexTotals.cache_write_tokens },
      tools: [{ name: "exec_command", calls: 1, failures: 0, rejections: 0, failure_rate: 0, total_ms: 400, p50_ms: 400, p90_ms: 400, mean_input_bytes: null, mean_result_bytes: null }],
    },
  };
  const codex: MockSession = { ...codexSummary, raw_keys: codexKeys, view: codexView };
  const sessions: MockSession[] = [claude, codex];
  const rollups: SpendRollup[] = [rollup];

  await store.put(sessionSummaryKey(new Date(claude.started_at), claude.tool, claude.session_id), JSON.stringify(claudeSummary));
  await store.put(sessionSummaryKey(new Date(codex.started_at), codex.tool, codex.session_id), JSON.stringify(codexSummary));
  await store.put(spendRollupKey(new Date(`${rollup.date}T00:00:00Z`)), JSON.stringify(rollup));
  await store.put(CHECKPOINT_KEY, JSON.stringify(rebaseTimes(readExample("checkpoint.json"), shift)));

  // ---- app requests (fixtures/expected.json) and agent timelines
  const mainApiKeys = await keysUnder(`app/${FIXTURE_WORKTREE}/api/`);
  const request = (unit: string, trace: string, status: number, time: string, error: { type: string; message: string } | null): RequestListItem => ({
    trace_id: trace,
    span_id: trace.slice(0, 16),
    worktree: FIXTURE_WORKTREE,
    service: "api",
    at: at(time),
    unit_kind: "http",
    unit_name: unit,
    method: "GET",
    status_code: status,
    outcome: error === null ? "ok" : "error",
    duration_ms: error === null ? 3 : 5,
    error_type: error?.type ?? null,
    error_message: error?.message ?? null,
    attributes: { "db.query_count": 1 },
    source_keys: mainApiKeys.filter((k) => k.includes("/logs/")),
  });
  const requests: RequestListItem[] = [
    request("/fail", "98f17c43a2a2efe1080f4be8f7c34381", 500, "2026-12-18T04:15:59.000Z", { type: "FixtureFailure", message: "fixture failure requested" }),
    request("/hello", "661b04f7390fd80b06b58482889e2f47", 200, "2026-12-18T04:15:58.000Z", null),
  ];

  const agentTimeline = (s: MockSession): TimelineEntry[] => {
    const model = Object.keys(s.by_model)[0] ?? null;
    const key = s.raw_keys[0] ?? "";
    const t0 = new Date(s.started_at).getTime();
    const step = (ms: number, type: TimelineEntry["type"], name: string, extra: Partial<TimelineEntry> = {}): TimelineEntry => ({
      at: iso(new Date(t0 + ms)),
      type,
      name,
      duration_ms: null,
      model: null,
      tool_name: null,
      success: null,
      tokens: null,
      text: null,
      trace_id: null,
      span_id: null,
      source_key: key,
      ...extra,
    });
    const t = s.totals;
    const tokens = { input_tokens: t.input_tokens, output_tokens: t.output_tokens, cache_read_tokens: t.cache_read_tokens, cache_write_tokens: t.cache_write_tokens, reasoning_tokens: t.reasoning_tokens, tool_tokens: t.tool_tokens, cost_usd: t.cost_usd };
    return [
      step(0, "user_prompt", `${s.tool}.user_prompt`, { text: "Say hello from the fixture app" }),
      step(900, "api_request", `${s.tool}.api_request`, { model, duration_ms: 1800, success: true, tokens }),
      step(2800, "tool_decision", `${s.tool}.tool_decision`, { tool_name: "Bash", success: true }),
      step(3100, "tool_result", `${s.tool}.tool_result`, { tool_name: "Bash", success: true, duration_ms: 240, text: "hello" }),
      step(4000, "assistant_response", `${s.tool}.assistant_response`, { model, text: "Done." }),
    ];
  };

  // ---- live facts per worktree (what the daemon's probes would report)
  const overviewExample = OverviewSchema.parse(rebaseTimes(readExample("overview.json"), shift));
  const mainRow = overviewExample.worktrees.find((r) => r.id === FIXTURE_WORKTREE);
  const xRow = overviewExample.worktrees.find((r) => r.id === FEAT_X);
  if (mainRow === undefined || xRow === undefined) throw new Error("overview example lacks its worktrees");
  const facts = new Map<string, Facts>([
    [FIXTURE_WORKTREE, { idle: false, reapInSeconds: null, listening: true, lastTelemetryAt: lastTelemetry(mainRow), lastLogAt: mainRow.last_log_at, requests: mainRow.requests_last_hour, errors: mainRow.errors_last_hour, agent: mainRow.agent, databaseBytes: mainRow.storage.database_bytes, warnings: mainRow.warnings }],
    [FEAT_X, { idle: false, reapInSeconds: null, listening: false, lastTelemetryAt: {}, lastLogAt: iso(hourAgo), requests: 0, errors: 0, agent: xRow.agent, databaseBytes: xRow.storage.database_bytes, warnings: xRow.warnings }],
    [FEAT_Y, { idle: true, reapInSeconds: 20 * 3600, listening: false, lastTelemetryAt: {}, lastLogAt: null, requests: 0, errors: 0, agent: { active: false, tool: null, session_id: null }, databaseBytes: 7_600_000, warnings: [] }],
  ]);
  const noFacts: Facts = { idle: false, reapInSeconds: null, listening: false, lastTelemetryAt: {}, lastLogAt: null, requests: 0, errors: 0, agent: { active: false, tool: null, session_id: null }, databaseBytes: null, warnings: [] };

  // ---- pipeline health
  let checks: ServiceCheck[] = overviewExample.pipeline.checks.map((c) => ({ ...c }));
  const pipelineBase = overviewExample.pipeline;

  const subscribers = new Set<(e: ServerEvent) => void>();
  const emit = (e: ServerEvent): void => {
    for (const fn of subscribers) fn(e);
  };

  const reaperLog: ReaperLogEntry[] = [
    {
      at: at("2026-12-18T04:00:00.000Z"),
      mode: "report_only",
      action: "flagged",
      worktree: FEAT_X,
      repo: "fixture",
      branch: "feat/x",
      head_sha: "a1b2c3d4",
      reason: "merged",
      steps_done: [],
      deleted: { worktree_path: null, branch: null, database: null, queue_namespace: null, app_prefix: null, port_base: null },
      error: null,
    },
  ];
  const audit: AuditEntry[] = [{ at: at("2026-12-18T04:00:00.000Z"), actor: "cli", action: "worktreeCreate", target: FIXTURE_WORKTREE, ok: true, detail: {} }];

  // ---- derived views
  const repoServices = (w: WorktreeEntry): string[] => registry.repos.find((r) => r.name === w.repo)?.manifest.services ?? [];

  async function appBytes(id: string): Promise<number> {
    return (await store.list(`app/${id}/`)).reduce((n, o) => n + o.size, 0);
  }

  async function rowFor(w: WorktreeEntry): Promise<WorktreeRow> {
    const f = facts.get(w.id) ?? noFacts;
    const status: WorktreeRow["status"] = w.status === "active" && f.idle ? "idle" : w.status;
    return {
      id: w.id,
      repo: w.repo,
      branch: w.branch,
      path: w.path,
      is_primary: w.is_primary,
      pr: w.pr === null ? null : { number: w.pr.number, state: w.pr.state },
      status,
      reap_in_seconds: status === "idle" ? f.reapInSeconds : null,
      services: repoServices(w).map((name, i) => ({
        name,
        port: (w.port_base ?? 0) + i,
        listening: f.listening,
        foreign_listener: false,
        last_telemetry_at: f.lastTelemetryAt[name] ?? null,
      })),
      last_log_at: f.lastLogAt,
      requests_last_hour: f.requests,
      errors_last_hour: f.errors,
      agent: f.agent,
      storage: { app_log_bytes: await appBytes(w.id), database_bytes: f.databaseBytes },
      last_activity_at: w.last_activity_at,
      warnings: f.warnings,
    };
  }

  async function storage(): Promise<StoragePanel> {
    const listing = await store.list("");
    const databaseBytes = Object.fromEntries(registry.worktrees.map((w) => [w.id, (facts.get(w.id) ?? noFacts).databaseBytes]));
    return storagePanelFromObjects(listing, {
      takenAt: iso(now),
      databaseBytes,
      trend: rebaseTimes(readExample("overview.json") as { storage: { trend: StoragePanel["trend"] } }, shift).storage.trend,
      warnBytes: defaultConfig().warnings.bucket_gb * 1e9,
    });
  }

  async function overview(): Promise<Overview> {
    const live = registry.worktrees.filter((w) => w.status !== "reaped");
    const rows = await Promise.all(live.map(rowFor));
    rows.sort((a, b) => Number(b.status === "flagged") - Number(a.status === "flagged") || b.last_activity_at.localeCompare(a.last_activity_at));
    const st = await storage();
    const unassigned = st.app.by_worktree.find((w) => w.worktree === "_unassigned")?.bytes ?? 0;
    const warnings: Overview["pipeline"]["warnings"] = checks
      .filter((c) => !c.ok)
      .map((c) => ({ code: `check_failed_${c.name}`, level: "error", message: `${c.name} health check failed${c.detail === null ? "" : `: ${c.detail}`}`, link: UI_PATHS.overview }));
    if (unassigned > 0) {
      warnings.push({ code: "unassigned_telemetry", level: "warning", message: "App telemetry is arriving without a worktree tag", link: UI_PATHS.overview });
    }
    return {
      generated_at: iso(new Date()),
      storage: st,
      worktrees: rows,
      pipeline: { ...pipelineBase, checks, unassigned_bytes: unassigned, warnings },
    };
  }

  function entry(id: string): WorktreeEntry {
    const w = registry.worktrees.find((x) => x.id === id);
    if (w === undefined) throw new NotFoundError(`unknown worktree ${id}`);
    return w;
  }

  function decision(w: WorktreeEntry): ReapDecision {
    const f = facts.get(w.id) ?? noFacts;
    const kind: ReapDecision["decision"] = w.is_primary ? "never" : w.status === "flagged" ? "flag" : w.status === "reaping" ? "reap" : "keep";
    return {
      worktree: w.id,
      decision: kind,
      reason: kind === "flag" || kind === "reap" ? "merged" : null,
      flags: w.flags,
      facts: {
        primary: w.is_primary,
        merged: w.pr === null ? false : w.pr.state === "merged",
        clean: !w.flags.includes("dirty"),
        pushed: !w.flags.includes("unpushed"),
        idle_hours: Math.max(0, (now.getTime() - new Date(w.last_activity_at).getTime()) / 3_600_000),
        quiet: !f.agent.active,
        kept: w.keep_until !== null && new Date(w.keep_until) > now,
        head_sha: w.pr?.head_sha ?? null,
      },
      reap_in_seconds: f.idle ? f.reapInSeconds : null,
      explanation: {
        never: "The primary checkout is never reaped.",
        flag: "PR merged, but the worktree has uncommitted changes; it is flagged, not reaped.",
        reap: "PR merged and the worktree is quiet.",
        keep: "Active, or kept by the user.",
        wait_quiet: "Merged and clean; waiting for the quiet window.",
      }[kind],
    };
  }

  const changed = (id: string): void => {
    emit({ type: "worktree.updated", at: iso(new Date()), id });
    emit({ type: "overview.updated", at: iso(new Date()) });
  };

  // Settings: what config.json would hold, and what the mock "daemon" runs with.
  let savedConfig: DevstationConfig = defaultConfig();
  let runningConfig: DevstationConfig = defaultConfig();
  const configView = (): ConfigView => ({
    file: "/mock/.devstation/config.json",
    saved: redactConfig(savedConfig),
    running: redactConfig(runningConfig),
    defaults: redactConfig(defaultConfig()),
    overrides: overridesOf(savedConfig),
    restart_pending: restartPending(runningConfig, savedConfig),
    supervised: false,
  });
  /** The mock's preview: objects under each shortened prefix last written before the new cutoff. */
  const previewOf = async (next: DevstationConfig): Promise<RetentionPreview | null> => {
    const shorter = retentionDecreases(runningConfig, next);
    if (shorter.length === 0) return null;
    const rules: RetentionPreview["rules"] = [];
    const areas = new Map<string, { objects: number; bytes: number }>();
    for (const p of shorter) {
      const key = p.slice("retention.".length) as "agent_days" | "index_days" | "app_days";
      const prefix = `${key.replace("_days", "")}/`;
      const cutoff = now.getTime() - next.retention[key] * DAY_MS;
      const old = (await store.list(prefix)).filter((o) => o.lastModified.getTime() < cutoff);
      for (const o of old) {
        const area = o.key.split(/\/\d{4}\//)[0] ?? o.key;
        const a = areas.get(area) ?? { objects: 0, bytes: 0 };
        areas.set(area, { objects: a.objects + 1, bytes: a.bytes + o.size });
      }
      rules.push({ path: p, prefix, from_days: runningConfig.retention[key], to_days: next.retention[key], objects: old.length, bytes: old.reduce((n, o) => n + o.size, 0) });
    }
    return {
      listed_at: iso(new Date()),
      rules,
      areas: [...areas].map(([area, v]) => ({ area, ...v })).toSorted((a, b) => b.bytes - a.bytes),
      total: { objects: rules.reduce((n, r) => n + r.objects, 0), bytes: rules.reduce((n, r) => n + r.bytes, 0) },
    };
  };
  /** The purge plan: `agent/` objects whose key day ended at least N days before now (the sweeper's test). */
  const purgePlan = async (b: unknown): Promise<{ preview: AgentPurgePreview; keys: string[] }> => {
    const q = AgentPurgeInputSchema.parse(b);
    const cut = now.getTime() - (q.older_than_days + 1) * DAY_MS;
    const victims = (await store.list(q.tool === undefined ? "agent/" : `agent/${q.tool}/`)).filter((o) => {
      const m = /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(o.key);
      return m !== null && Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) <= cut;
    });
    const areas = new Map<string, { objects: number; bytes: number }>();
    for (const o of victims) {
      const area = o.key.split(/\/\d{4}\//)[0] ?? o.key;
      const a = areas.get(area) ?? { objects: 0, bytes: 0 };
      areas.set(area, { objects: a.objects + 1, bytes: a.bytes + o.size });
    }
    return {
      keys: victims.map((o) => o.key),
      preview: {
        listed_at: iso(now),
        older_than_days: q.older_than_days,
        tool: q.tool ?? null,
        keep_from: new Date(Math.floor(cut / DAY_MS) * DAY_MS + DAY_MS).toISOString().slice(0, 10),
        areas: [...areas].map(([area, v]) => ({ area, ...v })).toSorted((x, y) => y.bytes - x.bytes || x.area.localeCompare(y.area)),
        total: { objects: victims.length, bytes: victims.reduce((n, o) => n + o.size, 0) },
      },
    };
  };
  const validated = (b: unknown): { next: DevstationConfig; changes: ReturnType<typeof restartPending>; confirm: boolean } => {
    const req = ConfigPatchRequestSchema.parse(b);
    const r = applySettings(savedConfig, req.set);
    if (!r.ok) throw new BadRequestError("invalid settings", { fields: r.errors });
    return { next: r.config, changes: r.changes, confirm: req.confirm_retention_decrease };
  };

  const R = ROUTES;
  const handlers: Record<RouteName, Handler> = {
    health: () => Promise.resolve({ ok: true, version: MOCK_VERSION, started_at: startedAt, pid: process.pid }),
    overview: () => overview(),
    doctor: () => Promise.resolve({ ok: checks.every((c) => c.ok), checks: checks.map((c) => ({ name: c.name, ok: c.ok, skipped: false, detail: c.detail ?? "healthy", fix: c.ok ? null : "devstation up" })) }),
    stackStatus: () => Promise.resolve({ running: true, services: checks }),
    stackUp: () => Promise.resolve({ running: true, services: checks }),
    stackDown: () => Promise.resolve({ running: true, services: checks }),
    reposList: () => Promise.resolve(registry.repos),
    repoAdd: (_p, b) => {
      const { path: root } = R.repoAdd.request.parse(b);
      const repo = registry.repos.find((r) => r.root === root);
      return repo === undefined ? Promise.reject(new NotFoundError(`the mock knows no repo at ${root}`)) : Promise.resolve(repo);
    },
    worktreesList: () => Promise.resolve(registry.worktrees),
    worktreeGet: async (p) => {
      const w = entry(p.id ?? "");
      const f = facts.get(w.id) ?? noFacts;
      return {
        entry: w,
        row: await rowFor(w),
        decision: decision(w),
        env_file: { path: `${w.path}/.env.devstation`, present: true, matches_registry: true },
        database: { name: w.database, exists: f.databaseBytes !== null, bytes: f.databaseBytes },
      };
    },
    worktreeCreate: (_p, b) => {
      const r = R.worktreeCreate.request.parse(b);
      const used = registry.worktrees.map((w) => w.port_base ?? 0);
      const id = `${r.repo}-${r.branch.replaceAll("/", "-")}-0000`;
      const w = makeEntry(id, r.branch, Math.max(...used) + 10, { created_at: iso(now), last_activity_at: iso(now), pr: null });
      registry.worktrees.push(w);
      changed(id);
      return Promise.resolve(w);
    },
    worktreeAdopt: (_p, b) => {
      const { path: p } = R.worktreeAdopt.request.parse(b);
      const w = registry.worktrees.find((x) => x.path === p);
      return w === undefined ? Promise.reject(new NotFoundError(`no git worktree at ${p}`)) : Promise.resolve(w);
    },
    worktreeRemove: (p, b) => {
      const { dry_run } = R.worktreeRemove.request.parse(b);
      const w = entry(p.id ?? "");
      const d = decision(w);
      if (dry_run) return Promise.resolve({ decision: d, removed: false, entry: w });
      if (w.is_primary || w.flags.length > 0) return Promise.reject(new ConflictError(`refusing to remove ${w.id}: ${d.explanation}`));
      w.status = "reaped";
      w.reaped_at = iso(new Date());
      w.port_base = null;
      changed(w.id);
      return Promise.resolve({ decision: d, removed: true, entry: w });
    },
    worktreeKeep: (p, b) => {
      const { hours } = R.worktreeKeep.request.parse(b);
      const w = entry(p.id ?? "");
      w.keep_until = hours === null ? null : iso(new Date(Date.now() + hours * 3_600_000));
      changed(w.id);
      return Promise.resolve(w);
    },
    dbReset: (p) => Promise.resolve(entry(p.id ?? "")),
    reap: () => {
      const decisions = registry.worktrees.filter((w) => w.status !== "reaped").map(decision);
      return Promise.resolve({
        started_at: iso(new Date()),
        finished_at: iso(new Date()),
        mode: "report_only",
        ok: true,
        decisions,
        reaped: [],
        resumed: [],
        flagged: decisions.filter((d) => d.decision === "flag").map((d) => d.worktree),
        orphans: pipelineBase.orphans,
        errors: [],
      });
    },
    reaperLog: () => Promise.resolve(reaperLog),
    telemetryList: (_p, b) => {
      const q = R.telemetryList.request.parse(b);
      if (q.kind === "agent") {
        const items = sessions
          .filter((s) => (q.worktree === undefined || s.worktree === q.worktree) && repoMatches(q.repo, s.repo) && (q.tool === undefined || s.tool === q.tool))
          .filter((s) => q.status === undefined || (q.status === "error") === s.error_count > 0)
          .toSorted((a, b2) => b2.started_at.localeCompare(a.started_at))
          .slice(0, q.limit)
          .map((s) => sessionItem(s, q.from ?? iso(new Date(now.getTime() - DAY_MS)), q.to ?? iso(now)));
        return Promise.resolve({ kind: "agent", items, next_cursor: null });
      }
      const items = requests
        .filter((r) => (q.worktree === undefined || r.worktree === q.worktree) && (q.service === undefined || r.service === q.service))
        .filter((r) => q.status === undefined || r.outcome === q.status)
        .slice(0, q.limit);
      return Promise.resolve({ kind: "app", items, next_cursor: null });
    },
    telemetryGet: (_p, b) => {
      const q = R.telemetryGet.request.parse(b);
      if (q.kind === "agent") {
        const s = sessions.find((x) => x.session_id === q.id);
        if (s === undefined) return Promise.reject(new NotFoundError(`no session ${q.id}`));
        if (q.view === "summary") return Promise.resolve({ view: "summary", kind: "agent", session: s.view, canonical: [], spans: [], source_keys: s.raw_keys });
        if (q.view === "timeline") return Promise.resolve({ view: "timeline", kind: "agent", id: q.id, entries: agentTimeline(s), next_cursor: null });
        return Promise.resolve({ view: "raw", kind: "agent", id: q.id, records: [], next_cursor: null });
      }
      const r = requests.find((x) => x.trace_id === q.id);
      if (r === undefined) return Promise.reject(new NotFoundError(`no trace ${q.id}`));
      const spanStatus = r.outcome === "error" ? "error" : "ok";
      if (q.view === "summary") {
        return Promise.resolve({
          view: "summary",
          kind: "app",
          session: null,
          canonical: [r],
          spans: [
            { span_id: r.span_id ?? "", parent_span_id: null, name: `${r.method ?? ""} ${r.unit_name}`, service: r.service, start: r.at, duration_ms: r.duration_ms, status: spanStatus, attributes: { "http.response.status_code": r.status_code } },
            { span_id: "00f067aa0ba902b7", parent_span_id: r.span_id, name: "pg.query", service: r.service, start: r.at, duration_ms: 1, status: "ok", attributes: { "db.system": "postgresql" } },
          ],
          source_keys: r.source_keys,
        });
      }
      if (q.view === "timeline") {
        const entryBase = { duration_ms: null, model: null, tool_name: null, success: null, tokens: null, trace_id: r.trace_id, span_id: r.span_id, source_key: r.source_keys[0] ?? "" };
        return Promise.resolve({
          view: "timeline",
          kind: "app",
          id: q.id,
          entries: [
            { ...entryBase, at: r.at, type: "span", name: `${r.method ?? ""} ${r.unit_name}`, duration_ms: r.duration_ms, success: r.outcome === "ok", text: null },
            ...(r.error_message === null ? [] : [{ ...entryBase, at: r.at, type: "log", name: "error", text: r.error_message }]),
            { ...entryBase, at: r.at, type: "canonical", name: "canonical", text: `${r.unit_name} ${r.status_code ?? ""} ${r.outcome}` },
          ],
          next_cursor: null,
        });
      }
      return Promise.resolve({ view: "raw", kind: "app", id: q.id, records: [], next_cursor: null });
    },
    telemetrySearch: (_p, b) => {
      const q = R.telemetrySearch.request.parse(b);
      const needle = (q.query ?? "").toLowerCase();
      const matches = q.kind === "app"
        ? requests
            .filter((r) => needle === "" || `${r.unit_name} ${r.error_message ?? ""}`.toLowerCase().includes(needle))
            .map((r) => ({ source_key: r.source_keys[0] ?? "", signal: "logs", at: r.at, kind: "app", worktree: r.worktree, service: r.service, tool: null, trace_id: r.trace_id, session_id: null, name: "canonical", snippet: r.error_message ?? r.unit_name, attributes: r.attributes }))
        : [];
      const to = q.to ?? iso(now);
      const from = q.from ?? iso(new Date(new Date(to).getTime() - DAY_MS));
      return Promise.resolve({ matches: matches.slice(0, q.limit), scanned_objects: objects.length, next_cursor: null, scan_capped: false, window_capped: false, from, to, truncated: false });
    },
    tokenSpend: (_p, b) => {
      const q = R.tokenSpend.request.parse(b);
      const to = q.to ?? iso(new Date());
      const from = q.from ?? iso(new Date(new Date(to).getTime() - DAY_MS));
      const rows = rollups
        .filter((r) => r.date >= from.slice(0, 10) && r.date <= to.slice(0, 10))
        .flatMap((r) => r.rows.map((row2) => ({ ...row2, date: r.date })))
        .filter((r) => (q.tool === undefined || r.tool === q.tool) && (q.worktree === undefined || r.worktree === q.worktree) && repoMatches(q.repo, r.repo));
      const keyOf = (r: (typeof rows)[number]): string =>
        q.group_by === "day" ? r.date
        : q.group_by === "session" ? r.session_id
        : q.group_by === "worktree" ? (r.worktree ?? "(none)")
        : q.group_by === "repo" ? (r.repo ?? "(none)")
        : r[q.group_by];
      const groups = new Map<string, typeof rows>();
      for (const r of rows) groups.set(keyOf(r), [...(groups.get(keyOf(r)) ?? []), r]);
      return Promise.resolve({
        group_by: q.group_by,
        from,
        to,
        rows: [...groups].map(([key, g]) => {
          const sources = new Set(g.map((r) => r.cost_source));
          const only = [...sources][0];
          return { ...sumTotals(g), key, sessions: new Set(g.map((r) => r.session_id)).size, cost_source: sources.size === 1 && only !== undefined ? only : "mixed" };
        }),
        totals: sumTotals(rows),
        source_keys: rollups.map((r) => spendRollupKey(new Date(`${r.date}T00:00:00Z`))),
      });
    },
    agentInsights: (_p, b) => {
      const q = R.agentInsights.request.parse(b);
      const to = q.to ?? iso(now);
      const from = q.from ?? iso(new Date(new Date(to).getTime() - 7 * DAY_MS));
      const picked = sessions.filter((s) => (q.tool === undefined || s.tool === q.tool) && (q.worktree === undefined || s.worktree === q.worktree) && repoMatches(q.repo, s.repo) && (q.session === undefined || s.session_id === q.session));
      const keyOf = (s: MockSession): string =>
        q.group_by === "session" ? s.session_id
        : q.group_by === "tool" ? s.tool
        : q.group_by === "worktree" ? (s.worktree ?? "(none)")
        : q.group_by === "repo" ? (s.repo ?? "(none)")
        : s.started_at.slice(0, 10);
      const totals = sumTotals(picked.map((s) => s.totals));
      const rows = picked.map((s) => ({
        key: keyOf(s),
        sessions: 1,
        prompts: s.prompt_count,
        tool_calls: s.tool_call_count,
        error_count: s.error_count,
        totals: s.totals,
        cost_main_usd: s.totals.cost_usd,
        cost_subagent_usd: 0,
        cost_side_usd: 0,
        cache_hit_rate: s.view.insights.cache.hit_rate,
        ttft_p50_ms: s.view.insights.latency.ttft_ms.p50,
        ttft_p90_ms: s.view.insights.latency.ttft_ms.p90,
        tool_failure_rate: s.view.insights.quality.tool_failure_rate,
        tool_rejections: s.view.insights.quality.errors.tool_rejected,
        compactions: s.view.insights.quality.compactions.count,
        ...(q.row_insights ? { insights: s.view.insights } : {}),
      }));
      return Promise.resolve({
        group_by: q.group_by,
        from,
        to,
        overall: { sessions: picked.length, prompts: picked.reduce((n, s) => n + s.prompt_count, 0), totals, turns: { count: picked.length, cost_p50_usd: null, cost_p90_usd: null, cost_max_usd: null }, insights: combinedInsights(picked) },
        rows: rows.slice(0, q.limit),
        next_cursor: null,
      });
    },
    indexRebuild: () => Promise.resolve({ objects_read: objects.length, sessions_written: sessions.length, rollups_written: rollups.length, duration_ms: 12 }),
    storage: () => storage(),
    system: () =>
      Promise.resolve({ version: MOCK_VERSION, config: redactConfig(savedConfig), state_dir: "/mock/.devstation", images: { ...IMAGES }, reaper_log: reaperLog, audit }),
    configGet: () => Promise.resolve(configView()),
    configPreview: async (_p, b) => {
      const { next, changes } = validated(b);
      const retention = await previewOf(next);
      return { changes, needs_confirmation: retention !== null, retention };
    },
    configPatch: (_p, b) => {
      const { next, changes, confirm } = validated(b);
      if (retentionDecreases(runningConfig, next).length > 0 && !confirm) return Promise.reject(new ConflictError("shortening retention deletes telemetry; confirm it"));
      savedConfig = next;
      // Every live setting is in one of these groups; ports and endpoints wait for a restart.
      runningConfig = { ...runningConfig, retention: next.retention, warnings: next.warnings, mcp: next.mcp, notifications: next.notifications };
      const retentionChanged = changes.some((c) => c.path.startsWith("retention."));
      const view = configView();
      return Promise.resolve({ changes, restart_required: view.restart_pending.length > 0, lifecycle: retentionChanged ? { applied: true, read_back: true, error: null } : null, view });
    },
    daemonRestart: () => Promise.resolve({ restarting: false, supervised: false, message: "The mock daemon does not restart." }),
    agentPurgePreview: async (_p, b) => (await purgePlan(b)).preview,
    agentPurge: async (_p, b) => {
      const plan = await purgePlan(b);
      await store.delete(plan.keys);
      return { deleted: plan.preview, index: { objects_read: objects.length, sessions_written: sessions.length, rollups_written: rollups.length, duration_ms: 12 } };
    },
  };

  /** Runs a route the way the daemon would: validate the request, map errors, validate the response. */
  async function invoke(name: RouteName, params: Record<string, string>, body: unknown): Promise<MockResponse> {
    const route = ROUTES[name];
    if (route.request !== null) {
      const parsed = route.request.safeParse(body ?? {});
      if (!parsed.success) return errorResponse(400, "bad_request", "invalid request", parsed.error.issues);
    }
    let result: unknown;
    try {
      result = await handlers[name](params, body ?? {});
    } catch (err) {
      if (err instanceof NotFoundError) return errorResponse(404, "not_found", err.message);
      if (err instanceof ConflictError) return errorResponse(409, "conflict", err.message);
      if (err instanceof BadRequestError) return errorResponse(400, "bad_request", err.message, err.details);
      return errorResponse(500, "internal", err instanceof Error ? err.message : String(err));
    }
    if (route.mutates) audit.push({ at: iso(new Date()), actor: "ui", action: name, target: params.id ?? null, ok: true, detail: {} });
    const out = route.response.safeParse(result);
    if (!out.success) return errorResponse(500, "internal", `mock response for ${name} breaks the contract`, out.error.issues);
    return { status: 200, body: out.data };
  }

  /** Dispatches a raw HTTP request to the route table (used by the HTTP server and in-process tests). */
  async function handle(method: string, pathname: string, bodyText: string): Promise<MockResponse> {
    for (const [name, route] of Object.entries(ROUTES) as [RouteName, (typeof ROUTES)[RouteName]][]) {
      if (route.method !== method) continue;
      let params: Record<string, string> | null;
      try {
        params = matchPath(route.path, pathname);
      } catch {
        return errorResponse(400, "bad_request", "malformed path");
      }
      if (params === null) continue;
      let body: unknown = null;
      if (method === "POST" || method === "PATCH") {
        try {
          body = bodyText.trim() === "" ? {} : (JSON.parse(bodyText) as unknown);
        } catch (err) {
          return errorResponse(400, "bad_request", `invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return invoke(name, params, body);
    }
    return errorResponse(404, "not_found", `no route ${method} ${pathname}`);
  }

  return {
    now,
    store,
    registry,
    invoke,
    handle,
    overview,
    subscribe(fn: (e: ServerEvent) => void): () => void {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    subscriberCount: (): number => subscribers.size,
    emit,
    /** Flips one health check, as the daemon's 30-second health job would, and pushes it. */
    setHealth(name: ServiceCheck["name"], ok: boolean, detail: string | null = null): void {
      const checked = { name, ok, checked_at: iso(new Date()), detail: ok ? null : detail };
      checks = checks.some((c) => c.name === name) ? checks.map((c) => (c.name === name ? checked : c)) : [...checks, checked];
      emit({ type: "health", at: checked.checked_at, checks });
      emit({ type: "overview.updated", at: checked.checked_at });
    },
    /** Changes a check without pushing any event: only polling can notice it. */
    setHealthSilently(name: ServiceCheck["name"], ok: boolean, detail: string | null = null): void {
      const checked = { name, ok, checked_at: iso(new Date()), detail: ok ? null : detail };
      checks = checks.map((c) => (c.name === name ? checked : c));
    },
    notify(n: Omit<Notification, "id" | "at">): Notification {
      const full: Notification = { ...n, id: `mock-${Date.now().toString(36)}-${subscribers.size}`, at: iso(new Date()) };
      emit({ type: "notification", notification: full });
      return full;
    },
    /** The notification the daemon raises for a flagged worktree's warning. */
    notifyFlagged(id: string): Notification {
      const w = entry(id);
      const full: Notification = {
        id: `flagged-${id}`,
        at: iso(new Date()),
        level: "warning",
        title: `Worktree ${w.branch} is flagged`,
        body: "PR merged but the worktree has uncommitted changes",
        link: UI_PATHS.worktree(id),
      };
      emit({ type: "notification", notification: full });
      return full;
    },
  };
}
