/** Storage panel and worktree activity (DESIGN.md "Overview screen"). */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, StoragePanelSchema, StorageSnapshotSchema, storageSnapshotKey } from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { createReadPathModule } from "../src/module.ts";
import { getJson } from "../src/store-json.ts";
import { FixedClock, makeDeps, memStore, putAll } from "./helpers.ts";

const WRITE_AT = new Date("2026-12-18T04:00:00Z");

async function setup(now = "2026-12-18T04:30:00Z") {
  const clock = new FixedClock(now);
  const store = memStore(clock);
  await putAll(store, fixtureObjects({ at: WRITE_AT }));
  await putAll(store, fixtureObjects({ at: WRITE_AT, sources: ["app"], appWorktree: null }));
  await store.put("unrouted/2026/12/18/04/x.json.gz", "junk");
  const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 } });
  return { rp, clock, store };
}

function rawBytes(store: ReturnType<typeof memStore>, prefix: string): number {
  let n = 0;
  for (const [k, v] of store.objects) if (k.startsWith(prefix)) n += v.body.byteLength;
  return n;
}

describe("storage accounting", () => {
  it("full accounting splits the bucket into agent by tool, app by worktree (largest first, _unassigned its own row) and index", async () => {
    const { rp, store, clock } = await setup();
    await rp.indexOnce();
    const panel = StoragePanelSchema.parse(await rp.accountStorage({ full: true }));
    expect(panel.taken_at).toBe(clock.now().toISOString());
    expect(panel.agent.bytes).toBe(rawBytes(store, "agent/"));
    expect(panel.agent.by_tool.map((t) => t.tool)).toEqual(["codex", "claude-code"]); // codex traces are larger
    expect(panel.agent.by_tool.find((t) => t.tool === "claude-code")?.bytes).toBe(rawBytes(store, "agent/claude-code/"));
    expect(panel.app.bytes).toBe(rawBytes(store, "app/"));
    expect(panel.app.by_worktree.map((w) => w.worktree).toSorted()).toEqual(["_unassigned", "fixture-main-e205"]);
    expect(panel.app.by_worktree.every((w) => w.database_bytes === null)).toBe(true);
    expect(panel.index.objects).toBeGreaterThanOrEqual(3);
    expect(panel.total_bytes).toBe(panel.agent.bytes + panel.app.bytes + panel.index.bytes + "junk".length);
    expect(panel.trend).toEqual([{ date: "2026-12-18", agent_bytes: panel.agent.bytes, app_bytes: panel.app.bytes, index_bytes: panel.index.bytes }]);
    const snap = await getJson(store, storageSnapshotKey(clock.now()), StorageSnapshotSchema);
    expect(snap?.full).toBe(true);
    expect(snap?.other).toEqual({ bytes: 4, objects: 1 });
  });

  it("incremental accounting re-lists only recent hours and sees new objects, new prefixes and removed prefixes", async () => {
    const { rp, store, clock } = await setup();
    await rp.accountStorage({ full: true });
    // New objects this hour, a new worktree, and a reaped worktree.
    clock.set("2026-12-18T05:10:00Z");
    await putAll(store, fixtureObjects({ at: clock.now(), sources: ["claude-code"] }));
    await putAll(store, fixtureObjects({ at: clock.now(), sources: ["app"], appWorktree: "new-wt-0001" }));
    await store.deletePrefix("app/_unassigned/");
    const panel = await rp.accountStorage({ full: false });
    expect(panel.agent.bytes).toBe(rawBytes(store, "agent/"));
    expect(panel.app.bytes).toBe(rawBytes(store, "app/"));
    expect(panel.app.by_worktree.map((w) => w.worktree).toSorted()).toEqual(["fixture-main-e205", "new-wt-0001"]);
    const snap = await getJson(store, storageSnapshotKey(clock.now()), StorageSnapshotSchema);
    expect(snap?.full).toBe(false);
  });

  it("a fresh process starts with a full listing; the trend reads back daily snapshots; empty before any run", async () => {
    const { store, clock } = await setup();
    const fresh = createReadPathModule(makeDeps(store, clock));
    expect((await fresh.storage()).taken_at).toBeNull();
    await fresh.accountStorage({ full: false });
    expect((await getJson(store, storageSnapshotKey(clock.now()), StorageSnapshotSchema))?.full).toBe(true);
    clock.set("2026-12-19T01:00:00Z");
    await createReadPathModule(makeDeps(store, clock)).accountStorage({ full: true });
    const panel = await createReadPathModule(makeDeps(store, clock)).storage();
    expect(panel.trend.map((t) => t.date)).toEqual(["2026-12-18", "2026-12-19"]);
  });

  it("agent storage per tool and signal, oldest key day, and net growth per day from the daily snapshots", async () => {
    const { rp, store, clock } = await setup();
    await store.put("agent/codex/logs/2026/12/01/07/old.json.gz", "x".repeat(100));
    const first = await rp.accountStorage({ full: true });
    expect(first.agent.growth_bytes_per_day).toBeNull();
    const codex = first.agent.by_tool.find((t) => t.tool === "codex");
    expect(codex?.oldest_day).toBe("2026-12-01");
    expect(first.agent.oldest_day).toBe("2026-12-01");
    expect(first.agent.by_tool.find((t) => t.tool === "claude-code")?.oldest_day).toBe("2026-12-18");
    for (const t of first.agent.by_tool) {
      for (const sig of t.by_signal) expect(sig.bytes).toBe(rawBytes(store, `agent/${t.tool}/${sig.signal}/`));
      expect(t.by_signal.reduce((n, x) => n + x.bytes, 0)).toBe(t.bytes);
      expect(t.by_signal.reduce((n, x) => n + x.objects, 0)).toBe(t.objects);
    }
    expect(codex?.by_signal.map((x) => x.signal)).toEqual(["logs", "metrics", "traces"].filter((x) => rawBytes(store, `agent/codex/${x}/`) > 0));
    // Two days later 1000 more bytes of Claude logs: 500 B/day.
    clock.set("2026-12-20T04:30:00Z");
    await store.put("agent/claude-code/logs/2026/12/20/04/new.json.gz", "x".repeat(1000));
    const later = await rp.accountStorage({ full: true });
    expect(later.agent.growth_bytes_per_day).toBe(500);
    expect(later.agent.by_tool.find((t) => t.tool === "claude-code")?.growth_bytes_per_day).toBe(500);
    expect(later.agent.by_tool.find((t) => t.tool === "codex")?.growth_bytes_per_day).toBe(0);
  });

  it("warns when the bucket exceeds the configured size", async () => {
    const clock = new FixedClock("2026-12-18T04:30:00Z");
    const store = memStore(clock);
    await putAll(store, fixtureObjects({ at: WRITE_AT, sources: ["app"] }));
    const config = ConfigSchema.parse({ warnings: { bucket_gb: 1e-9 } });
    const panel = await createReadPathModule(makeDeps(store, clock, config)).accountStorage({ full: true });
    expect(panel.warnings.map((w) => w.code)).toEqual(["bucket_size"]);
  });

  it("warns when the snapshot is older than twice the accounting interval (the job keeps failing)", async () => {
    const { rp, clock } = await setup();
    await rp.accountStorage({ full: true });
    clock.advance(9 * 60_000);
    expect((await rp.storage()).warnings).toEqual([]);
    // The live case: accounting failed from 2026-12-19 14:22 until 2026-12-21 18:21.
    clock.advance(2 * 24 * 3_600_000);
    const [w, ...rest] = (await rp.storage()).warnings;
    expect(rest).toEqual([]);
    expect(w).toMatchObject({ code: "storage_stale", level: "warning" });
    expect(w?.message).toMatch(/storage figures are from 2026-12-18T04:30:00.000Z \(2 days old\); storage accounting runs every 5 minutes and has not finished since/);
  });

  it("property: the stale-snapshot warning appears exactly when the snapshot is older than 2 × the interval", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 120 }), fc.integer({ min: 0, max: 600 * 60 }), async (minutes, ageSeconds) => {
        const clock = new FixedClock("2026-12-18T04:30:00Z");
        const store = memStore(clock);
        await putAll(store, fixtureObjects({ at: WRITE_AT, sources: ["app"] }));
        const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({ jobs: { storage_accounting_minutes: minutes } })));
        await rp.accountStorage({ full: true });
        clock.advance(ageSeconds * 1000);
        const stale = (await rp.storage()).warnings.some((x) => x.code === "storage_stale");
        expect(stale).toBe(ageSeconds * 1000 > 2 * minutes * 60_000);
      }),
      { numRuns: 50 },
    );
  });
});

