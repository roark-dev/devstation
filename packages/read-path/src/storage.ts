/**
 * Storage accounting (DESIGN.md "Overview screen", storage panel). A full listing once a day
 * accounts for deletions; the 5-minute job re-lists only the hour partitions that can still change
 * (current and previous hour) of each signal prefix, found by skip-scan. Daily snapshots go to
 * `index/storage/<YYYY>/<MM>/<DD>.json` so the 30-day trend survives restarts.
 */
import {
  INDEX_PREFIX,
  INDEX_STORAGE_PREFIX,
  StorageSnapshotSchema,
  hourPartition,
  isoDay,
  parseRawKey,
  storageSnapshotKey,
  type Clock,
  type DevstationConfig,
  type StoragePanel,
  type StorageSnapshot,
  type StoreClient,
  type StoreObject,
} from "@devstation/contracts";
import { discoverSignalPrefixes, getJson, putJson, signalPrefixOf } from "./store-json.ts";

const HOUR = 3_600_000;
const GIB = 1024 ** 3;
export const TREND_DAYS = 30;

export interface Size {
  bytes: number;
  objects: number;
}

interface HourSize extends Size {
  /** Newest lastModified in the partition, epoch ms. */
  newest: number;
}

interface State {
  /** signal prefix -> hour partition -> size */
  prefixes: Map<string, Map<string, HourSize>>;
  index: Size;
  other: Size;
}

function add(s: Size, o: StoreObject): void {
  s.bytes += o.size;
  s.objects += 1;
}

function addHour(m: Map<string, HourSize>, hour: string, o: StoreObject): void {
  const h = m.get(hour) ?? { bytes: 0, objects: 0, newest: 0 };
  add(h, o);
  h.newest = Math.max(h.newest, o.lastModified.getTime());
  m.set(hour, h);
}

interface ToolSize extends Size {
  by_signal: Record<string, Size>;
  oldest_hour: string | null;
}

function sorted<T>(r: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(r).toSorted(([x], [y]) => (x < y ? -1 : 1)));
}

/** `YYYY/MM/DD/HH` → `YYYY-MM-DD`. */
function hourDay(hour: string | null): string | null {
  return hour === null ? null : hour.slice(0, 10).replaceAll("/", "-");
}

function sumSizes(xs: Iterable<Size>): Size {
  const out = { bytes: 0, objects: 0 };
  for (const x of xs) {
    out.bytes += x.bytes;
    out.objects += x.objects;
  }
  return out;
}

/**
 * Warns when the latest snapshot is older than twice the accounting interval: the job has been
 * failing (e.g. the store was unreachable) and the figures shown are out of date.
 */
export function staleSnapshotWarning(takenAt: string, now: Date, intervalMinutes: number): StoragePanel["warnings"][number] | null {
  const ageMs = now.getTime() - Date.parse(takenAt);
  if (!(ageMs > 2 * intervalMinutes * 60_000)) return null;
  return {
    code: "storage_stale",
    level: "warning",
    message: `storage figures are from ${takenAt} (${ageText(ageMs)} old); storage accounting runs every ${intervalMinutes} minutes and has not finished since: check the store and the daemon log ("job storage-accounting failed")`,
    link: "/",
  };
}

function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
}

export interface StorageDeps {
  store: StoreClient;
  clock: Clock;
  config: DevstationConfig;
}

export class StorageAccountant {
  private readonly deps: StorageDeps;
  private state: State | null = null;

  constructor(deps: StorageDeps) {
    this.deps = deps;
  }

  private async fullListing(): Promise<State> {
    const prefixes = new Map<string, Map<string, HourSize>>();
    const index = { bytes: 0, objects: 0 };
    const other = { bytes: 0, objects: 0 };
    for (const o of await this.deps.store.list("")) {
      const k = parseRawKey(o.key);
      if (k !== null) {
        const p = signalPrefixOf(k);
        const m = prefixes.get(p) ?? new Map<string, HourSize>();
        addHour(m, k.hour, o);
        prefixes.set(p, m);
      } else if (o.key.startsWith(INDEX_PREFIX)) add(index, o);
      else add(other, o);
    }
    return { prefixes, index, other };
  }

  private async incremental(prev: State): Promise<State> {
    const { store, clock } = this.deps;
    const since = hourPartition(new Date(clock.now().getTime() - HOUR));
    const current = [...(await discoverSignalPrefixes(store, "agent/")), ...(await discoverSignalPrefixes(store, "app/"))];
    const prefixes = new Map<string, Map<string, HourSize>>();
    for (const p of current) {
      const old = prev.prefixes.get(p);
      const m = new Map<string, HourSize>();
      if (old !== undefined) for (const [h, s] of old) if (h < since) m.set(h, s);
      const listed = await store.list(p, old === undefined ? {} : { startAfter: `${p}${since}` });
      for (const o of listed) {
        const k = parseRawKey(o.key);
        if (k !== null) addHour(m, k.hour, o);
      }
      prefixes.set(p, m);
    }
    const index = sumSizes((await store.list(INDEX_PREFIX)).map((o) => ({ bytes: o.size, objects: 1 })));
    return { prefixes, index, other: prev.other };
  }

