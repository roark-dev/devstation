/**
 * Daemon-side composition (contract `ROUTES.overview`, `ROUTES.worktreeGet`): pure functions that
 * turn the modules' outputs into the overview screen (DESIGN.md "Overview screen") and the
 * worktree detail. `gatherOverview` in daemon.ts collects the inputs.
 */
import {
  UNASSIGNED_WORKTREE,
  UI_PATHS,
  type CollectorStats,
  type DevstationConfig,
  type Orphans,
  type Overview,
  type ServiceCheck,
  type StoragePanel,
  type Warning,
  type WorktreeActivity,
  type WorktreeDetail,
  type WorktreeEntry,
  type WorktreeLiveStatus,
  type WorktreeRow,
} from "@devstation/contracts";

const GIB = 1024 ** 3;

export interface OverviewInputs {
  now: Date;
  config: DevstationConfig;
  storage: StoragePanel;
  live: WorktreeLiveStatus[];
  activity: WorktreeActivity[];
  checks: ServiceCheck[];
  collector: CollectorStats | null;
  indexer: { checkpoint_at: string | null; lag_seconds: number | null };
  reaper: { last_run_at: string | null; last_ok: boolean | null };
  orphans: Orphans;
  diskFreeBytes: number | null;
  /** Changes since the previous observation (kept by the daemon's watch job). */
  trends: { exportFailuresGrew: boolean; queueGrew: boolean; unassignedGrew: boolean };
  /** Inputs that could not be read (e.g. the store is down); the overview renders without them. */
  unavailable: { what: string; error: string }[];
}

/** The storage panel with each worktree's database size beside its log size. */
export function withDatabaseBytes(storage: StoragePanel, live: readonly WorktreeLiveStatus[]): StoragePanel {
  const bytes = new Map(live.map((l) => [l.entry.id, l.database.bytes]));
  return {
    ...storage,
    app: { ...storage.app, by_worktree: storage.app.by_worktree.map((r) => ({ ...r, database_bytes: bytes.get(r.worktree) ?? null })) },
  };
}

export function emptyActivity(id: string): WorktreeActivity {
  return {
    worktree: id,
    last_log_at: null,
    requests_last_hour: 0,
    errors_last_hour: 0,
    last_telemetry_by_service: {},
    agent: { active: false, tool: null, session_id: null, last_seen_at: null },
    app_log_bytes: 0,
  };
}

/** One worktree stack row (DESIGN.md "Worktree stack panel"), with its row warnings. */
export function worktreeRow(entry: WorktreeEntry, live: WorktreeLiveStatus | null, act: WorktreeActivity, now: Date, config: DevstationConfig): WorktreeRow {
  const link = UI_PATHS.worktree(entry.id);
  const warnings: Warning[] = [...(live?.warnings ?? [])];
  const silentMs = config.warnings.silent_service_minutes * 60_000;
  const services = (live?.services ?? []).map((s) => {
    const last = act.last_telemetry_by_service[s.name] ?? null;
    if (s.listening && !s.foreign_listener && (last === null || now.getTime() - Date.parse(last) > silentMs)) {
      warnings.push({
        code: "silent_service",
        level: "warning",
        message: `${s.name} listens on ${s.port} but sent no telemetry for ${config.warnings.silent_service_minutes} minutes; check its OpenTelemetry wiring`,
        link,
      });
    }
    return { ...s, last_telemetry_at: last };
  });
  if (act.errors_last_hour > 0) {
    warnings.push({ code: "errors_last_hour", level: "warning", message: `${act.errors_last_hour} error(s) in the last hour`, link });
  }
  if (live !== null && entry.port_base !== null && !live.env_file.present) {
    warnings.push({ code: "env_missing", level: "warning", message: `env file ${live.env_file.path} is missing`, link });
  }

  const decision = live?.decision ?? null;
  let status: WorktreeRow["status"] = entry.status;
  let reapIn: number | null = null;
  if (entry.status === "active" && decision !== null) {
    // Active means something is happening: a port listening or recent telemetry (the reaper's quiet fact).
    status = decision.facts.quiet ? "idle" : "active";
    reapIn = decision.decision === "keep" ? decision.reap_in_seconds : decision.decision === "reap" || decision.decision === "wait_quiet" ? 0 : null;
  }
  return {
    id: entry.id,
    repo: entry.repo,
    branch: entry.branch,
    path: entry.path,
    is_primary: entry.is_primary,
    pr: entry.pr === null ? null : { number: entry.pr.number, state: entry.pr.state },
    status,
    reap_in_seconds: reapIn,
    services,
    last_log_at: act.last_log_at,
    requests_last_hour: act.requests_last_hour,
    errors_last_hour: act.errors_last_hour,
    agent: { active: act.agent.active, tool: act.agent.tool, session_id: act.agent.session_id },
    storage: { app_log_bytes: act.app_log_bytes, database_bytes: live?.database.bytes ?? null },
    last_activity_at: entry.last_activity_at,
    warnings,
  };
}

