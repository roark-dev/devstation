import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  CHECKPOINT_KEY,
  CheckpointSchema,
  SessionDetailSchema,
  SessionSummarySchema,
  SpendRollupSchema,
  sessionDetailKey,
  sessionSummaryKey,
  spendRollupKey,
  type StoreClient,
} from "@devstation/contracts";
import { expectedCounts, fixtureObjects } from "@devstation/contracts/fixtures";
import { Indexer } from "../src/indexer.ts";
import { getJson } from "../src/store-json.ts";
import { Crash, CrashingStore, FixedClock, indexSnapshot, memStore, putAll, quietLog, synthObject, tableLocator, type SynthCall } from "./helpers.ts";

const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const SETTLE = 60_000;
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const CODEX_SESSION = "01a2875c-bfa6-7751-859e-61812950c835";

function example(file: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "..", "contracts", "examples", file), "utf8"));
}

function fixtures() {
  return fixtureObjects({ at: WRITE_AT });
}

function newIndexer(store: StoreClient, clock: FixedClock, maxObjectsPerPass?: number): Indexer {
  return new Indexer({ store, clock, log: quietLog }, { settleMs: SETTLE, ...(maxObjectsPerPass === undefined ? {} : { maxObjectsPerPass }) });
}

/** Rebuilds from scratch over a copy of the raw objects. */
async function rebuildSnapshot(objs: readonly { key: string; body: Uint8Array }[], clock: FixedClock): Promise<Record<string, unknown>> {
  const store = memStore(clock);
  await putAll(store, objs);
  await newIndexer(store, clock).rebuild();
  return indexSnapshot(store);
}

async function sessionTotals(store: StoreClient) {
  const s = await getJson(store, sessionSummaryKey(new Date("2026-12-18T04:14:57Z"), "claude-code", CLAUDE_SESSION), SessionSummarySchema);
  return s?.totals;
}

