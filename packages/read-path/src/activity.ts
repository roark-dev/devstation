/**
 * Worktree activity for the overview's worktree stack (DESIGN.md "Overview screen"): last log time,
 * requests and errors in the last hour (canonical lines), newest telemetry per service, whether an
 * agent session is active in the worktree, and app log bytes.
 */
import {
  appWorktreePrefix,
  hourPartition,
  parseRawKey,
  sanitizeSegment,
  type Clock,
  type Logger,
  type StoreClient,
  type WorktreeActivity,
} from "@devstation/contracts";
import { canonicalItem, recordTime } from "./app-records.ts";
import { decodeObject } from "./decode.ts";
import type { RecentSession } from "./indexer.ts";
import type { StorageAccountant } from "./storage.ts";
import { discoverSignalPrefixes } from "./store-json.ts";

const HOUR = 3_600_000;
/** A session with telemetry this recent counts as active. */
export const AGENT_ACTIVE_MS = 5 * 60_000;

export interface ActivityDeps {
  store: StoreClient;
  clock: Clock;
  log: Logger;
  storage: StorageAccountant;
  recentSessions: () => RecentSession[];
  /** App log bytes from the latest snapshot, used before the first accounting run of this process. */
  snapshotBytes: (worktree: string) => Promise<number | null>;
}

export async function worktreeActivity(deps: ActivityDeps, worktree: string): Promise<WorktreeActivity> {
  const { store, clock } = deps;
  const now = clock.now().getTime();
  const since = now - HOUR;
  const wt = sanitizeSegment(worktree);
  const prefixes = await discoverSignalPrefixes(store, appWorktreePrefix(worktree));
  const state = deps.storage.worktreeState(wt);

  const newestByService = new Map<string, number>();
  const bump = (service: string, t: number): void => {
    newestByService.set(service, Math.max(newestByService.get(service) ?? 0, t));
  };
  let lastLog: number | null = null;
  let requests = 0;
  let errors = 0;
  for (const p of prefixes) {
    const service = p.split("/")[2] ?? "";
    const signal = p.split("/")[3] ?? "";
    const recent = await store.list(p, { startAfter: `${p}${hourPartition(new Date(since))}` });
    for (const o of recent) bump(service, o.lastModified.getTime());
    const fallback = state?.newestByPrefix.get(p);
    if (recent.length === 0 && fallback !== undefined && fallback > 0) bump(service, fallback);
    if (signal !== "logs") {
      continue;
    }
    if (recent.length === 0 && fallback !== undefined && fallback > 0) lastLog = Math.max(lastLog ?? 0, fallback);
    for (const o of recent) {
      const parsed = parseRawKey(o.key);
      const bytes = await store.get(o.key);
      if (parsed === null || bytes === null) continue;
      let records;
      try {
        records = decodeObject(bytes).records;
      } catch (err) {
        deps.log.warn("activity: skipping unreadable object", { key: o.key, error: String(err) });
        continue;
      }
      for (const rec of records) {
        const at = recordTime(rec, parsed);
        lastLog = Math.max(lastLog ?? 0, at);
        const c = canonicalItem(rec, o.key, parsed);
        if (c === null || at < since) continue;
        requests += 1;
        if (c.outcome === "error") errors += 1;
      }
    }
  }

  const sessions = deps
    .recentSessions()
    .filter((s) => s.worktree === worktree)
    .toSorted((a, b) => (a.last_seen_at < b.last_seen_at ? 1 : -1));
  const latest = sessions[0];
  const lastBySvc: Record<string, string | null> = {};
  for (const [svc, t] of [...newestByService].toSorted(([a], [b]) => (a < b ? -1 : 1))) lastBySvc[svc] = t > 0 ? new Date(t).toISOString() : null;

  return {
    worktree,
    last_log_at: lastLog === null ? null : new Date(lastLog).toISOString(),
    requests_last_hour: requests,
    errors_last_hour: errors,
    last_telemetry_by_service: lastBySvc,
    agent: {
      active: latest !== undefined && now - Date.parse(latest.last_seen_at) <= AGENT_ACTIVE_MS,
      tool: latest?.tool ?? null,
      session_id: latest?.session_id ?? null,
      last_seen_at: latest?.last_seen_at ?? null,
    },
    app_log_bytes: state?.bytes ?? (await deps.snapshotBytes(wt)) ?? 0,
  };
}
