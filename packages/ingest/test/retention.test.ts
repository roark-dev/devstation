import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, defaultConfig, hourPartition, sessionSummaryKey, spendRollupKey, CHECKPOINT_KEY } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { expiredKeys, keyArea, keyDay, lifecycleMatches, lifecycleRules, retentionPreview, sweep } from "../src/retention.ts";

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

describe("retentionPreview (shortening retention)", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");
  const ago = (days: number): string => hourPartition(new Date(NOW.getTime() - days * DAY));

  it("is null unless a bucket retention setting gets shorter", async () => {
    const store = new MemoryStore("b", () => NOW);
    expect(await retentionPreview(store, defaultConfig(), ConfigSchema.parse({ retention: { agent_days: 400, tombstone_days: 1 } }), NOW)).toBeNull();
  });

  it("counts objects and bytes per rule and per area that the shorter rules expire", async () => {
    const store = new MemoryStore("b", () => NOW);
    await store.put(`agent/claude-code/logs/${ago(40)}/a.json.gz`, "x".repeat(100));
    await store.put(`agent/claude-code/traces/${ago(50)}/b.json.gz`, "x".repeat(10));
    await store.put(`agent/codex/logs/${ago(5)}/c.json.gz`, "x".repeat(1000));
    await store.put(`app/wt1/api/traces/${ago(10)}/d.json.gz`, "x".repeat(7));
    await store.put(`index/agent/${ago(40).slice(0, 10)}/claude-code/s1.json`, "x".repeat(3));
    const next = ConfigSchema.parse({ retention: { agent_days: 30, app_days: 7 } });
    const p = await retentionPreview(store, defaultConfig(), next, NOW);
    expect(p).not.toBeNull();
    expect(p?.rules).toEqual([
      { path: "retention.agent_days", prefix: "agent/", from_days: 365, to_days: 30, objects: 2, bytes: 110 },
      { path: "retention.app_days", prefix: "app/", from_days: 14, to_days: 7, objects: 1, bytes: 7 },
    ]);
    expect(p?.areas).toEqual([
      { area: "agent/claude-code/logs", objects: 1, bytes: 100 },
      { area: "agent/claude-code/traces", objects: 1, bytes: 10 },
      { area: "app/wt1/api/traces", objects: 1, bytes: 7 },
    ]);
    expect(p?.total).toEqual({ objects: 3, bytes: 117 });
    expect(p?.listed_at).toBe(NOW.toISOString());
  });

  it("names an area by the key path before its date", () => {
    expect(keyArea(`agent/codex/logs/${ago(1)}/x.json.gz`)).toBe("agent/codex/logs");
    expect(keyArea(spendRollupKey(NOW))).toBe("index/spend");
    expect(keyArea(CHECKPOINT_KEY)).toBe(CHECKPOINT_KEY);
  });

  it("property: the preview counts exactly what the sweeper then deletes under the new rules", async () => {
    const prefixes = ["agent/claude-code/logs", "agent/codex/traces", "app/wt1/api/logs", "index/agent"];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ p: fc.constantFrom(...prefixes), age: fc.integer({ min: 0, max: 400 }), size: fc.integer({ min: 0, max: 50 }) }), { maxLength: 30 }),
        fc.integer({ min: 1, max: 364 }),
        fc.integer({ min: 1, max: 364 }),
        fc.integer({ min: 1, max: 13 }),
        async (objs, agent, index, app) => {
          const store = new MemoryStore("b", () => NOW);
          for (const [i, o] of objs.entries()) await store.put(`${o.p}/${ago(o.age)}/${i}.json.gz`, "x".repeat(o.size));
          const next = ConfigSchema.parse({ retention: { agent_days: agent, index_days: index, app_days: app } });
          const p = await retentionPreview(store, defaultConfig(), next, NOW);
          const before = await store.list("");
          const deleted = await sweep(store, lifecycleRules(next), NOW);
          const after = new Set((await store.list("")).map((o) => o.key));
          const gone = before.filter((o) => !after.has(o.key));
          expect(p?.total).toEqual({ objects: deleted, bytes: gone.reduce((n, o) => n + o.size, 0) });
          expect(p?.areas.reduce((n, a) => n + a.objects, 0)).toBe(deleted);
        },
      ),
      { numRuns: 60 },
    );
  });
});
