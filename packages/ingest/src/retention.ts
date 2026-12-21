/**
 * Retention (DESIGN.md "Retention"): bucket lifecycle rules through the S3 API, and the
 * fallback sweeper that applies the same table when the store's lifecycle cannot be trusted.
 * Keys are date-partitioned, so the sweeper deletes by the day in the key.
 */
import {
  TOP_PREFIXES,
  retentionDecreases,
  type DevstationConfig,
  type LifecycleRule,
  type RetentionPreview,
  type SettingPath,
  type StoreClient,
} from "@devstation/contracts";

const DAY_MS = 86_400_000;

export function lifecycleRules(config: DevstationConfig): LifecycleRule[] {
  const r = config.retention;
  return [
    { id: "devstation-agent", prefix: TOP_PREFIXES.agent, expiration_days: r.agent_days },
    { id: "devstation-index", prefix: TOP_PREFIXES.index, expiration_days: r.index_days },
    { id: "devstation-app", prefix: TOP_PREFIXES.app, expiration_days: r.app_days },
  ];
}

const ruleKey = (r: LifecycleRule): string => `${r.id}\u0000${r.prefix}\u0000${r.expiration_days}`;

/** True when the rules read back from the store are exactly the expected set. */
export function lifecycleMatches(expected: readonly LifecycleRule[], actual: readonly LifecycleRule[]): boolean {
  const a = new Set(actual.map(ruleKey));
  return a.size === expected.length && expected.every((r) => a.has(ruleKey(r)));
}

const DAY_IN_KEY = /\/(\d{4})\/(\d{2})\/(\d{2})(?:\/|\.json$)/;

/** UTC midnight (ms) of the first `/YYYY/MM/DD/` (or `/YYYY/MM/DD.json`) in the key, or null. */
export function keyDay(key: string): number | null {
  const m = DAY_IN_KEY.exec(key);
  if (!m) return null;
  const [, y, mo, d] = m;
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d));
  const check = new Date(t);
  // Reject non-dates such as 2026/13/40 rather than letting Date roll them over.
  if (check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d)) return null;
  return t;
}

/**
 * Keys past their rule: every object in the key's day is at least `expiration_days` old, i.e.
 * the day ended `expiration_days` days ago. Undated keys (such as the checkpoint) are kept.
 */
export function expiredKeys(keys: readonly string[], rules: readonly LifecycleRule[], now: Date): string[] {
  return keys.filter((key) => {
    const day = keyDay(key);
    if (day === null) return false;
    return rules.some((r) => key.startsWith(r.prefix) && day + (r.expiration_days + 1) * DAY_MS <= now.getTime());
  });
}

/** Applies the rule table by listing each rule's prefix; returns the number of deleted objects. */
export async function sweep(store: StoreClient, rules: readonly LifecycleRule[], now: Date): Promise<number> {
  let deleted = 0;
  for (const rule of rules) {
    const keys = expiredKeys((await store.list(rule.prefix)).map((o) => o.key), [rule], now);
    if (keys.length > 0) await store.delete(keys);
    deleted += keys.length;
  }
  return deleted;
}

/** The setting behind each lifecycle rule. */
const RULE_SETTING: Record<string, SettingPath> = {
  "devstation-agent": "retention.agent_days",
  "devstation-index": "retention.index_days",
  "devstation-app": "retention.app_days",
};

/** The key path before its date partition, e.g. `agent/claude-code/logs`; the whole key if undated. */
export function keyArea(key: string): string {
  const parts = key.split("/");
  const i = parts.findIndex((p, n) => n > 0 && /^\d{4}$/.test(p));
  return i < 0 ? key : parts.slice(0, i).join("/");
}

/**
 * What the shorter rules of `next` would delete, from a listing of each shortened rule's prefix:
 * every dated object past its new rule (the sweeper's test). Null when no bucket retention
 * setting gets shorter. The store's own lifecycle scanner expires by object age, so it can lag.
 */
export async function retentionPreview(store: StoreClient, current: DevstationConfig, next: DevstationConfig, now: Date): Promise<RetentionPreview | null> {
  const shorter = new Set(retentionDecreases(current, next));
  if (shorter.size === 0) return null;
  const before = new Map(lifecycleRules(current).map((r) => [r.id, r.expiration_days]));
  const rules: RetentionPreview["rules"] = [];
  const areas = new Map<string, { objects: number; bytes: number }>();
  for (const rule of lifecycleRules(next)) {
    const path = RULE_SETTING[rule.id];
    if (path === undefined || !shorter.has(path)) continue;
    const listed = await store.list(rule.prefix);
    const expired = new Set(expiredKeys(listed.map((o) => o.key), [rule], now));
    let objects = 0;
    let bytes = 0;
    for (const o of listed) {
      if (!expired.has(o.key)) continue;
      objects++;
      bytes += o.size;
      const a = areas.get(keyArea(o.key)) ?? { objects: 0, bytes: 0 };
      areas.set(keyArea(o.key), { objects: a.objects + 1, bytes: a.bytes + o.size });
    }
    rules.push({ path, prefix: rule.prefix, from_days: before.get(rule.id) ?? rule.expiration_days, to_days: rule.expiration_days, objects, bytes });
  }
  return {
    listed_at: now.toISOString(),
    rules,
    areas: [...areas].map(([area, v]) => ({ area, ...v })).toSorted((a, b) => b.bytes - a.bytes || a.area.localeCompare(b.area)),
    total: { objects: rules.reduce((n, r) => n + r.objects, 0), bytes: rules.reduce((n, r) => n + r.bytes, 0) },
  };
}
