/**
 * Storage panel from a bucket listing (DESIGN.md "Overview screen", storage panel). The mock
 * computes it from the objects it holds, so the figures are direct sums by construction and
 * the UI test can compare what is rendered against an independent listing.
 */
import { UNASSIGNED_WORKTREE, type StoragePanel } from "@devstation/contracts";

export interface SizedObject {
  key: string;
  size: number;
}

export interface StorageOptions {
  takenAt: string;
  /** Database size per worktree id; missing means unknown (null). */
  databaseBytes: Record<string, number | null>;
  /** Earlier daily points; today's point is appended from the listing. */
  trend: StoragePanel["trend"];
  /** Warn above this many bytes (config `warnings.bucket_gb`). */
  warnBytes?: number;
}

function group(objects: readonly SizedObject[], prefix: string): Map<string, { bytes: number; objects: number }> {
  const out = new Map<string, { bytes: number; objects: number }>();
  for (const o of objects) {
    if (!o.key.startsWith(prefix)) continue;
    const seg = o.key.slice(prefix.length).split("/")[0] ?? "";
    const row = out.get(seg) ?? { bytes: 0, objects: 0 };
    row.bytes += o.size;
    row.objects += 1;
    out.set(seg, row);
  }
  return out;
}

function total(objects: readonly SizedObject[], prefix: string): { bytes: number; objects: number } {
  const inPrefix = objects.filter((o) => o.key.startsWith(prefix));
  return { bytes: inPrefix.reduce((n, o) => n + o.size, 0), objects: inPrefix.length };
}

/** Net agent bytes per day between the first and last trend point; null with one day. */
function growthPerDay(trend: StoragePanel["trend"]): number | null {
  const a = trend[0];
  const b = trend.at(-1);
  if (a === undefined || b === undefined) return null;
  const days = (Date.parse(b.date) - Date.parse(a.date)) / 86_400_000;
  return days > 0 ? Math.round((b.agent_bytes - a.agent_bytes) / days) : null;
}

const bySizeThenName = (a: { bytes: number; name: string }, b: { bytes: number; name: string }): number =>
  b.bytes - a.bytes || a.name.localeCompare(b.name);

/** Earliest `YYYY/MM/DD` in the keys under `prefix`, as a date. */
function oldestDay(objects: readonly SizedObject[], prefix: string): string | null {
  const days = objects.flatMap((o) => {
    const m = o.key.startsWith(prefix) ? /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(o.key) : null;
    return m === null ? [] : [`${m[1]}-${m[2]}-${m[3]}`];
  });
  return days.toSorted()[0] ?? null;
}

export function storagePanelFromObjects(objects: readonly SizedObject[], opts: StorageOptions): StoragePanel {
  const agent = total(objects, "agent/");
  const app = total(objects, "app/");
  const index = total(objects, "index/");
  const all = total(objects, "");

  const byTool = [...group(objects, "agent/")]
    .map(([tool, s]) => ({ tool, name: tool, ...s }))
    .toSorted(bySizeThenName)
    .map(({ tool, bytes, objects: n }) => ({
      tool,
      bytes,
      objects: n,
      by_signal: [...group(objects, `agent/${tool}/`)].map(([signal, x]) => ({ signal, ...x })).toSorted((a, b) => a.signal.localeCompare(b.signal)),
      oldest_day: oldestDay(objects, `agent/${tool}/`),
      growth_bytes_per_day: null,
    }));

  const wt = group(objects, "app/");
  if (!wt.has(UNASSIGNED_WORKTREE)) wt.set(UNASSIGNED_WORKTREE, { bytes: 0, objects: 0 });
  const byWorktree = [...wt]
    .map(([worktree, s]) => ({ worktree, name: worktree, ...s }))
    .toSorted(bySizeThenName)
    .map(({ worktree, bytes, objects: n }) => ({ worktree, bytes, objects: n, database_bytes: opts.databaseBytes[worktree] ?? null }));

  const today = opts.takenAt.slice(0, 10);
  const trend = [
    ...opts.trend.filter((t) => t.date !== today),
    { date: today, agent_bytes: agent.bytes, app_bytes: app.bytes, index_bytes: index.bytes },
  ];

  const warnings: StoragePanel["warnings"] = [];
  if (opts.warnBytes !== undefined && all.bytes > opts.warnBytes) {
    warnings.push({ code: "bucket_size", level: "warning", message: "The telemetry bucket is over its size warning", link: "/" });
  }

  return {
    taken_at: opts.takenAt,
    total_bytes: all.bytes,
    agent: { ...agent, by_tool: byTool, oldest_day: oldestDay(objects, "agent/"), growth_bytes_per_day: growthPerDay(trend) },
    app: { ...app, by_worktree: byWorktree },
    index,
    trend,
    warnings,
  };
}