describe("indexer over the recorded fixtures", () => {
  it("builds the Claude Code and Codex session summaries and the day's rollup", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    clock.advance(SETTLE);
    const res = await newIndexer(store, clock).indexOnce();
    expect(res.objects_read).toBeGreaterThan(0);

    const e = expectedCounts() as { "claude-code": { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number } };
    const claude = await getJson(store, sessionSummaryKey(new Date("2026-12-18T04:14:57Z"), "claude-code", CLAUDE_SESSION), SessionSummarySchema);
    expect(claude).not.toBeNull();
    expect(claude?.worktree).toBe("fixture-main-e205");
    expect(claude?.repo).toBe("fixture");
    expect(claude?.service_name).toBe("claude-code");
    expect(claude?.prompt_count).toBe(1);
    expect(claude?.tool_call_count).toBe(1);
    expect(claude?.error_count).toBe(0);
    expect(claude?.totals).toEqual({
      requests: 2,
      input_tokens: e["claude-code"].input_tokens,
      output_tokens: e["claude-code"].output_tokens,
      cache_read_tokens: e["claude-code"].cache_read_tokens,
      cache_write_tokens: e["claude-code"].cache_creation_tokens,
      reasoning_tokens: 0,
      tool_tokens: 0,
      cost_usd: e["claude-code"].cost_usd,
    });
    // The detail's entries: the logs and traces objects that hold this session, sorted.
    const detail = await getJson(store, sessionDetailKey("claude-code", CLAUDE_SESSION), SessionDetailSchema);
    const keys = detail?.entries.map((x) => x.k) ?? [];
    expect(keys.length).toBeGreaterThan(1);
    expect(keys).toEqual(keys.toSorted());
    expect(keys.some((k) => k.includes("/traces/"))).toBe(true);
    expect(claude?.entry_count).toBe(detail?.entries.length);

    const codexKeys = (await store.list("index/agent/")).map((o) => o.key).filter((k) => k.includes("/codex/"));
    expect(codexKeys).toHaveLength(1);
    expect(codexKeys[0]).toContain(CODEX_SESSION);

    const rollup = await getJson(store, spendRollupKey(new Date("2026-12-18T00:00:00Z")), SpendRollupSchema);
    expect(rollup?.rows.map((r) => [r.tool, r.session_id, r.cost_source])).toEqual([
      ["claude-code", CLAUDE_SESSION, "reported"],
      ["codex", CODEX_SESSION, "computed"],
    ]);
    const cp = await getJson(store, CHECKPOINT_KEY, CheckpointSchema);
    expect(Object.keys(cp?.prefixes ?? {}).length).toBeGreaterThan(0);
  });

  it("the day's rollup equals the contract example examples/spend-rollup.json (except updated_at)", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    clock.advance(SETTLE);
    await newIndexer(store, clock).indexOnce();
    const rollup = await getJson(store, spendRollupKey(new Date("2026-12-18T00:00:00Z")), SpendRollupSchema);
    expect({ ...rollup, updated_at: null }).toEqual({ ...SpendRollupSchema.parse(example("spend-rollup.json")), updated_at: null });
  });

  it("the session summary and detail equal the contract examples (except updated_at)", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    clock.advance(SETTLE);
    const locator = tableLocator({ [`claude-code/${CLAUDE_SESSION}`]: { repo: "fixture", worktree: "fixture-main", branch: "main" } });
    await new Indexer({ store, clock, log: quietLog, locator }, { settleMs: SETTLE }).indexOnce();
    const summary = await getJson(store, sessionSummaryKey(new Date("2026-12-18T04:14:58Z"), "claude-code", CLAUDE_SESSION), SessionSummarySchema);
    const detail = await getJson(store, sessionDetailKey("claude-code", CLAUDE_SESSION), SessionDetailSchema);
    expect({ ...summary, updated_at: null }).toEqual({ ...SessionSummarySchema.parse(example("session-summary.json")), updated_at: null });
    expect({ ...detail, updated_at: null }).toEqual({ ...SessionDetailSchema.parse(example("session-detail.json")), updated_at: null });
  });

  it("re-indexing, a lost checkpoint and a rebuild never double count", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    clock.advance(SETTLE);
    const ix = newIndexer(store, clock);
    await ix.indexOnce();
    const first = await indexSnapshot(store);
    await ix.indexOnce();
    expect(await indexSnapshot(store)).toEqual(first);
    await store.delete([CHECKPOINT_KEY]);
    await newIndexer(store, clock).indexOnce();
    expect(await indexSnapshot(store)).toEqual(first);
    await newIndexer(store, clock).rebuild();
    expect(await indexSnapshot(store)).toEqual(first);
  });

  it("rebuildIndex reproduces the same index objects (M4) and removes stale ones", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    clock.advance(SETTLE);
    await newIndexer(store, clock).indexOnce();
    const incremental = await indexSnapshot(store);
    await store.put("index/agent/2026/01/01/codex/ghost.json", "{}");
    const res = await newIndexer(store, clock).rebuild();
    expect(res.sessions_written).toBe(2);
    expect(res.rollups_written).toBe(1);
    expect(await indexSnapshot(store)).toEqual(incremental);
  });

  it("an object not yet settled is re-read next pass, then passed by the checkpoint", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    await putAll(store, fixtures());
    const ix = newIndexer(store, clock);
    const a = await ix.indexOnce();
    const b = await ix.indexOnce();
    expect(b.objects_read).toBe(a.objects_read);
    clock.advance(SETTLE);
    await ix.indexOnce();
    expect((await ix.indexOnce()).objects_read).toBe(0);
    expect((await sessionTotals(store))?.requests).toBe(2);
  });

  it("catches up after the daemon was down for hours (lists from the checkpoint's hour, not just two hours)", async () => {
    const clock = new FixedClock("2026-12-18T05:00:00Z");
    const store = memStore(clock);
    const t0 = Date.parse("2026-12-18T05:00:00Z");
    const call = (h: number): SynthCall => ({ tool: "claude-code", session: "s-long", model: "m", at: t0 + h * 3_600_000, input: 1, output: 1, cached: 0, worktree: "wt" });
    await putAll(store, [synthObject([call(0)], t0 + 1000, "logs_a")]);
    clock.advance(SETTLE * 2);
    const ix = newIndexer(store, clock);
    await ix.indexOnce();
    for (const h of [1, 2, 3, 5]) await putAll(store, [synthObject([call(h)], t0 + h * 3_600_000 + 1000, `logs_h${h}`)]);
    clock.set(t0 + 6 * 3_600_000);
    expect((await ix.indexOnce()).objects_read).toBe(4);
    const s = await getJson(store, sessionSummaryKey(new Date(t0), "claude-code", "s-long"), SessionSummarySchema);
    expect(s?.totals.requests).toBe(5);
  });

  it("moves a summary when an earlier record arrives for the session (key is by start day)", async () => {
    const clock = new FixedClock("2026-12-19T01:00:00Z");
    const store = memStore(clock);
    const day2 = Date.parse("2026-12-19T00:30:00Z");
    const day1 = Date.parse("2026-12-18T23:50:00Z");
    await putAll(store, [synthObject([moveCall(day2)], day2 + 1000, "logs_b")]);
    clock.advance(SETTLE);
    const ix = newIndexer(store, clock);
    await ix.indexOnce();
    expect((await store.list("index/agent/2026/12/19/")).length).toBe(1);
    // A late traces/logs batch carrying an earlier event of the same session.
    await putAll(store, [synthObject([moveCall(day1)], day2 + 2000, "logs_c")]);
    clock.advance(SETTLE);
    await ix.indexOnce();
    expect((await store.list("index/agent/2026/12/19/")).length).toBe(0);
    const keys = (await store.list("index/agent/")).map((o) => o.key);
    expect(keys).toEqual([sessionSummaryKey(new Date(day1), "codex", "s-move")]);
    expect(await indexSnapshot(store)).toEqual(await rebuildSnapshot([synthObject([moveCall(day2)], day2 + 1000, "logs_b"), synthObject([moveCall(day1)], day2 + 2000, "logs_c")], clock));
  });
});

