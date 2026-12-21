/**
 * Session location in the index: precedence (an OTel tag always wins over the session log),
 * stability under any batching, persistence across rebuilds and lost logs, bounded lookups, and
 * the repo/worktree filters and groupings of the read tools. Synthetic records and a table locator.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { SessionDetailSchema, SessionSummarySchema, sessionDetailKey, zeroTotals, type TokenTotals } from "@devstation/contracts";
import { Indexer } from "../src/indexer.ts";
import { createReadPathModule } from "../src/module.ts";
import { getJson } from "../src/store-json.ts";
import { addTotals } from "../src/totals.ts";
import { FixedClock, indexSnapshot, makeDeps, memStore, putAll, quietLog, synthObject, tableLocator, type SynthCall } from "./helpers.ts";

const T0 = Date.parse("2026-12-18T22:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
type Obj = { key: string; body: Uint8Array };
type Table = Parameters<typeof tableLocator>[0];

const SESSIONS = ["s1", "s2", "s3", "s4"] as const;

const locArb = fc.record({
  repo: fc.constantFrom("alpha", "beta", null),
  worktree: fc.constantFrom("alpha", "alpha-feat", "beta-x", null),
  branch: fc.constantFrom("main", "feat/x", null),
});

/** Per session and tool: the log's location, or none. */
const tableArb: fc.Arbitrary<Table> = fc
  .tuple(...SESSIONS.flatMap(() => [fc.option(locArb, { nil: undefined }), fc.option(locArb, { nil: undefined })]))
  .map((locs) => {
    const t: Table = {};
    SESSIONS.forEach((s, i) => {
      const c = locs[2 * i];
      const x = locs[2 * i + 1];
      if (c !== undefined) t[`claude-code/${s}`] = c;
      if (x !== undefined) t[`codex/${s}`] = x;
    });
    return t;
  });

/** Calls; a session's OTel worktree tag is fixed per (tool, session) by `tagged`. */
const callsArb = fc.array(
  fc.record({
    tool: fc.constantFrom("claude-code" as const, "codex" as const),
    session: fc.constantFrom(...SESSIONS),
    model: fc.constantFrom("claude-haiku-5-5", "gpt-6.3-astra"),
    offsetMin: fc.integer({ min: 0, max: 26 * 60 }),
    input: fc.integer({ min: 0, max: 50_000 }),
    output: fc.integer({ min: 0, max: 5_000 }),
    cached: fc.integer({ min: 0, max: 50_000 }),
    lagSec: fc.integer({ min: 1, max: 30 }),
  }),
  { minLength: 1, maxLength: 14 },
);

const taggedArb = fc.subarray(SESSIONS.flatMap((s) => [`claude-code/${s}`, `codex/${s}`]));

type Call = Omit<SynthCall, "at" | "worktree"> & { offsetMin: number; lagSec: number };

function objectsOf(calls: readonly Call[], tagged: readonly string[]): Obj[] {
  return calls.map((c, i) => {
    const at = T0 + c.offsetMin * MIN;
    const writeAt = at + c.lagSec * 1000;
    const call: SynthCall = { ...c, at, worktree: tagged.includes(`${c.tool}/${c.session}`) ? `otel-${c.session}` : null };
    return synthObject([call], writeAt, `logs_${writeAt.toString(16)}_${i.toString().padStart(3, "0")}`);
  });
}

function indexer(store: ReturnType<typeof memStore>, clock: FixedClock, table: Table, maxObjectsPerPass?: number): Indexer {
  return new Indexer({ store, clock, log: quietLog, locator: tableLocator(table) }, { settleMs: 0, ...(maxObjectsPerPass === undefined ? {} : { maxObjectsPerPass }) });
}

async function rebuilt(objs: readonly Obj[], table: Table, clock: FixedClock): Promise<Record<string, unknown>> {
  const store = memStore(clock);
  await putAll(store, objs);
  await indexer(store, clock, table).rebuild();
  return indexSnapshot(store);
}

async function summaries(store: ReturnType<typeof memStore>) {
  const out = [];
  for (const o of await store.list("index/agent/")) {
    const s = await getJson(store, o.key, SessionSummarySchema);
    if (s !== null) out.push(s);
  }
  return out;
}

