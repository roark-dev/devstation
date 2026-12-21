/**
 * MCP fixes and insights (2026-12-21): exact windows, compact summaries, trace attribution of
 * Codex spans, position paging, error kinds, search cursor, input validation, and the insights
 * aggregates. Synthetic records only (no real session data).
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  AgentInsightsOutputSchema,
  CHECKPOINT_KEY,
  ConfigSchema,
  MIN_RESPONSE_CAP_BYTES,
  TelemetryGetOutputSchema,
  TelemetryListOutputSchema,
  TelemetrySearchOutputSchema,
  TokenSpendOutputSchema,
  parseRawKey,
  zeroTotals,
  type TimelineEntry,
  type TokenTotals,
} from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { decodeObject } from "../src/decode.ts";
import { cappedResult } from "../src/mcp.ts";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { tokenRow } from "../src/normalize.ts";
import { IndexOutdatedError } from "../src/store-json.ts";
import { addTotals, totalsOfRow } from "../src/totals.ts";
import { FixedClock, claudeEvent, claudeRequest, indexSnapshot, logsObject, makeDeps, memStore, putAll, synthObject, tracesObject, type SynthCall } from "./helpers.ts";

type Obj = { key: string; body: Uint8Array };
const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-18T22:00:00Z");
const NOW = T0 + 8 * HOUR;

async function readPath(objs: readonly Obj[], now = NOW, cap?: number): Promise<{ rp: ReadPath; store: ReturnType<typeof memStore>; clock: FixedClock }> {
  const clock = new FixedClock(now);
  const store = memStore(clock);
  await putAll(store, objs);
  const config = ConfigSchema.parse(cap === undefined ? {} : { mcp: { response_cap_bytes: cap } });
  const rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return { rp, store, clock };
}

/** Token totals of the model-call records whose time is in [from, to], straight from the raw objects. */
function expectedTotals(objs: readonly Obj[], from: number, to: number, keep: (session: string, tool: string) => boolean = () => true): TokenTotals {
  let t = zeroTotals();
  for (const o of objs) {
    const k = parseRawKey(o.key);
    if (k?.kind !== "agent") continue;
    for (const rec of decodeObject(o.body).records) {
      const row = tokenRow(k.tool, rec, o.key);
      if (row === null) continue;
      const at = Date.parse(row.at);
      if (at < from || at > to || !keep(row.session_id, row.tool)) continue;
      t = addTotals(t, totalsOfRow(row));
    }
  }
  return t;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const callArb = fc.record({
  tool: fc.constantFrom("claude-code" as const, "codex" as const),
  session: fc.constantFrom("a", "b", "c"),
  model: fc.constantFrom("claude-haiku-5-5", "gpt-6.3-astra", "mystery"),
  offsetMin: fc.integer({ min: 0, max: 300 }),
  input: fc.integer({ min: 0, max: 100_000 }),
  output: fc.integer({ min: 0, max: 10_000 }),
  cached: fc.integer({ min: 0, max: 100_000 }),
  worktree: fc.constantFrom("wt-a", "wt-b", null),
  prompt: fc.option(fc.constant("hello"), { nil: undefined }),
  failedTool: fc.option(fc.constant(true), { nil: undefined }),
});

const objectsArb = fc.array(callArb, { minLength: 1, maxLength: 20 }).map((calls) =>
  calls.map((c, i) => {
    const at = T0 + c.offsetMin * MIN + i;
    const call: SynthCall = { ...c, at };
    return synthObject([call], at + 5_000, `logs_${(at + 5_000).toString(16)}_${i.toString().padStart(3, "0")}`);
  }),
);

/** A window inside [T0 - 1h, T0 + 6h], any length, ends at any millisecond. */
const windowArb = fc.tuple(fc.integer({ min: -HOUR, max: 6 * HOUR }), fc.integer({ min: 0, max: 7 * HOUR })).map(([a, len]) => ({ from: T0 + a, to: T0 + a + len }));

// ---------------------------------------------------------------- bug 1 and bug 8: exact windows

describe("exact windows (token_spend, telemetry_list)", () => {
  it("token_spend applies `to` and `from` exactly: a window before the first request is empty", async () => {
    const s = "11111111-0000-4000-8000-000000000001";
    const objs = [logsObject("claude-code", [claudeRequest(s, T0 + 23 * MIN), claudeRequest(s, T0 + 50 * MIN)], T0 + 51 * MIN, "logs_a")];
    const { rp } = await readPath(objs);
    const before = TokenSpendOutputSchema.parse(await rp.spend({ group_by: "session", from: iso(T0 - 22 * HOUR), to: iso(T0 + 10 * MIN) }));
    expect(before.rows).toEqual([]);
    expect(before.totals.requests).toBe(0);
    expect(before.to).toBe(iso(T0 + 10 * MIN));
    const half = await rp.spend({ group_by: "session", from: iso(T0 + 30 * MIN), to: iso(T0 + 2 * HOUR) });
    expect(half.totals.requests).toBe(1);
    expect(half.from).toBe(iso(T0 + 30 * MIN));
    // Inclusive at both ends.
    expect((await rp.spend({ from: iso(T0 + 23 * MIN), to: iso(T0 + 23 * MIN) })).totals.requests).toBe(1);
  });

  it("property: token_spend totals equal the raw rows in any window, for every group_by", async () => {
    await fc.assert(
      fc.property(objectsArb, windowArb, fc.constantFrom("session" as const, "tool" as const, "model" as const, "worktree" as const, "day" as const), async (objs, w, groupBy) => {
        const { rp } = await readPath(objs);
        const out = await rp.spend({ group_by: groupBy, from: iso(w.from), to: iso(w.to) });
        const expected = expectedTotals(objs, w.from, w.to);
        expect(out.totals).toEqual(expected);
        expect(out.rows.reduce<TokenTotals>((t, r) => addTotals(t, r), zeroTotals())).toEqual(expected);
      }),
      { numRuns: 60 },
    );
  });

  it("property: telemetry_list window totals equal the raw rows in the window, are at most the lifetime totals, and sum to token_spend", async () => {
    await fc.assert(
      fc.property(objectsArb, windowArb, async (objs, w) => {
        const { rp } = await readPath(objs);
        const out = TelemetryListOutputSchema.parse(await rp.list({ kind: "agent", from: iso(w.from), to: iso(w.to), limit: 200 }));
        if (out.kind !== "agent") throw new Error("expected agent");
        let sum = zeroTotals();
        for (const item of out.items) {
          expect(item.window.totals).toEqual(expectedTotals(objs, w.from, w.to, (sid, tool) => sid === item.session_id && tool === item.tool));
          for (const k of ["requests", "input_tokens", "output_tokens", "cache_read_tokens", "cost_usd"] as const) expect(item.window.totals[k]).toBeLessThanOrEqual(item.totals[k]);
          expect(item.window.prompt_count).toBeLessThanOrEqual(item.prompt_count);
          sum = addTotals(sum, item.window.totals);
        }
        expect(sum).toEqual((await rp.spend({ from: iso(w.from), to: iso(w.to) })).totals);
      }),
      { numRuns: 50 },
    );
  });
});

// ---------------------------------------------------------------- bug 7: inputs

describe("input validation", () => {
  it("rejects from > to on every windowed tool, tool on kind app, and applies service on kind agent", async () => {
    const { rp } = await readPath(fixtureObjects({ at: new Date(T0) }), T0 + HOUR);
    const inverted = { from: iso(T0), to: iso(T0 - HOUR) };
    await expect(rp.list({ kind: "agent", ...inverted })).rejects.toThrow(/`from` is after `to`/);
    await expect(rp.search({ kind: "agent", query: "x", ...inverted })).rejects.toThrow(/`from` is after `to`/);
    await expect(rp.spend({ ...inverted })).rejects.toThrow(/`from` is after `to`/);
    await expect(rp.insights({ ...inverted })).rejects.toThrow(/`from` is after `to`/);
    await expect(rp.list({ kind: "app", tool: "codex" })).rejects.toThrow(/kind `agent` only/);
    const codex = await rp.list({ kind: "agent", service: "codex_exec" });
    expect(codex.items.map((i) => ("tool" in i ? i.tool : null))).toEqual(["codex"]);
    expect((await rp.list({ kind: "agent", service: "nope" })).items).toEqual([]);
  });
});

// ---------------------------------------------------------------- bug 2: compact summary

describe("compact session summary", () => {
  it("a 600-object session summary stays a few KB, with the key count and a truncated flag", async () => {
    const s = "22222222-0000-4000-8000-000000000002";
    const objs = Array.from({ length: 600 }, (_, i) =>
      logsObject("claude-code", [claudeRequest(s, T0 + i * 20_000, { promptId: `p${i % 40}`, source: i % 3 === 0 ? "agent:builtin:Explore" : "repl_main_thread" })], T0 + i * 20_000 + 1000, `logs_${i.toString().padStart(4, "0")}`),
    );
    const { rp } = await readPath(objs);
    const out = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id: s }));
    if (out.view !== "summary" || out.session === null) throw new Error("expected summary");
    const bytes = Buffer.byteLength(JSON.stringify(out));
    expect(bytes).toBeLessThan(8_000);
    expect(out.session.raw_keys).toHaveLength(20);
    expect(out.session.raw_keys_total).toBe(600);
    expect(out.session.raw_keys_truncated).toBe(true);
    expect(out.session.turns.count).toBe(40);
    expect(out.session.turns.top).toHaveLength(10);
    expect(out.session.totals.requests).toBe(600);
  });
});

