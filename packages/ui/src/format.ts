/** Display formatting. Sizes are decimal (KB = 1000 B), matching the GB thresholds in config. */

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(n: number | null): string {
  if (n === null) return "–";
  let v = n;
  let u = 0;
  while (v >= 1000 && u < UNITS.length - 1) {
    v /= 1000;
    u++;
  }
  const unit = UNITS[u] ?? "B";
  if (u === 0) return `${v} ${unit}`;
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${unit}`;
}

/** "4m ago". Times in the future (clock skew) show as "just now". */
export function formatAge(iso: string | null, now: Date): string {
  if (iso === null) return "never";
  const s = Math.floor((now.getTime() - new Date(iso).getTime()) / 1000);
  if (s < 1) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.floor(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function formatUsd(n: number): string {
  return n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** "2026-12-18 04:15:59Z", compact and unambiguous. */
export function formatTime(iso: string | null): string {
  if (iso === null) return "–";
  return new Date(iso).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

/** A ratio as a percentage with one decimal; "–" when unknown. */
export function formatPct(r: number | null): string {
  return r === null ? "–" : `${(r * 100).toFixed(1)}%`;
}