  private snapshot(state: State, full: boolean): StorageSnapshot {
    const now = this.deps.clock.now();
    const byTool: Record<string, ToolSize> = {};
    const byWorktree: Record<string, Size> = {};
    for (const [p, hours] of state.prefixes) {
      const size = sumSizes(hours.values());
      const [top, a, signal] = p.split("/");
      const name = a ?? "";
      if (top !== "agent") {
        byWorktree[name] = sumSizes([byWorktree[name] ?? { bytes: 0, objects: 0 }, size]);
        continue;
      }
      const t = byTool[name] ?? { bytes: 0, objects: 0, by_signal: {}, oldest_hour: null };
      const sig = signal ?? "";
      const oldest = [...hours.keys()].toSorted()[0] ?? null;
      byTool[name] = {
        ...sumSizes([t, size]),
        by_signal: { ...t.by_signal, [sig]: sumSizes([t.by_signal[sig] ?? { bytes: 0, objects: 0 }, size]) },
        oldest_hour: oldest === null || (t.oldest_hour !== null && t.oldest_hour < oldest) ? t.oldest_hour : oldest,
      };
    }
    return {
      schema_version: 1,
      date: isoDay(now),
      taken_at: now.toISOString(),
      full,
      agent: {
        ...sumSizes(Object.values(byTool)),
        by_tool: sorted(Object.fromEntries(Object.entries(byTool).map(([k, t]) => [k, { ...t, by_signal: sorted(t.by_signal) }]))),
      },
      app: { ...sumSizes(Object.values(byWorktree)), by_worktree: sorted(byWorktree) },
      index: state.index,
      other: state.other,
    };
  }

  /** Runs the accounting job and writes the day's snapshot. */
  async account(opts: { full: boolean }): Promise<StoragePanel> {
    const wasFull = opts.full || this.state === null;
    const state = this.state === null || opts.full ? await this.fullListing() : await this.incremental(this.state);
    this.state = state;
    const snap = this.snapshot(state, wasFull);
    await putJson(this.deps.store, storageSnapshotKey(this.deps.clock.now()), snap);
    return this.panel();
  }

  /** App bytes and newest object time per signal prefix under a worktree, from the last accounting. */
  worktreeState(worktree: string): { bytes: number; newestByPrefix: Map<string, number> } | null {
    if (this.state === null) return null;
    let bytes = 0;
    const newestByPrefix = new Map<string, number>();
    for (const [p, hours] of this.state.prefixes) {
      if (!p.startsWith(`app/${worktree}/`)) continue;
      bytes += sumSizes(hours.values()).bytes;
      newestByPrefix.set(p, Math.max(0, ...[...hours.values()].map((h) => h.newest)));
    }
    return { bytes, newestByPrefix };
  }

  /** Latest snapshot plus the 30-day trend; an empty panel before the first accounting run. */
  async panel(): Promise<StoragePanel> {
    const { store, config } = this.deps;
    const keys = (await store.list(INDEX_STORAGE_PREFIX)).map((o) => o.key).toSorted().slice(-TREND_DAYS);
    const snaps: StorageSnapshot[] = [];
    for (const k of keys) {
      const s = await getJson(store, k, StorageSnapshotSchema).catch(() => null);
      if (s !== null) snaps.push(s);
    }
    const latest = snaps.at(-1);
    if (latest === undefined) {
      return { taken_at: null, total_bytes: 0, agent: { bytes: 0, objects: 0, by_tool: [], oldest_day: null, growth_bytes_per_day: null }, app: { bytes: 0, objects: 0, by_worktree: [] }, index: { bytes: 0, objects: 0 }, trend: [], warnings: [] };
    }
    const total = latest.agent.bytes + latest.app.bytes + latest.index.bytes + latest.other.bytes;
    const first = snaps[0] ?? latest;
    const days = (Date.parse(latest.date) - Date.parse(first.date)) / 86_400_000;
    const growth = (a: number, b: number): number | null => (days > 0 ? Math.round((b - a) / days) : null);
    const oldestHours = Object.values(latest.agent.by_tool).flatMap((t) => (t.oldest_hour === undefined || t.oldest_hour === null ? [] : [t.oldest_hour]));
    const warnings: StoragePanel["warnings"] = [];
    if (total > config.warnings.bucket_gb * GIB) {
      warnings.push({
        code: "bucket_size",
        level: "warning",
        message: `Telemetry bucket is ${(total / GIB).toFixed(1)} GB, above the ${config.warnings.bucket_gb} GB warning level`,
        link: "/",
      });
    }
    const stale = staleSnapshotWarning(latest.taken_at, this.deps.clock.now(), config.jobs.storage_accounting_minutes);
    if (stale !== null) warnings.push(stale);
    return {
      taken_at: latest.taken_at,
      total_bytes: total,
      agent: {
        bytes: latest.agent.bytes,
        objects: latest.agent.objects,
        by_tool: Object.entries(latest.agent.by_tool)
          .map(([tool, s]) => ({
            tool,
            bytes: s.bytes,
            objects: s.objects,
            by_signal: Object.entries(s.by_signal ?? {}).map(([signal, x]) => ({ signal, ...x })),
            oldest_day: hourDay(s.oldest_hour ?? null),
            growth_bytes_per_day: growth(first.agent.by_tool[tool]?.bytes ?? 0, s.bytes),
          }))
          .toSorted((a, b) => b.bytes - a.bytes || (a.tool < b.tool ? -1 : 1)),
        oldest_day: hourDay(oldestHours.toSorted()[0] ?? null),
        growth_bytes_per_day: growth(first.agent.bytes, latest.agent.bytes),
      },
      app: {
        bytes: latest.app.bytes,
        objects: latest.app.objects,
        by_worktree: Object.entries(latest.app.by_worktree)
          .map(([worktree, s]) => ({ worktree, ...s, database_bytes: null }))
          .toSorted((a, b) => b.bytes - a.bytes || (a.worktree < b.worktree ? -1 : 1)),
      },
      index: latest.index,
      trend: snaps.map((s) => ({ date: s.date, agent_bytes: s.agent.bytes, app_bytes: s.app.bytes, index_bytes: s.index.bytes })),
      warnings,
    };
  }
}