// ---------------------------------------------------------------- properties

function moveCall(at: number): SynthCall {
  return { tool: "codex", session: "s-move", model: "gpt-6.3-astra", at, input: 10, output: 1, cached: 0, worktree: null };
}

const T0 = Date.parse("2026-12-18T22:00:00Z");

/** Random synthetic objects: several sessions, models and tools, spanning midnight UTC. */
const objectsArb = fc
  .array(
    fc.record({
      tool: fc.constantFrom("claude-code" as const, "codex" as const),
      session: fc.constantFrom("s1", "s2", "s3"),
      model: fc.constantFrom("claude-haiku-5-5", "gpt-6.3-astra", "other-model"),
      offsetMin: fc.integer({ min: 0, max: 240 }),
      input: fc.integer({ min: 0, max: 50_000 }),
      output: fc.integer({ min: 0, max: 5_000 }),
      cached: fc.integer({ min: 0, max: 50_000 }),
      worktree: fc.constantFrom("wt-a", "wt-b", null),
      prompt: fc.option(fc.constant("hello"), { nil: undefined }),
      failedTool: fc.option(fc.constant(true), { nil: undefined }),
      lagSec: fc.integer({ min: 1, max: 30 }),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map((calls) =>
    calls.map((c, i) => {
      const at = T0 + c.offsetMin * 60_000;
      const writeAt = at + c.lagSec * 1000;
      const call: SynthCall = { ...c, at };
      return synthObject([call], writeAt, `logs_${writeAt.toString(16)}_${i.toString().padStart(3, "0")}`);
    }),
  );

describe("indexing invariants (property tests)", () => {
  it("incremental indexing equals rebuildIndex for any batching of key-ordered arrivals and any clock steps", async () => {
    await fc.assert(
      fc.property(objectsArb, fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 12 }), fc.array(fc.integer({ min: 0, max: 3 * SETTLE }), { maxLength: 12 }), async (objs, cuts, steps) => {
        const clock = new FixedClock(T0);
        const store = memStore(clock);
        const ix = newIndexer(store, clock);
        const sorted = objs.toSorted((a, b) => (a.key < b.key ? -1 : 1));
        let i = 0;
        let b = 0;
        while (i < sorted.length) {
          const n = cuts[b % cuts.length] ?? 1;
          await putAll(store, sorted.slice(i, i + n));
          i += n;
          clock.advance(steps[b % Math.max(1, steps.length)] ?? 0);
          await ix.indexOnce();
          b += 1;
        }
        clock.advance(SETTLE);
        await ix.indexOnce();
        expect(await indexSnapshot(store)).toEqual(await rebuildSnapshot(objs, clock));
      }),
      { numRuns: 60 },
    );
  });

  it("any arrival order inside the settle window, in any batching, equals rebuildIndex", async () => {
    await fc.assert(
      fc.property(
        objectsArb.chain((objs) => fc.tuple(fc.constant(objs), fc.shuffledSubarray(objs, { minLength: objs.length, maxLength: objs.length }))),
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 }),
        async ([objs, order], cuts) => {
          const clock = new FixedClock(T0);
          const store = memStore(clock);
          const ix = newIndexer(store, clock);
          let i = 0;
          let b = 0;
          while (i < order.length) {
            const n = cuts[b % cuts.length] ?? 1;
            await putAll(store, order.slice(i, i + n));
            i += n;
            clock.advance(Math.floor(SETTLE / 20));
            await ix.indexOnce();
            b += 1;
          }
          clock.advance(SETTLE);
          await ix.indexOnce();
          expect(await indexSnapshot(store)).toEqual(await rebuildSnapshot(objs, clock));
        },
      ),
      { numRuns: 60 },
    );
  });

  it("a crash at any write, then a restart from the checkpoint, never double counts (failure test)", async () => {
    await fc.assert(
      fc.property(objectsArb, fc.integer({ min: 0, max: 40 }), fc.integer({ min: 1, max: 4 }), async (objs, crashAt, passes) => {
        const clock = new FixedClock(T0 + 6 * 3_600_000);
        const inner = memStore(clock);
        const sorted = objs.toSorted((a, b) => (a.key < b.key ? -1 : 1));
        const per = Math.ceil(sorted.length / passes);
        const crashing = new CrashingStore(inner, crashAt);
        const doomed = newIndexer(crashing, clock);
        let crashed = false;
        for (let p = 0; p < passes && !crashed; p++) {
          await putAll(inner, sorted.slice(p * per, (p + 1) * per));
          clock.advance(SETTLE);
          try {
            await doomed.indexOnce();
          } catch (err) {
            if (!(err instanceof Crash)) throw err;
            crashed = true;
          }
        }
        // Restart: a fresh process (no in-memory state) on the same bucket, all objects present.
        await putAll(inner, sorted);
        clock.advance(SETTLE);
        const restarted = newIndexer(inner, clock);
        await restarted.indexOnce();
        await restarted.indexOnce();
        expect(await indexSnapshot(inner)).toEqual(await rebuildSnapshot(objs, clock));
      }),
      { numRuns: 80 },
    );
  });

  it("spend rollup totals equal the sum of the session summaries' totals", async () => {
    await fc.assert(
      fc.property(objectsArb, async (objs) => {
        const clock = new FixedClock(T0 + 6 * 3_600_000);
        const store = memStore(clock);
        await putAll(store, objs);
        await newIndexer(store, clock).rebuild();
        const snap = await indexSnapshot(store);
        let fromRollups = 0;
        let fromSummaries = 0;
        let reqR = 0;
        let reqS = 0;
        for (const [k, v] of Object.entries(snap)) {
          if (k.startsWith("index/spend/")) {
            for (const r of SpendRollupSchema.omit({ updated_at: true }).parse(v).rows) {
              fromRollups += r.input_tokens + r.output_tokens + r.cache_read_tokens;
              reqR += r.requests;
            }
          } else if (k.startsWith("index/agent/")) {
            const s = SessionSummarySchema.omit({ updated_at: true }).parse(v);
            fromSummaries += s.totals.input_tokens + s.totals.output_tokens + s.totals.cache_read_tokens;
            reqS += s.totals.requests;
          }
        }
        expect(fromRollups).toBe(fromSummaries);
        expect(reqR).toBe(reqS);
        expect(reqS).toBe(objs.length);
      }),
      { numRuns: 50 },
    );
  });
});
