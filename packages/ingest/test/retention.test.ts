import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, defaultConfig, hourPartition, sessionSummaryKey, spendRollupKey, CHECKPOINT_KEY } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { expiredKeys, keyDay, lifecycleMatches, lifecycleRules, sweep } from "../src/retention.ts";

const DAY = 86_400_000;

describe("lifecycleRules", () => {
  it("has the DESIGN.md retention table from config", () => {
    const c = ConfigSchema.parse({ retention: { agent_days: 30, index_days: 40, app_days: 7 } });
    expect(lifecycleRules(c)).toEqual([
      { id: "devstation-agent", prefix: "agent/", expiration_days: 30 },
      { id: "devstation-index", prefix: "index/", expiration_days: 40 },
      { id: "devstation-app", prefix: "app/", expiration_days: 7 },
    ]);
  });

  it("matches a read-back regardless of order and rejects any difference", () => {
    const rules = lifecycleRules(defaultConfig());
    expect(lifecycleMatches(rules, rules.toReversed())).toBe(true);
    expect(lifecycleMatches(rules, rules.slice(1))).toBe(false);
    expect(lifecycleMatches(rules, rules.map((r) => ({ ...r, expiration_days: r.expiration_days + 1 })))).toBe(false);
  });
});

describe("keyDay", () => {
  it("reads the UTC day from raw and index keys, and null for undated keys", () => {
    const at = new Date("2026-03-04T05:06:07Z");
    const day = Date.UTC(2026, 2, 4);
    expect(keyDay(`agent/codex/logs/${hourPartition(at)}/x.json.gz`)).toBe(day);
    expect(keyDay(`app/wt1/api/traces/${hourPartition(at)}/x.json.gz`)).toBe(day);
    expect(keyDay(sessionSummaryKey(at, "claude-code", "s1"))).toBe(day);
    expect(keyDay(spendRollupKey(at))).toBe(day);
    expect(keyDay(CHECKPOINT_KEY)).toBeNull();
    expect(keyDay("app/2026/api/logs/x.json.gz")).toBeNull();
  });
});

describe("expiredKeys", () => {
  const rules = lifecycleRules(ConfigSchema.parse({ retention: { agent_days: 10, index_days: 10, app_days: 3 } }));

  it("property: deletes a key exactly when its whole day is older than the rule's days", async () => {
    const now = Date.UTC(2026, 11, 17, 12);
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 40 * 24 }), fc.constantFrom("agent/codex/logs/", "app/wt1/api/logs/", "index/agent/"), (hoursAgo, prefix) => {
        const at = new Date(now - hoursAgo * 3_600_000);
        const key = prefix.startsWith("index/") ? sessionSummaryKey(at, "codex", "s") : `${prefix}${hourPartition(at)}/f.json.gz`;
        const days = prefix.startsWith("app/") ? 3 : 10;
        const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
        const expected = dayStart + (days + 1) * DAY <= now;
        expect(expiredKeys([key], rules, new Date(now))).toEqual(expected ? [key] : []);
        // Never deletes anything younger than the rule.
        if (now - at.getTime() < days * DAY) expect(expected).toBe(false);
      }),
    );
  });

  it("never touches keys outside the rules or without a date", () => {
    const now = new Date("2030-01-01T00:00:00Z");
    expect(expiredKeys([CHECKPOINT_KEY, "unrouted/2020/01/01/00/x.json.gz", "other/2020/01/01/x"], rules, now)).toEqual([]);
  });
});

describe("sweep", () => {
  it("deletes expired objects through the StoreClient and reports the count", async () => {
    const store = new MemoryStore();
    const now = new Date("2026-12-17T12:00:00Z");
    const old = new Date(now.getTime() - 20 * DAY);
    await store.put(`agent/claude-code/logs/${hourPartition(old)}/a.json.gz`, "x");
    await store.put(`app/wt1/api/logs/${hourPartition(old)}/b.json.gz`, "x");
    await store.put(`app/wt1/api/logs/${hourPartition(now)}/c.json.gz`, "x");
    await store.put(CHECKPOINT_KEY, "{}");
    const rules = lifecycleRules(defaultConfig());
    expect(await sweep(store, rules, now)).toBe(1);
    expect((await store.list("")).map((o) => o.key)).toEqual([
      `agent/claude-code/logs/${hourPartition(old)}/a.json.gz`,
      `app/wt1/api/logs/${hourPartition(now)}/c.json.gz`,
      CHECKPOINT_KEY,
    ]);
  });
});