// ---------------------------------------------------------------- bug 3: trace attribution

describe("records without a session id are attached by trace id", () => {
  const conv = "019b0000-0000-7000-8000-00000000c0de";
  const trace = "ab".repeat(16);
  const other = "cd".repeat(16);
  const orphan = (i: number, t = trace, wait?: number) => ({
    name: wait === undefined ? "append_items" : "handle_responses",
    start: T0 + i * 1000,
    end: T0 + i * 1000 + 50,
    traceId: t,
    spanId: (i + 1).toString(16).padStart(16, "0"),
    ...(wait === undefined ? {} : { attrs: { "codex.response.receive_wait_ms": wait } }),
  });
  const objs = (): Obj[] => [
    // Children end (and are exported) before the span that names the conversation.
    tracesObject("codex", [orphan(1), orphan(2, trace, 300), orphan(3, other)], T0 + 5_000, "traces_0001"),
    tracesObject("codex", [{ name: "run_turn", start: T0, end: T0 + 9_000, traceId: trace, spanId: "00000000000000ff", attrs: { "conversation.id": conv, "turn.id": "turn-1" } }], T0 + 10_000, "traces_0002"),
    tracesObject("codex", [orphan(11, trace, 200), orphan(12)], T0 + 15_000, "traces_0003"),
    logsObject("codex", [{ at: T0 + 4_000, attrs: { "conversation.id": conv, "event.name": "codex.user_prompt", prompt: "hi" } }], T0 + 16_000, "logs_0001"),
  ];

  it("attaches orphan spans before and after the attributed span; other traces stay out", async () => {
    const { rp } = await readPath(objs());
    const raw = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id: conv, view: "raw" }));
    if (raw.view !== "raw") throw new Error("expected raw");
    expect(raw.records).toHaveLength(6); // run_turn, 4 orphans of `trace`, the prompt
    const sum = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id: conv }));
    if (sum.view !== "summary" || sum.session === null) throw new Error("expected summary");
    expect(sum.session.insights.latency.time_ms.receive_wait).toBe(500);
    expect(sum.session.raw_keys_total).toBe(4);
  });

  it("incremental indexing, one object per pass, equals a rebuild", async () => {
    const clock = new FixedClock(NOW);
    const store = memStore(clock);
    const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 } });
    for (const o of objs()) {
      await putAll(store, [o]);
      await rp.indexOnce();
    }
    const tl = async (): Promise<TimelineEntry[]> => {
      const out = await rp.get({ kind: "agent", id: conv, view: "timeline" });
      if (out.view !== "timeline") throw new Error("expected timeline");
      return out.entries;
    };
    const incremental = await tl();
    expect(incremental).toHaveLength(6);
    await rp.rebuildIndex();
    expect(await tl()).toEqual(incremental);
  });

  it("property: any batching of the arrivals gives the same index (details, summaries, rollups, trace map) as a rebuild", async () => {
    const all = objs();
    const clock0 = new FixedClock(NOW);
    const ref = memStore(clock0);
    await putAll(ref, all);
    await createReadPathModule(makeDeps(ref, clock0), { indexer: { settleMs: 0 } }).rebuildIndex();
    const expected = await indexSnapshot(ref);
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 4 }), async (cuts) => {
        const clock = new FixedClock(NOW);
        const store = memStore(clock);
        const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 } });
        let i = 0;
        for (let b = 0; i < all.length; b++) {
          const n = cuts[b % cuts.length] ?? 1;
          await putAll(store, all.slice(i, i + n));
          i += n;
          await rp.indexOnce();
        }
        expect(await indexSnapshot(store)).toEqual(expected);
      }),
      { numRuns: 30 },
    );
  });
});