function pipelineWarnings(i: OverviewInputs, unassigned: number): Warning[] {
  const w: Warning[] = [];
  const add = (code: string, level: Warning["level"], message: string, link: string | null = UI_PATHS.overview): void => {
    w.push({ code, level, message, link });
  };
  for (const u of i.unavailable) add(`unavailable:${u.what}`, "error", `${u.what} could not be read: ${u.error}`, UI_PATHS.settings);
  for (const c of i.checks) if (!c.ok) add(`check_failed:${c.name}`, "error", `${c.name} is down: ${c.detail ?? "health check failed"}`, UI_PATHS.settings);
  if (i.trends.exportFailuresGrew) add("export_failures", "warning", `the collector failed ${i.collector?.export_failures ?? 0} export(s) to the store`);
  if (i.trends.queueGrew) add("queue_growing", "warning", `the collector's sending queue is growing (${i.collector?.queue_depth ?? 0} batches)`);
  if (i.trends.unassignedGrew) add("unassigned_growing", "warning", `app telemetry without a worktree tag is growing (${unassigned} bytes): an app runs outside a registered worktree`);
  const lagLimit = i.config.warnings.indexer_lag_minutes * 60;
  if (i.indexer.lag_seconds !== null && i.indexer.lag_seconds > lagLimit) {
    add("indexer_lag", "warning", `the indexer checkpoint is ${Math.round(i.indexer.lag_seconds / 60)} minutes old`);
  }
  if (i.reaper.last_ok === false) add("reaper_failed", "warning", "the last reaper run failed; see the reaper log", UI_PATHS.settings);
  const staleMs = i.config.warnings.reaper_stale_hours * 3_600_000;
  if (i.reaper.last_run_at !== null && i.now.getTime() - Date.parse(i.reaper.last_run_at) > staleMs) {
    add("reaper_stale", "warning", `the reaper last ran over ${i.config.warnings.reaper_stale_hours} hours ago`, UI_PATHS.settings);
  }
  const o = i.orphans;
  const n = o.databases.length + o.build_databases.length + o.port_blocks.length + o.prefixes.length + o.queues.length;
  if (n > 0) add("orphans", "warning", `${n} orphan(s): databases, prefixes, queues or port blocks with no registry entry`);
  if (i.diskFreeBytes !== null && i.diskFreeBytes < i.config.warnings.free_disk_gb * GIB) {
    add("disk_low", "warning", `${(i.diskFreeBytes / GIB).toFixed(1)} GB free, below ${i.config.warnings.free_disk_gb} GB`);
  }
  return w;
}

function rowOrder(a: WorktreeRow, b: WorktreeRow): number {
  const fa = a.status === "flagged" ? 0 : 1;
  const fb = b.status === "flagged" ? 0 : 1;
  if (fa !== fb) return fa - fb;
  return a.last_activity_at < b.last_activity_at ? 1 : a.last_activity_at > b.last_activity_at ? -1 : a.id < b.id ? -1 : 1;
}

export function composeOverview(i: OverviewInputs): Overview {
  const acts = new Map(i.activity.map((a) => [a.worktree, a]));
  const worktrees = i.live.map((l) => worktreeRow(l.entry, l, acts.get(l.entry.id) ?? emptyActivity(l.entry.id), i.now, i.config)).toSorted(rowOrder);
  const storage = withDatabaseBytes(i.storage, i.live);
  const unassigned = storage.app.by_worktree.find((r) => r.worktree === UNASSIGNED_WORKTREE)?.bytes ?? 0;
  const lastRecord = [
    ...(i.collector?.last_record ?? []),
    ...i.activity.map((a) => ({ source: `app:${a.worktree}`, at: a.last_log_at })),
  ];
  return {
    generated_at: i.now.toISOString(),
    storage,
    worktrees,
    pipeline: {
      checks: i.checks,
      last_record: lastRecord,
      collector: i.collector === null ? null : { export_failures: i.collector.export_failures, queue_depth: i.collector.queue_depth },
      unassigned_bytes: unassigned,
      indexer: i.indexer,
      reaper: { mode: i.config.reaper.enabled ? "enabled" : "report_only", last_run_at: i.reaper.last_run_at, last_ok: i.reaper.last_ok },
      orphans: i.orphans,
      disk_free_bytes: i.diskFreeBytes,
      warnings: pipelineWarnings(i, unassigned),
    },
  };
}

export function composeWorktreeDetail(
  i: Pick<OverviewInputs, "now" | "config">,
  entry: WorktreeEntry,
  live: WorktreeLiveStatus | null,
  act: WorktreeActivity,
): WorktreeDetail {
  return {
    entry,
    row: worktreeRow(entry, live, act, i.now, i.config),
    decision: live?.decision ?? null,
    env_file: live?.env_file ?? { path: `${entry.path}/.env.devstation`, present: false, matches_registry: false },
    database: { name: entry.database, exists: live?.database.exists ?? false, bytes: live?.database.bytes ?? null },
  };
}

const keyOf = (w: Warning): string => `${w.code}|${w.link ?? ""}`;

/**
 * Warnings their module already notifies: ingest's health job (collector and store going down) and
 * the reaper (a newly flagged worktree, new orphans).
 */
const NOTIFIED_BY_MODULES = new Set(["check_failed:collector", "check_failed:store", "flagged", "orphans"]);

/**
 * Warnings to raise as desktop notifications (DESIGN.md: "A warning on any panel also raises a
 * desktop notification that links to the row"): each one once while it lasts. `seen` carries the
 * keys of the previous observation and is updated in place.
 */
export function notifiableWarnings(o: Overview, seen: Set<string>): Warning[] {
  const all = [...o.storage.warnings, ...o.pipeline.warnings, ...o.worktrees.flatMap((r) => r.warnings)];
  const current = new Set(all.map(keyOf));
  const fresh = all.filter((w) => !seen.has(keyOf(w)) && !NOTIFIED_BY_MODULES.has(w.code));
  const unique = fresh.filter((w, idx) => fresh.findIndex((x) => keyOf(x) === keyOf(w)) === idx);
  seen.clear();
  for (const k of current) seen.add(k);
  return unique;
}
