/**
 * One-off agent telemetry purge (`agentPurgePlan` / `purgeAgent`): deletes `agent/` raw objects by
 * key date like the retention sweeper. MemoryStore only.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AGENT_TOOLS, AgentPurgeInputSchema } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { agentPurgePlan, keyDay, purgeAgent } from "../src/index.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-21T12:00:00Z");

/** `YYYY/MM/DD/HH` of the day `days` before NOW (hour 10). */
function ago(days: number): string {
  const d = new Date(NOW.getTime() - days * DAY);
  return `${d.toISOString().slice(0, 10).replaceAll("-", "/")}/10`;
}

describe("agent telemetry purge", () => {
  it("previews per tool/signal area, deletes exactly that, keeps index, app and undated objects", async () => {
    const store = new MemoryStore("b", () => NOW);
    await store.put(`agent/claude-code/logs/${ago(40)}/a.json.gz`, "x".repeat(10));
    await store.put(`agent/claude-code/traces/${ago(31)}/b.json.gz`, "x".repeat(20));
    await store.put(`agent/claude-code/logs/${ago(30)}/c.json.gz`, "x".repeat(5)); // ended 29.5 days ago: kept
    await store.put(`agent/codex/logs/${ago(90)}/d.json.gz`, "x".repeat(7));
    await store.put(`app/wt1/api/logs/${ago(90)}/e.json.gz`, "x");
    await store.put(`index/spend/${ago(90).slice(0, 10)}.json`, "x");
    await store.put("index/checkpoint.json", "x");

    const plan = await agentPurgePlan(store, { older_than_days: 30 }, NOW);
    expect(plan.preview).toEqual({
      listed_at: NOW.toISOString(),
      older_than_days: 30,
      tool: null,
      keep_from: "2026-11-21",
      areas: [
        { area: "agent/claude-code/traces", objects: 1, bytes: 20 },
        { area: "agent/claude-code/logs", objects: 1, bytes: 10 },
        { area: "agent/codex/logs", objects: 1, bytes: 7 },
      ],
      total: { objects: 3, bytes: 37 },
    });
    const codexOnly = await agentPurgePlan(store, { older_than_days: 30, tool: "codex" }, NOW);
    expect(codexOnly.preview.total).toEqual({ objects: 1, bytes: 7 });

    const deleted = await purgeAgent(store, { older_than_days: 30 }, NOW);
    expect(deleted).toEqual(plan.preview);
    expect((await store.list("")).map((o) => o.key).toSorted()).toEqual(
      [`agent/claude-code/logs/${ago(30)}/c.json.gz`, `app/wt1/api/logs/${ago(90)}/e.json.gz`, `index/spend/${ago(90).slice(0, 10)}.json`, "index/checkpoint.json"].toSorted(),
    );
  });

  it("refuses fewer than 1 day", () => {
    expect(AgentPurgeInputSchema.safeParse({ older_than_days: 0 }).success).toBe(false);
    expect(AgentPurgeInputSchema.safeParse({ older_than_days: 0.5 }).success).toBe(false);
    expect(AgentPurgeInputSchema.safeParse({ older_than_days: 1 }).success).toBe(true);
  });

  it("property: after purge(X) no agent object of the tool is older than X days, every newer object and every other object survives, and the preview counts what purge deletes", async () => {
    const prefixes = ["agent/claude-code/logs", "agent/claude-code/traces", "agent/codex/logs", "agent/codex/metrics", "app/wt1/api/logs", "index/agent"];
    await fc.assert(
      fc.property(
        fc.array(fc.record({ p: fc.constantFrom(...prefixes), age: fc.integer({ min: 0, max: 400 }), size: fc.integer({ min: 0, max: 50 }) }), { maxLength: 40 }),
        fc.integer({ min: 1, max: 400 }),
        fc.option(fc.constantFrom(...AGENT_TOOLS), { nil: undefined }),
        async (objs, days, tool) => {
          const store = new MemoryStore("b", () => NOW);
          for (const [i, o] of objs.entries()) await store.put(`${o.p}/${ago(o.age)}/${i}.json.gz`, "x".repeat(o.size));
          const input = tool === undefined ? { older_than_days: days } : { older_than_days: days, tool };
          const before = await store.list("");
          const plan = await agentPurgePlan(store, input, NOW);
          const deleted = await purgeAgent(store, input, NOW);
          const after = new Set((await store.list("")).map((o) => o.key));
          const gone = before.filter((o) => !after.has(o.key));
          const inScope = (k: string): boolean => k.startsWith(tool === undefined ? "agent/" : `agent/${tool}/`);
          /** Older than X days: the key's whole day ended at least X days ago. */
          const old = (k: string): boolean => (keyDay(k) ?? Infinity) + DAY <= NOW.getTime() - days * DAY;
          for (const o of before) expect(after.has(o.key)).toBe(!(inScope(o.key) && old(o.key)));
          expect(plan.preview.total).toEqual({ objects: gone.length, bytes: gone.reduce((n, o) => n + o.size, 0) });
          expect(deleted).toEqual(plan.preview);
        },
      ),
      { numRuns: 80 },
    );
  });
});
