/**
 * Codex per-turn stats from the `session_task.turn` span (Codex 0.179): its token events carry no
 * turn id, the turn span does (with the turn's token usage and reasoning effort, and no session id:
 * it joins the session through its trace). Synthetic records following the recorded attribute names.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { zeroTotals, type TokenTotals } from "@devstation/contracts";
import { createReadPathModule } from "../src/module.ts";
import { addTotals } from "../src/totals.ts";
import { FixedClock, logsObject, makeDeps, memStore, putAll, tracesObject, type SynthLog, type SynthSpan } from "./helpers.ts";

const T0 = Date.parse("2026-12-18T22:00:00Z");
const S = "019b2000-0000-7000-8000-000000000001";
const MODEL = "gpt-6.3-astra";
type Obj = { key: string; body: Uint8Array };

interface Call {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

function sse(at: number, c: Call): SynthLog {
  return {
    at,
    attrs: {
      "conversation.id": S,
      "event.name": "codex.sse_event",
      "event.kind": "response.completed",
      model: MODEL,
      input_token_count: c.input + c.cached,
      cached_token_count: c.cached,
      output_token_count: c.output,
      reasoning_token_count: c.reasoning,
      cache_write_token_count: 0,
      tool_token_count: c.input + c.cached + c.output,
    },
  };
}

const hex = (n: number, len: number): string => n.toString(16).padStart(len, "0");

/** The turn span (no session id) and a `run_turn` child that names the session on the same trace. */
function turnSpans(turn: number, start: number, end: number, calls: readonly Call[], effort: string | null): SynthSpan[] {
  const sum = calls.reduce((a, c) => ({ input: a.input + c.input, cached: a.cached + c.cached, output: a.output + c.output, reasoning: a.reasoning + c.reasoning }), { input: 0, cached: 0, output: 0, reasoning: 0 });
  const traceId = hex(turn + 1, 32);
  return [
    {
      name: "session_task.turn",
      start,
      end,
      traceId,
      spanId: hex(turn * 2 + 1, 16),
      attrs: {
        "turn.id": `turn-${turn}`,
        model: MODEL,
        "thread.id": S,
        "codex.turn.token_usage.input_tokens": sum.input + sum.cached,
        "codex.turn.token_usage.cached_input_tokens": sum.cached,
        "codex.turn.token_usage.non_cached_input_tokens": sum.input,
        "codex.turn.token_usage.cache_write_input_tokens": 0,
        "codex.turn.token_usage.output_tokens": sum.output,
        "codex.turn.token_usage.reasoning_output_tokens": sum.reasoning,
        "codex.turn.token_usage.total_tokens": sum.input + sum.cached + sum.output,
        ...(effort === null ? {} : { "codex.turn.reasoning_effort": effort }),
      },
    },
    { name: "run_turn", start: start + 1, end: end - 1, traceId, spanId: hex(turn * 2 + 2, 16), attrs: { "conversation.id": S, "turn.id": `turn-${turn}` } },
  ];
}

interface TurnSpec {
  calls: Call[];
  effort: string | null;
  withSpan: boolean;
}

function objects(turns: readonly TurnSpec[]): Obj[] {
  const out: Obj[] = [];
  turns.forEach((t, i) => {
    const start = T0 + i * 600_000;
    const end = start + 60_000 + t.calls.length * 1000;
    out.push(logsObject("codex", t.calls.map((c, j) => sse(start + 1000 * (j + 1), c)), end + 5000, `logs_${hex(end, 12)}_${i}`));
    if (t.withSpan) out.push(tracesObject("codex", turnSpans(i, start, end, t.calls, t.effort), end + 6000, `traces_${hex(end, 12)}_${i}`));
  });
  return out;
}

async function readPath(objs: readonly Obj[]) {
  const clock = new FixedClock(T0 + 30 * 3_600_000);
  const store = memStore(clock);
  await putAll(store, objs);
  const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0, maxObjectsPerPass: 3 } });
  for (let i = 0; i < objs.length; i++) await rp.indexOnce();
  return rp;
}