// ---------------------------------------------------------------- bug 4: paging

describe("timeline and raw paging", () => {
  const s = "44444444-0000-4000-8000-000000000004";
  /** 120 logs objects plus 40 traces objects with long-running spans, interleaved in time. */
  const bigSession = (): Obj[] => [
    ...Array.from({ length: 120 }, (_, i) =>
      logsObject("claude-code", [claudeRequest(s, T0 + i * 30_000), claudeEvent(s, T0 + i * 30_000 + 5, "tool_result", { tool_name: "Bash", success: "true", duration_ms: 12 })], T0 + i * 30_000 + 2_000, `logs_${i.toString().padStart(4, "0")}`),
    ),
    ...Array.from({ length: 40 }, (_, i) =>
      tracesObject(
        "claude-code",
        [{ name: "claude_code.interaction", start: T0 + i * 90_000 - (i % 4 === 0 ? 20 * MIN : 0), end: T0 + i * 90_000 + 1000, traceId: "ef".repeat(16), spanId: (i + 1).toString(16).padStart(16, "0"), attrs: { "session.id": s } }],
        T0 + i * 90_000 + 3_000,
        `traces_${i.toString().padStart(4, "0")}`,
      ),
    ),
  ];

  async function pages(rp: ReadPath, view: "timeline" | "raw", cap: number): Promise<{ items: unknown[]; calls: number }> {
    const items: unknown[] = [];
    let cursor: string | undefined;
    for (let calls = 1; calls < 5_000; calls++) {
      const out = await rp.queries.get({ kind: "agent", id: s, view, ...(cursor === undefined ? {} : { cursor }) }, cap);
      expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(cap);
      if (out.view === "summary") throw new Error("expected a page");
      items.push(...(out.view === "timeline" ? out.entries : out.records));
      if (out.next_cursor === null) return { items, calls };
      cursor = out.next_cursor;
    }
    throw new Error("cursor did not end");
  }

  it("property: any page size returns every record exactly once, in time order", async () => {
    const { rp } = await readPath(bigSession());
    const all = (await pages(rp, "timeline", 1_000_000)).items as TimelineEntry[];
    expect(all).toHaveLength(120 * 2 + 40);
    const times = all.map((e) => e.at);
    expect(times).toEqual(times.toSorted());
    await fc.assert(
      fc.property(fc.integer({ min: 3_000, max: 30_000 }), fc.constantFrom("timeline" as const, "raw" as const), async (cap, view) => {
        const got = (await pages(rp, view, cap)).items;
        if (view === "timeline") expect(got).toEqual(all);
        else expect(got.map((r) => JSON.stringify(r))).toEqual([...new Set(got.map((r) => JSON.stringify(r)))]);
        expect(got).toHaveLength(all.length);
      }),
      { numRuns: 25 },
    );
  });

  it("a page reads the objects around it, not the whole session", async () => {
    const objs = bigSession();
    const { rp } = await readPath(objs);
    const before = { ...rp.queries.recordCacheStats };
    const { calls } = await pages(rp, "timeline", 4_000);
    const after = rp.queries.recordCacheStats;
    const loads = after.loads - before.loads;
    expect(calls).toBeGreaterThan(10);
    // Every object is decoded about once over the whole paging, instead of once per page.
    expect(loads).toBeLessThanOrEqual(objs.length + calls);
    expect(loads).toBeLessThan((objs.length * calls) / 4);
  });
});

