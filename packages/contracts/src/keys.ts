/**
 * Object store key layout (DESIGN.md "Object store and key layout").
 *
 *   agent/<tool>/<signal>/<YYYY>/<MM>/<DD>/<HH>/<file>
 *   app/<worktree>/<service>/<signal>/<YYYY>/<MM>/<DD>/<HH>/<file>
 *   index/...
 *
 * The hour is the UTC hour the collector wrote the batch, not the event time.
 * `<file>` is whatever the awss3 exporter names the object; readers accept any
 * single segment ending in `.json` or `.json.gz`.
 */
import { sanitizeSegment } from "./slug.ts";

export const DEFAULT_BUCKET = "devstation-telemetry";

export const SIGNALS = ["logs", "traces", "metrics"] as const;
export type Signal = (typeof SIGNALS)[number];

export const AGENT_TOOLS = ["claude-code", "codex"] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

export const TOP_PREFIXES = { agent: "agent/", app: "app/", index: "index/" } as const;

/** Worktree segment for app telemetry that carries no `devstation.worktree`. */
export const UNASSIGNED_WORKTREE = "_unassigned";

/** Prefix the collector writes to when routing failed (exporter default `s3_prefix`). */
export const UNROUTED_PREFIX = "unrouted/";

function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** `YYYY/MM/DD/HH` for the UTC hour containing `at`. */
export function hourPartition(at: Date): string {
  return `${dayPartition(at)}/${pad2(at.getUTCHours())}`;
}

/** `YYYY/MM/DD` for the UTC day containing `at`. */
export function dayPartition(at: Date): string {
  return `${at.getUTCFullYear()}/${pad2(at.getUTCMonth() + 1)}/${pad2(at.getUTCDate())}`;
}

/** `YYYY-MM-DD` for the UTC day containing `at`. */
export function isoDay(at: Date): string {
  return dayPartition(at).replaceAll("/", "-");
}

/**
 * A `service.name` regex that makes a resource `agent` telemetry of a known tool
 * (config `collector.agent_service_patterns`). Patterns may only map to `AGENT_TOOLS`, so every
 * agent key the collector writes parses with `parseRawKey` and is read by the indexer. Patterns
 * must stay within the regex subset shared by JavaScript and the collector's RE2 (no lookaround,
 * no backreferences).
 */
export interface AgentPattern {
  pattern: string;
  tool: AgentTool;
}

/** DESIGN.md "Collector pipeline": `service.name` starting with `claude-code` or `codex`. */
export const DEFAULT_AGENT_PATTERNS: readonly AgentPattern[] = [
  { pattern: "^claude-code", tool: "claude-code" },
  { pattern: "^codex", tool: "codex" },
];

/** Maps a `service.name` to its agent tool (first matching pattern wins), or null for an app service. */
export function agentToolFor(serviceName: string, patterns: readonly AgentPattern[] = DEFAULT_AGENT_PATTERNS): AgentTool | null {
  for (const p of patterns) if (new RegExp(p.pattern).test(serviceName)) return p.tool;
  return null;
}

export function agentSignalPrefix(tool: AgentTool, signal: Signal): string {
  return `agent/${tool}/${signal}/`;
}

export function appWorktreePrefix(worktree: string): string {
  return `app/${sanitizeSegment(worktree)}/`;
}

export function appServicePrefix(worktree: string, service: string): string {
  return `${appWorktreePrefix(worktree)}${sanitizeSegment(service)}/`;
}

export function appSignalPrefix(worktree: string, service: string, signal: Signal): string {
  return `${appServicePrefix(worktree, service)}${signal}/`;
}

/** Appends the hour partition of `at` to a signal prefix. */
export function hourPrefix(signalPrefix: string, at: Date): string {
  return `${signalPrefix}${hourPartition(at)}/`;
}