describe("session location (properties)", () => {
  it("precedence: the OTel tag always wins, the log fills the gaps, the branch comes from the log", async () => {
    await fc.assert(
      fc.property(callsArb, taggedArb, tableArb, async (calls, tagged, table) => {
        const clock = new FixedClock(T0 + 30 * HOUR);
        const store = memStore(clock);
        await putAll(store, objectsOf(calls, tagged));
        await indexer(store, clock, table).indexOnce();
        for (const s of await summaries(store)) {
          const sk = `${s.tool}/${s.session_id}`;
          const log = table[sk] ?? null;
          const tag = tagged.includes(sk) ? `otel-${s.session_id}` : null;
          expect(s.worktree).toBe(tag ?? log?.worktree ?? null);
          expect(s.repo).toBe(log?.repo ?? null);
          expect(s.branch).toBe(log?.branch ?? null);
          expect(s.location_source).toBe(tag !== null ? "otel" : log === null ? null : s.tool === "claude-code" ? "claude-code-log" : "codex-log");
        }
      }),
      { numRuns: 50 },
    );
  });

  it("resolution is stable under any batching and pass size: incremental equals rebuild (details, summaries, rollups)", async () => {
    await fc.assert(
      fc.property(
        callsArb,
        taggedArb,
        tableArb,
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 3 }),
        async (calls, tagged, table, cuts, perPass) => {
          const objs = objectsOf(calls, tagged);
          // Key order (the settle window covers late arrivals; indexer.test.ts tests those).
          const arrival = objs.toSorted((x, y) => (x.key < y.key ? -1 : 1));
          const clock = new FixedClock(T0 + 30 * HOUR);
          const store = memStore(clock);
          const ix = indexer(store, clock, table, perPass);
          let i = 0;
          let b = 0;
          while (i < arrival.length) {
            const n = cuts[b % cuts.length] ?? 1;
            await putAll(store, arrival.slice(i, i + n));
            i += n;
            b += 1;
            await ix.indexOnce();
          }
          for (let k = 0; k < objs.length; k++) await ix.indexOnce();
          expect(await indexSnapshot(store)).toEqual(await rebuilt(objs, table, clock));
        },
      ),
      { numRuns: 40 },
    );
  });

  it("repo and worktree groupings add up to the token_spend totals, and agent_insights agrees per key", async () => {
    await fc.assert(
      fc.property(callsArb, taggedArb, tableArb, fc.integer({ min: 0, max: 20 * 60 }), fc.integer({ min: 1, max: 30 * 60 }), async (calls, tagged, table, fromMin, lenMin) => {
        const clock = new FixedClock(T0 + 30 * HOUR);
        const store = memStore(clock);
        await putAll(store, objectsOf(calls, tagged));
        const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 }, locator: tableLocator(table) });
        await rp.indexOnce();
        const w = { from: new Date(T0 + fromMin * MIN).toISOString(), to: new Date(T0 + (fromMin + lenMin) * MIN).toISOString() };
        const total = (await rp.spend({ group_by: "tool", ...w })).totals;
        for (const group_by of ["repo", "worktree"] as const) {
          const spend = await rp.spend({ group_by, ...w });
          expect(spend.totals).toEqual(total);
          expect(spend.rows.reduce<TokenTotals>((t, r) => addTotals(t, r), zeroTotals())).toEqual(total);
          const ins = await rp.insights({ group_by, ...w, limit: 200 });
          const byKey = new Map(ins.rows.map((r) => [r.key, r.totals]));
          for (const r of spend.rows) {
            if (r.requests > 0) expect(byKey.get(r.key)).toMatchObject({ requests: r.requests, input_tokens: r.input_tokens, cost_usd: r.cost_usd });
          }
          // Filtering by each key keeps exactly that row.
          for (const r of spend.rows) {
            if (r.key === "(none)") continue;
            const one = await rp.spend({ group_by: "tool", ...w, [group_by]: r.key });
            expect(one.totals).toEqual(addTotals(zeroTotals(), r));
          }
        }
      }),
      { numRuns: 30 },
    );
  });

  it("a set of repos filters to the union of each repo's results: list, insights and spend, whose totals add up", async () => {
    const repoSetArb = fc.subarray(["alpha", "beta", "gamma"], { minLength: 1 });
    await fc.assert(
      fc.property(callsArb, taggedArb, tableArb, repoSetArb, fc.integer({ min: 0, max: 20 * 60 }), fc.integer({ min: 1, max: 30 * 60 }), async (calls, tagged, table, repos, fromMin, lenMin) => {
        const clock = new FixedClock(T0 + 30 * HOUR);
        const store = memStore(clock);
        await putAll(store, objectsOf(calls, tagged));
        const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 }, locator: tableLocator(table) });
        await rp.indexOnce();
        const w = { from: new Date(T0 + fromMin * MIN).toISOString(), to: new Date(T0 + (fromMin + lenMin) * MIN).toISOString() };
        const ids = (out: Awaited<ReturnType<typeof rp.list>>): string[] => out.items.map((i) => ("tool" in i ? `${i.tool}/${i.session_id}` : "")).toSorted();
        const each = await Promise.all(
          repos.map(async (repo) => ({
            list: ids(await rp.list({ kind: "agent", repo, ...w, limit: 200 })),
            spend: (await rp.spend({ group_by: "tool", repo, ...w })).totals,
            insights: await rp.insights({ group_by: "tool", repo, ...w }),
          })),
        );
        expect(ids(await rp.list({ kind: "agent", repo: repos, ...w, limit: 200 }))).toEqual(each.flatMap((e) => e.list).toSorted());
        const spend = await rp.spend({ group_by: "repo", repo: repos, ...w });
        expect(spend.totals).toEqual(each.reduce<TokenTotals>((t, e) => addTotals(t, e.spend), zeroTotals()));
        expect(spend.rows.map((r) => r.key).every((k) => repos.includes(k))).toBe(true);
        const ins = await rp.insights({ group_by: "tool", repo: repos, ...w });
        expect(ins.overall.sessions).toBe(each.reduce((n, e) => n + e.insights.overall.sessions, 0));
        expect(ins.overall.totals).toEqual(each.reduce<TokenTotals>((t, e) => addTotals(t, e.insights.overall.totals), zeroTotals()));
        // A one-element list is the same filter as the plain name.
        const [first] = repos;
        if (first !== undefined) expect(await rp.spend({ group_by: "tool", repo: [first], ...w })).toEqual(await rp.spend({ group_by: "tool", repo: first, ...w }));
      }),
      { numRuns: 30 },
    );
  });
});