// ---------------------------------------------------------------- bug 5, bug 10 and insights A–E

describe("session insights", () => {
  const s = "55555555-0000-4000-8000-000000000005";
  const objs = (): Obj[] => [
    logsObject(
      "claude-code",
      [
        claudeEvent(s, T0, "user_prompt", { prompt: "do it", "prompt.id": "p1" }),
        claudeEvent(s, T0 + 1, "user_prompt", { prompt: "/compact", "prompt.id": "p0", command_name: "compact" }),
        claudeRequest(s, T0 + 100, { source: "repl_main_thread", promptId: "p1", cost: 0.5, input: 100, cacheRead: 900, ttft: 400, extra: { cache_outcome: "hit", cache_creation_5m_tokens: 3, cache_creation_1h_tokens: 7 } }),
        claudeRequest(s, T0 + 200, { source: "agent:builtin:Explore", promptId: "p1", cost: 0.25, ttft: 800 }),
        claudeRequest(s, T0 + 300, { source: "agent_summary", promptId: "p1", cost: 0.125, model: "claude-haiku-5-5" }),
        claudeRequest(s, T0 + 400, { source: "repl_main_thread", promptId: "p2", cost: 2 }),
        claudeEvent(s, T0 + 500, "tool_decision", { tool_name: "Bash", decision: "reject", source: "hook", "prompt.id": "p1" }),
        claudeEvent(s, T0 + 600, "tool_result", { tool_name: "Bash", success: "false", duration_ms: 30, "prompt.id": "p1" }),
        claudeEvent(s, T0 + 700, "tool_result", { tool_name: "Read", success: "true", duration_ms: 5, "prompt.id": "p1" }),
        claudeEvent(s, T0 + 800, "api_error", { model: "claude-opus-5-5", attempt: 1, "prompt.id": "p2" }),
        claudeEvent(s, T0 + 900, "api_retries_exhausted", { total_attempts: 11, total_retry_duration_ms: 266_000, "prompt.id": "p2" }),
        claudeEvent(s, T0 + 950, "internal_error", { error_name: "Error" }),
        claudeEvent(s, T0 + 990, "compaction", { trigger: "auto", pre_tokens: "150000", post_tokens: "50000", duration_ms: "60000" }),
        claudeEvent(s, T0 + 995, "subagent_completed", { agent_type: "Explore", total_tokens: 1234, total_tool_uses: 3, duration_ms: 4000 }),
      ],
      T0 + 5_000,
      "logs_0001",
    ),
    tracesObject(
      "claude-code",
      [
        { name: "claude_code.tool.blocked_on_user", start: T0 + 450, end: T0 + 2_450, traceId: "aa".repeat(16), spanId: "0000000000000001", attrs: { "session.id": s, tool_name: "Bash" } },
        { name: "claude_code.llm_request", start: T0 + 100, end: T0 + 900, traceId: "aa".repeat(16), spanId: "0000000000000002", attrs: { "session.id": s, stop_reason: "max_tokens" } },
      ],
      T0 + 6_000,
      "traces_0001",
    ),
  ];

  it("counts every error kind, splits cost main/subagent/side, and reports cache, latency, quality and turns", async () => {
    const { rp } = await readPath(objs());
    const out = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id: s }));
    if (out.view !== "summary" || out.session === null) throw new Error("expected summary");
    const v = out.session;
    // Bug 10: /compact is a command, not a prompt.
    expect([v.prompt_count, v.command_count]).toEqual([1, 1]);
    // Bug 5: errors by kind.
    expect(v.insights.quality.errors).toEqual({ api_error: 1, api_retries_exhausted: 1, internal_error: 1, tool_failure: 1, tool_rejected: 1 });
    expect(v.error_count).toBe(5);
    expect(v.insights.quality.retries_exhausted_attempts).toBe(11);
    expect(v.insights.quality.retries_exhausted_ms).toBe(266_000);
    expect(v.insights.quality.max_tokens_stops).toBe(1);
    expect(v.insights.quality.compactions).toEqual({ count: 1, auto: 1, manual: 0, pre_tokens: 150_000, post_tokens: 50_000, duration_ms: 60_000 });
    expect(v.insights.quality.tools.find((t) => t.tool === "Bash")).toEqual({ tool: "Bash", calls: 1, failures: 1, rejections: 1, failure_rate: 1 });
    expect(v.insights.quality.tool_failure_rate).toBe(0.5);
    // A: cost split.
    expect(v.insights.cost_split.main.cost_usd).toBe(2.5);
    expect(v.insights.cost_split.subagent.cost_usd).toBe(0.25);
    expect(v.insights.cost_split.side.cost_usd).toBe(0.125);
    expect(v.insights.top_sources[0]).toMatchObject({ source: "repl_main_thread", category: "main", requests: 2 });
    expect(v.insights.subagents.by_type).toEqual([{ type: "Explore", count: 1, total_tokens: 1234, tool_uses: 3, duration_ms: 4000 }]);
    // Subagent tokens by type, from the `agent:*` query sources.
    expect(v.insights.subagents.tokens_by_type).toEqual([{ type: "Explore", requests: 1, input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.25 }]);
    // C: cache.
    expect(v.insights.cache).toMatchObject({ read_tokens: 900, write_5m_tokens: 3, write_1h_tokens: 7, outcomes: { hit: 1 } });
    expect(v.insights.cache.hit_rate).toBeCloseTo(900 / (130 + 900), 4);
    // D: latency.
    expect(v.insights.latency.ttft_ms).toMatchObject({ count: 2, max: 800, mean: 600 });
    expect(v.insights.latency.ttft_ms.p50).toBeGreaterThanOrEqual(400);
    expect(v.insights.latency.ttft_ms.p50).toBeLessThanOrEqual(440);
    expect(v.insights.latency.time_ms).toMatchObject({ api: 4000, tool: 35, blocked_on_user: 2000 });
    expect(v.insights.latency.slowest_tools[0]).toMatchObject({ tool: "Bash", total_ms: 30 });
    // B: turns, costliest first.
    expect(v.turn_count).toBe(3);
    expect(v.turns.top.map((t) => [t.turn_id, t.totals.cost_usd])).toEqual([
      ["p2", 2],
      ["p1", 0.875],
      ["(none)", 0],
      ["p0", 0],
    ]);
    expect(v.turns.top.find((t) => t.turn_id === "p1")).toMatchObject({ prompts: 1, tool_calls: 2, errors: 2 });
  });

  it("a session with many tools, sources, models and turns still answers within the smallest cap, through MCP", async () => {
    const recs = Array.from({ length: 300 }, (_, i) => [
      claudeRequest(s, T0 + i * 1000, { source: `agent:custom:type-${i % 30}`, model: `model-${i % 25}`, promptId: `turn-${i}`, ttft: i, extra: { cache_outcome: `outcome-${i % 12}`, cache_miss_cause: `cause-${i % 12}` } }),
      claudeEvent(s, T0 + i * 1000 + 1, "tool_result", { tool_name: `mcp__server__tool_with_a_long_name_${i % 40}`, success: i % 2 === 0 ? "true" : "false", duration_ms: i }),
      claudeEvent(s, T0 + i * 1000 + 2, "subagent_completed", { agent_type: `agent-type-${i % 20}`, total_tokens: i, total_tool_uses: 1, duration_ms: i }),
    ]).flat();
    const { rp } = await readPath([logsObject("claude-code", recs, T0 + 400_000, "logs_big")], NOW, MIN_RESPONSE_CAP_BYTES);
    for (const run of [(c: number) => rp.queries.get({ kind: "agent", id: s }, c), (c: number) => rp.queries.insights({ group_by: "session" }, c)]) {
      const r = await cappedResult(MIN_RESPONSE_CAP_BYTES, run);
      expect(r.isError ?? false).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(MIN_RESPONSE_CAP_BYTES);
    }
  });

  it("agent_insights: overall equals token_spend for the window and the rows add up, for every group_by", async () => {
    const { rp } = await readPath([...objs(), ...fixtureObjects({ at: new Date(T0 + HOUR) })]);
    // A whole day from the rollups plus a partial day from the session details.
    const w = { from: "2026-12-18T00:00:00.000Z", to: iso(NOW) };
    const spend = await rp.spend(w);
    for (const group_by of ["session", "tool", "day", "worktree"] as const) {
      const out = AgentInsightsOutputSchema.parse(await rp.insights({ group_by, ...w }));
      expect(out.overall.totals).toEqual(spend.totals);
      expect(out.rows.reduce<TokenTotals>((t, r) => addTotals(t, r.totals), zeroTotals())).toEqual(spend.totals);
      expect(out.overall.sessions).toBe(3);
    }
    const bySession = await rp.insights({ group_by: "session", ...w });
    expect(bySession.rows[0]).toMatchObject({ key: s, cost_main_usd: 2.5, cost_subagent_usd: 0.25, cost_side_usd: 0.125, tool_rejections: 1, compactions: 1 });
    expect(bySession.overall.turns.count).toBeGreaterThanOrEqual(3);
    expect(bySession.overall.turns.cost_max_usd).toBe(2);
  });

  it("Codex: a tool call nested in a code-mode exec is not counted again", async () => {
    const { rp } = await readPath(fixtureObjects({ at: new Date(T0) }), T0 + HOUR);
    const out = await rp.get({ kind: "agent", id: "01a2875c-bfa6-7751-859e-61812950c835" });
    if (out.view !== "summary" || out.session === null) throw new Error("expected summary");
    expect(out.session.tool_call_count).toBe(1);
    expect(out.session.insights.quality.tools.map((t) => t.tool).toSorted()).toEqual(["exec", "exec_command"]);
  });
});