/** The value the collector stamps into `devstation.s3_prefix` (no trailing slash). */
export function collectorS3Prefix(
  resource: { serviceName: string; worktree: string | null },
  signal: Signal,
  patterns: readonly AgentPattern[] = DEFAULT_AGENT_PATTERNS,
): string {
  const tool = agentToolFor(resource.serviceName, patterns);
  if (tool !== null) return `agent/${tool}/${signal}`;
  const worktree = resource.worktree ?? UNASSIGNED_WORKTREE;
  return `app/${sanitizeSegment(worktree)}/${sanitizeSegment(resource.serviceName)}/${signal}`;
}

export type RawKey =
  | {
      kind: "agent";
      tool: AgentTool;
      signal: Signal;
      hour: string; // YYYY/MM/DD/HH
      file: string;
    }
  | {
      kind: "app";
      worktree: string;
      service: string;
      signal: Signal;
      hour: string;
      file: string;
    };

const HOUR = String.raw`(\d{4})/(\d{2})/(\d{2})/(\d{2})`;
const FILE = String.raw`([^/]+\.json(?:\.gz)?)`;
const SEG = String.raw`([a-z0-9._-]+)`;
const AGENT_RE = new RegExp(`^agent/(claude-code|codex)/(logs|traces|metrics)/${HOUR}/${FILE}$`);
const APP_RE = new RegExp(`^app/${SEG}/${SEG}/(logs|traces|metrics)/${HOUR}/${FILE}$`);

/** Parses a raw telemetry key; returns null for index keys and anything malformed. */
export function parseRawKey(key: string): RawKey | null {
  const a = AGENT_RE.exec(key);
  if (a) {
    const [, tool, signal, y, m, d, h, file] = a;
    return {
      kind: "agent",
      tool: tool as AgentTool,
      signal: signal as Signal,
      hour: `${y}/${m}/${d}/${h}`,
      file: file ?? "",
    };
  }
  const p = APP_RE.exec(key);
  if (p) {
    const [, worktree, service, signal, y, m, d, h, file] = p;
    return {
      kind: "app",
      worktree: worktree ?? "",
      service: service ?? "",
      signal: signal as Signal,
      hour: `${y}/${m}/${d}/${h}`,
      file: file ?? "",
    };
  }
  return null;
}

/** Builds the full key for a raw object (used by tests and fixture loaders). */
export function rawKey(k: RawKey): string {
  const base =
    k.kind === "agent"
      ? agentSignalPrefix(k.tool, k.signal)
      : `app/${k.worktree}/${k.service}/${k.signal}/`;
  return `${base}${k.hour}/${k.file}`;
}

// ---- Derived index (DESIGN.md "Derived index") ----

export const INDEX_PREFIX = "index/";
export const INDEX_AGENT_PREFIX = "index/agent/";
export const INDEX_SPEND_PREFIX = "index/spend/";
export const INDEX_STORAGE_PREFIX = "index/storage/";
export const INDEX_SESSION_PREFIX = "index/session/";
export const CHECKPOINT_KEY = "index/_checkpoint.json";
/** Trace id to session map used to attach records that carry a trace id but no session id. */
export const TRACE_MAP_KEY = "index/_traces.json";

/** Session summary, keyed by the session's start date. */
export function sessionSummaryKey(startedAt: Date, tool: AgentTool, sessionId: string): string {
  return `${INDEX_AGENT_PREFIX}${dayPartition(startedAt)}/${tool}/${sanitizeSegment(sessionId)}.json`;
}

/** Session detail (entries, hour buckets, turns), keyed by session only so it never moves. */
export function sessionDetailKey(tool: AgentTool, sessionId: string): string {
  return `${INDEX_SESSION_PREFIX}${tool}/${sanitizeSegment(sessionId)}.json`;
}

export function spendRollupKey(day: Date): string {
  return `${INDEX_SPEND_PREFIX}${dayPartition(day)}.json`;
}

/** Daily storage-accounting snapshot (DESIGN.md "Overview screen"). */
export function storageSnapshotKey(day: Date): string {
  return `${INDEX_STORAGE_PREFIX}${dayPartition(day)}.json`;
}
