/** Property tests: responses never exceed the cap; spend totals equal the sum of normalized rows. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, parseRawKey, zeroTotals, type TokenTotals } from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { decodeObject } from "../src/decode.ts";
import { cappedResult } from "../src/mcp.ts";
import { createReadPathModule } from "../src/module.ts";
import { tokenRow } from "../src/normalize.ts";
import { addTotals, totalsOfRow } from "../src/totals.ts";
import { FixedClock, makeDeps, memStore, putAll, synthObject, type SynthCall } from "./helpers.ts";

const T0 = Date.parse("2026-12-18T20:00:00Z");
const NOW = T0 + 8 * 3_600_000;

const callArb = fc.record({
  tool: fc.constantFrom("claude-code" as const, "codex" as const),
  session: fc.constantFrom("a", "b", "c", "d"),
  model: fc.constantFrom("claude-haiku-5-5", "gpt-6.3-astra", "gpt-6-luna", "mystery"),
  offsetMin: fc.integer({ min: 0, max: 300 }),
  input: fc.integer({ min: 0, max: 100_000 }),
  output: fc.integer({ min: 0, max: 10_000 }),
  cached: fc.integer({ min: 0, max: 100_000 }),
  worktree: fc.constantFrom("wt-a", "wt-b", null),
  prompt: fc.option(fc.string({ minLength: 0, maxLength: 6000 }), { nil: undefined }),
  failedTool: fc.option(fc.constant(true), { nil: undefined }),
});

const objectsArb = fc.array(callArb, { minLength: 1, maxLength: 25 }).map((calls) =>
  calls.map((c, i) => {
    const at = T0 + c.offsetMin * 60_000;
    const call: SynthCall = { ...c, at };
    return { call, obj: synthObject([call], at + 5_000, `logs_${(at + 5_000).toString(16)}_${i.toString().padStart(3, "0")}`) };
  }),
);

function bytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v));
}

async function moduleWith(objs: readonly { key: string; body: Uint8Array }[], cap: number) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, objs);
  await putAll(store, fixtureObjects({ at: new Date(T0), sources: ["app"] }));
  const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({ mcp: { response_cap_bytes: cap } })), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return rp;
}

describe("response cap (property)", () => {
  it("no tool output exceeds mcp.response_cap_bytes, whatever the data and the cap", async () => {
    await fc.assert(
      fc.property(objectsArb, fc.integer({ min: 8_192, max: 60_000 }), async (items, cap) => {
        const rp = await moduleWith(items.map((i) => i.obj), cap);
        const window = { from: new Date(T0 - 3_600_000).toISOString(), to: new Date(NOW).toISOString() };
        const outputs: unknown[] = [
          await rp.list({ kind: "agent", ...window }),
          await rp.list({ kind: "app", ...window }),
          await rp.search({ kind: "agent", query: "a", ...window }),
          await rp.search({ kind: "app", query: "fixture", ...window }),
          await rp.spend({ group_by: "session", ...window }),
          await rp.spend({ group_by: "day", ...window }),
          await rp.insights({ group_by: "session", ...window }),
          await rp.insights({ group_by: "day", ...window }),
        ];
        const session = items[0]?.call.session ?? "a";
        for (const view of ["summary", "timeline", "raw"] as const) {
          let cursor: string | undefined;
          for (let page = 0; page < 500; page++) {
            const out = await rp.get({ kind: "agent", id: session, view, ...(cursor === undefined ? {} : { cursor }) });
            outputs.push(out);
            if (out.view === "summary" || out.next_cursor === null) break;
            cursor = out.next_cursor;
          }
        }
        for (const o of outputs) expect(bytes(o)).toBeLessThanOrEqual(cap);
      }),
      { numRuns: 40 },
    );
  });

  it("an MCP tool result (structured content plus its JSON text) never exceeds the cap", async () => {
    await fc.assert(
      fc.property(objectsArb, fc.integer({ min: 8_192, max: 60_000 }), async (items, cap) => {
        const rp = await moduleWith(items.map((i) => i.obj), cap);
        const window = { from: new Date(T0 - 3_600_000).toISOString(), to: new Date(NOW).toISOString() };
        const session = items[0]?.call.session ?? "a";
        const results = [
          await cappedResult(cap, (c) => rp.queries.list({ kind: "agent", ...window }, c)),
          await cappedResult(cap, (c) => rp.queries.get({ kind: "agent", id: session, view: "timeline" }, c)),
          await cappedResult(cap, (c) => rp.queries.get({ kind: "agent", id: session, view: "raw" }, c)),
          await cappedResult(cap, (c) => rp.queries.search({ kind: "agent", query: "e", ...window }, c)),
          await cappedResult(cap, (c) => rp.queries.spend({ group_by: "session", ...window }, c)),
          await cappedResult(cap, (c) => rp.queries.get({ kind: "agent", id: session, view: "summary" }, c)),
          await cappedResult(cap, (c) => rp.queries.insights({ group_by: "session", ...window }, c)),
        ];
        for (const r of results) {
          expect(r.isError ?? false).toBe(false);
          expect(bytes(r) + 256).toBeLessThanOrEqual(cap);
        }
      }),
      { numRuns: 30 },
    );
  });
});

describe("spend totals (property)", () => {
  it("token_spend totals equal the sum of the normalized rows, for every group_by", async () => {
    await fc.assert(
      fc.property(objectsArb, fc.constantFrom("session" as const, "tool" as const, "model" as const, "worktree" as const, "day" as const), async (items, groupBy) => {
        const rp = await moduleWith(items.map((i) => i.obj), 50 * 1024);
        let expected: TokenTotals = zeroTotals();
        for (const { obj } of items) {
          const k = parseRawKey(obj.key);
          if (k?.kind !== "agent") continue;
          for (const rec of decodeObject(obj.body).records) {
            const row = tokenRow(k.tool, rec, obj.key);
            if (row !== null) expected = addTotals(expected, totalsOfRow(row));
          }
        }
        const out = await rp.spend({ group_by: groupBy, from: new Date(T0).toISOString(), to: new Date(NOW).toISOString() });
        expect(out.totals).toEqual(expected);
        const rowSum = out.rows.reduce((t, r) => addTotals(t, r), zeroTotals());
        expect(rowSum).toEqual(expected);
        expect(expected.requests).toBe(items.length);
      }),
      { numRuns: 50 },
    );
  });
});