describe("worktree activity", () => {
  it("reports last log, requests and errors in the last hour, newest telemetry per service, the active agent and app bytes", async () => {
    const { rp } = await setup("2026-12-18T04:20:00Z");
    await rp.indexOnce();
    await rp.accountStorage({ full: true });
    const [a, b] = await rp.activity(["fixture-main-e205", "idle-wt-0000"]);
    expect(a).toMatchObject({ worktree: "fixture-main-e205", requests_last_hour: 2, errors_last_hour: 1 });
    expect(a?.last_log_at).toBe("2026-12-18T04:17:56.830Z");
    expect(Object.keys(a?.last_telemetry_by_service ?? {})).toEqual(["api"]);
    expect(a?.app_log_bytes).toBeGreaterThan(0);
    // The Codex session ran 04:15:32-04:15:39, within 5 minutes of 04:20.
    expect(a?.agent).toMatchObject({ active: true, tool: "codex", session_id: "01a2875c-bfa6-7751-859e-61812950c835" });
    expect(b).toMatchObject({ worktree: "idle-wt-0000", last_log_at: null, requests_last_hour: 0, errors_last_hour: 0, app_log_bytes: 0 });
    expect(b?.agent.active).toBe(false);
  });

  it("an hour later: no recent requests, last log still known from accounting, agent inactive", async () => {
    const { rp, clock } = await setup("2026-12-18T04:20:00Z");
    await rp.indexOnce();
    await rp.accountStorage({ full: true });
    clock.set("2026-12-18T07:00:00Z");
    const [a] = await rp.activity(["fixture-main-e205"]);
    expect(a?.requests_last_hour).toBe(0);
    expect(a?.last_log_at).not.toBeNull();
    expect(a?.agent.active).toBe(false);
  });
});