const tokensOnly = (t: TokenTotals) => ({ i: t.input_tokens, o: t.output_tokens, r: t.cache_read_tokens, w: t.cache_write_tokens, x: t.reasoning_tokens });

describe("Codex turns from the turn span", () => {
  it("each turn shows its span's tokens, cost, duration and effort; (none) keeps nothing; session totals unchanged", async () => {
    const a: Call = { input: 16_000, cached: 16_000, output: 200, reasoning: 30 };
    const b: Call = { input: 644, cached: 339, output: 92, reasoning: 9 };
    const rp = await readPath(objects([{ calls: [a, b], effort: "xhigh", withSpan: true }, { calls: [b], effort: "low", withSpan: true }]));
    const got = await rp.get({ kind: "agent", id: S });
    if (got.view !== "summary" || got.session === null) throw new Error("expected a summary");
    const v = got.session;
    const t0 = v.turns.top.find((t) => t.turn_id === "turn-0");
    expect(t0).toMatchObject({ tokens_from: "turn_span", effort: "xhigh", duration_ms: 62_000 });
    expect(t0?.totals).toMatchObject({ input_tokens: 16_644, cache_read_tokens: 16_339, output_tokens: 292, reasoning_tokens: 39, requests: 0 });
    expect(t0?.totals.cost_usd).toBeGreaterThan(0);
    expect(v.turns.count).toBe(2);
    const none = v.turns.top.find((t) => t.turn_id === "(none)");
    if (none !== undefined) expect(tokensOnly(none.totals)).toEqual(tokensOnly(zeroTotals()));
    const spend = await rp.spend({ group_by: "session", from: new Date(T0 - 3_600_000).toISOString() });
    expect(v.totals).toEqual(spend.totals);
    expect(v.totals.requests).toBe(3);
  });

  it("without a turn span (older Codex), tokens stay in (none) as before", async () => {
    const rp = await readPath(objects([{ calls: [{ input: 10, cached: 0, output: 1, reasoning: 0 }], effort: null, withSpan: false }]));
    const got = await rp.get({ kind: "agent", id: S });
    if (got.view !== "summary" || got.session === null) throw new Error("expected a summary");
    expect(got.session.turns.top.map((t) => [t.turn_id, t.tokens_from, t.totals.input_tokens])).toEqual([["(none)", "records", 10]]);
  });

  it("property: turn rows add up to the session totals (no double count), session totals equal token_spend, turn cost matches its rows", async () => {
    const callArb = fc.record({ input: fc.integer({ min: 0, max: 20_000 }), cached: fc.integer({ min: 0, max: 20_000 }), output: fc.integer({ min: 0, max: 4_000 }), reasoning: fc.integer({ min: 0, max: 500 }) });
    const turnArb = fc.record({ calls: fc.array(callArb, { minLength: 1, maxLength: 4 }), effort: fc.constantFrom("low", "high", null), withSpan: fc.boolean() });
    await fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 5 }), async (turns) => {
        const rp = await readPath(objects(turns));
        const got = await rp.get({ kind: "agent", id: S });
        if (got.view !== "summary" || got.session === null) throw new Error("expected a summary");
        const v = got.session;
        const spend = await rp.spend({ group_by: "tool", from: new Date(T0 - 3_600_000).toISOString() });
        expect(v.totals).toEqual(spend.totals);
        const sum = v.turns.top.reduce<TokenTotals>((a, t) => addTotals(a, t.totals), zeroTotals());
        expect(tokensOnly(sum)).toEqual(tokensOnly(v.totals));
        expect(sum.cost_usd).toBeCloseTo(v.totals.cost_usd, 6);
        turns.forEach((t, i) => {
          const row = v.turns.top.find((r) => r.turn_id === `turn-${i}`);
          if (!t.withSpan) {
            expect(row).toBeUndefined();
            return;
          }
          expect(row?.tokens_from).toBe("turn_span");
          expect(row?.effort).toBe(t.effort);
        });
        const ins = await rp.insights({ group_by: "tool", from: new Date(T0 - 3_600_000).toISOString() });
        expect(ins.overall.turns.count).toBe(turns.filter((t) => t.withSpan).length);
      }),
      { numRuns: 40 },
    );
  });
});