describe("session location (examples)", () => {
  const S = "77777777-0000-4000-8000-000000000001";
  const call = (at: number, worktree: string | null = null): SynthCall => ({ tool: "claude-code", session: S, model: "m", at, input: 10, output: 1, cached: 0, worktree });
  const obj = (at: number, name: string, worktree: string | null = null): Obj => synthObject([call(at, worktree)], at + 1000, name);

  it("looks up only when new records arrive; a log that appears later is picked up and the rollups move with it", async () => {
    const clock = new FixedClock(T0 + 2 * HOUR);
    const store = memStore(clock);
    const table: Table = {};
    const locator = tableLocator(table);
    const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 }, locator });
    await putAll(store, [obj(T0, "logs_a")]);
    await rp.indexOnce();
    expect(locator.lookups).toHaveLength(1);
    await rp.indexOnce();
    await rp.indexOnce();
    expect(locator.lookups).toHaveLength(1); // no new records: no retry
    expect((await rp.spend({ group_by: "repo", from: new Date(T0 - HOUR).toISOString() })).rows.map((r) => r.key)).toEqual(["(none)"]);

    table[`claude-code/${S}`] = { repo: "alpha", worktree: "alpha-feat", branch: "feat/x" };
    await putAll(store, [obj(T0 + 10 * MIN, "logs_b")]);
    await rp.indexOnce();
    expect(locator.lookups).toHaveLength(2);
    const spend = await rp.spend({ group_by: "repo", from: new Date(T0 - HOUR).toISOString() });
    expect(spend.rows.map((r) => [r.key, r.requests])).toEqual([["alpha", 2]]);
    const list = await rp.list({ kind: "agent", repo: "alpha", from: new Date(T0 - HOUR).toISOString() });
    expect(list.items.map((i) => ("branch" in i ? [i.repo, i.worktree, i.branch, i.location_source] : null))).toEqual([["alpha", "alpha-feat", "feat/x", "claude-code-log"]]);
    expect((await rp.list({ kind: "agent", repo: "beta", from: new Date(T0 - HOUR).toISOString() })).items).toEqual([]);
    const got = await rp.get({ kind: "agent", id: S });
    expect(got.view === "summary" ? got.session : null).toMatchObject({ repo: "alpha", worktree: "alpha-feat", branch: "feat/x" });
    // Once found, no further lookups.
    await putAll(store, [obj(T0 + 20 * MIN, "logs_c")]);
    await rp.indexOnce();
    expect(locator.lookups).toHaveLength(2);
  });

  it("a rebuild keeps a location whose log is gone, and is safe to repeat", async () => {
    const clock = new FixedClock(T0 + 2 * HOUR);
    const store = memStore(clock);
    await putAll(store, [obj(T0, "logs_a")]);
    await indexer(store, clock, { [`claude-code/${S}`]: { repo: "alpha", worktree: "alpha", branch: "main" } }).indexOnce();
    const first = await indexSnapshot(store);
    const gone = indexer(store, clock, {});
    await gone.rebuild();
    expect(await indexSnapshot(store)).toEqual(first);
    await gone.rebuild();
    expect(await indexSnapshot(store)).toEqual(first);
    const d = await getJson(store, sessionDetailKey("claude-code", S), SessionDetailSchema);
    expect(d?.location).toEqual({ repo: "alpha", worktree: "alpha", branch: "main", source: "claude-code-log" });
  });

  it("an OTel-tagged session still gets its branch and repo from the log; the tag names the worktree", async () => {
    const clock = new FixedClock(T0 + 2 * HOUR);
    const store = memStore(clock);
    await putAll(store, [obj(T0, "logs_a", "alpha-feat-1a2b")]);
    await indexer(store, clock, { [`claude-code/${S}`]: { repo: "alpha", worktree: "alpha-feat", branch: "feat/x" } }).indexOnce();
    const [s] = await summaries(store);
    expect(s).toMatchObject({ worktree: "alpha-feat-1a2b", repo: "alpha", branch: "feat/x", location_source: "otel" });
  });

  it("telemetry_list refuses `repo` for kind app", async () => {
    const clock = new FixedClock(T0);
    const rp = createReadPathModule(makeDeps(memStore(clock), clock));
    await expect(rp.list({ kind: "app", repo: "alpha" })).rejects.toThrow(/repo/);
  });
});