// ---------------------------------------------------------------- bug 6: search cursor

describe("telemetry_search paging", () => {
  it("property: paging with any limit returns the same matches as one big page, each once", async () => {
    const s = "66666666-0000-4000-8000-000000000006";
    const objs = Array.from({ length: 30 }, (_, i) => logsObject("claude-code", [claudeRequest(s, T0 + i * MIN), claudeRequest(s, T0 + i * MIN + 1), claudeEvent(s, T0 + i * MIN + 2, "user_prompt", { prompt: `needle ${i}` })], T0 + i * MIN + 1000, `logs_${i.toString().padStart(3, "0")}`));
    const { rp } = await readPath(objs);
    const w = { from: iso(T0 - HOUR), to: iso(NOW) };
    const one = TelemetrySearchOutputSchema.parse(await rp.search({ kind: "agent", attributes: { "event.name": "api_request" }, limit: 200, ...w }));
    expect(one.matches).toHaveLength(60);
    expect(one.next_cursor).toBeNull();
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 25 }), async (limit) => {
        const got: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 200; i++) {
          const page = await rp.search({ kind: "agent", attributes: { "event.name": "api_request" }, limit, ...w, ...(cursor === undefined ? {} : { cursor }) });
          expect(page.matches.length).toBeLessThanOrEqual(limit);
          got.push(...page.matches.map((m) => JSON.stringify(m)));
          if (page.next_cursor === null) break;
          expect(page.truncated).toBe(true);
          cursor = page.next_cursor;
        }
        expect(got).toEqual(one.matches.map((m) => JSON.stringify(m)));
      }),
      { numRuns: 15 },
    );
  });

  it("says when the per-call scan cap stopped it, and the cursor continues the scan", async () => {
    const s = "77777777-0000-4000-8000-000000000007";
    const objs = Array.from({ length: 2_010 }, (_, i) => logsObject("claude-code", [claudeEvent(s, T0 + i * 1000, "hook_execution_start", {})], T0 + i * 1000 + 100, `logs_${i.toString().padStart(5, "0")}`));
    objs.push(logsObject("claude-code", [claudeEvent(s, T0, "user_prompt", { prompt: "the needle" })], T0 + 50, "logs_!first"));
    const { rp } = await readPath(objs);
    const w = { from: iso(T0 - HOUR), to: iso(NOW) };
    const first = await rp.search({ kind: "agent", query: "needle", ...w });
    expect(first.matches).toEqual([]);
    expect(first.scan_capped).toBe(true);
    expect(first.scanned_objects).toBe(2_000);
    expect(first.next_cursor).not.toBeNull();
    const second = await rp.search({ kind: "agent", query: "needle", ...w, cursor: first.next_cursor ?? "" });
    expect(second.matches).toHaveLength(1);
    expect(second.scan_capped).toBe(false);
    expect(second.next_cursor).toBeNull();
  });
});

// ---------------------------------------------------------------- index format

describe("an index of an older format", () => {
  it("is not indexed incrementally, reads say to rebuild, and a rebuild fixes it", async () => {
    const { rp, store } = await readPath(fixtureObjects({ at: new Date(T0) }), T0 + HOUR);
    const summaryKey = (await store.list("index/agent/"))[0]?.key ?? "";
    // Simulate a store indexed by the previous release.
    await store.put(CHECKPOINT_KEY, JSON.stringify({ schema_version: 1, updated_at: iso(T0), prefixes: {} }));
    await store.put(summaryKey, JSON.stringify({ schema_version: 1 }));
    expect((await rp.indexOnce()).objects_read).toBe(0);
    const day = { from: "2026-12-18T00:00:00.000Z", to: iso(T0 + HOUR) };
    await expect(rp.list({ kind: "agent", ...day })).rejects.toBeInstanceOf(IndexOutdatedError);
    await expect(rp.list({ kind: "agent", ...day })).rejects.toThrow(/devstation index rebuild/);
    await rp.rebuildIndex();
    expect((await rp.list({ kind: "agent", ...day })).items).toHaveLength(2);
  });
});
