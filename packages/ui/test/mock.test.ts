import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AgentPurgePreviewSchema, AgentPurgeResultSchema, ROUTES, type RouteName, type ServerEvent } from "@devstation/contracts";
import { createMock, EXAMPLE_NOW, rebaseTimes } from "../src/mock/data.ts";
import { storagePanelFromObjects } from "../src/mock/storage.ts";

const NOW = new Date(EXAMPLE_NOW);

async function sumUnder(store: Awaited<ReturnType<typeof createMock>>["store"], prefix: string): Promise<number> {
  return (await store.list(prefix)).reduce((n, o) => n + o.size, 0);
}

describe("storagePanelFromObjects", () => {
  const segment = fc.stringMatching(/^[a-z_][a-z0-9-]{0,8}$/);
  const obj = fc.record({
    key: fc.oneof(
      fc.tuple(fc.constantFrom("claude-code", "codex"), segment).map(([t, f]) => `agent/${t}/logs/2026/12/18/04/${f}.json.gz`),
      fc.tuple(segment, segment).map(([w, f]) => `app/${w}/api/logs/2026/12/18/04/${f}.json.gz`),
      segment.map((f) => `index/agent/${f}.json`),
      segment.map((f) => `unrouted/${f}`),
    ),
    size: fc.nat({ max: 1_000_000 }),
  });

  it("figures are direct sums of object sizes per prefix; worktrees largest first with _unassigned present", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(obj, { selector: (o) => o.key }), (objects) => {
        const p = storagePanelFromObjects(objects, { takenAt: EXAMPLE_NOW, databaseBytes: {}, trend: [] });
        const sum = (pre: string): number => objects.filter((o) => o.key.startsWith(pre)).reduce((n, o) => n + o.size, 0);
        const count = (pre: string): number => objects.filter((o) => o.key.startsWith(pre)).length;
        expect(p.total_bytes).toBe(sum(""));
        expect(p.agent.bytes).toBe(sum("agent/"));
        expect(p.agent.objects).toBe(count("agent/"));
        expect(p.app.bytes).toBe(sum("app/"));
        expect(p.index.bytes).toBe(sum("index/"));
        for (const t of p.agent.by_tool) expect(t.bytes).toBe(sum(`agent/${t.tool}/`));
        for (const w of p.app.by_worktree) expect(w.bytes).toBe(sum(`app/${w.worktree}/`));
        expect(p.agent.by_tool.reduce((n, t) => n + t.bytes, 0)).toBe(p.agent.bytes);
        expect(p.app.by_worktree.reduce((n, w) => n + w.bytes, 0)).toBe(p.app.bytes);
        expect(p.app.by_worktree.some((w) => w.worktree === "_unassigned")).toBe(true);
        const sizes = p.app.by_worktree.map((w) => w.bytes);
        expect(sizes).toEqual(sizes.toSorted((a, b) => b - a));
      }),
    );
  });
});

describe("rebaseTimes", () => {
  it("shifts ISO times and dates, leaves everything else", () => {
    const out = rebaseTimes({ a: "2026-12-18T04:20:00.000Z", b: ["2026-12-17"], c: "hello", d: 4 }, 86_400_000);
    expect(out).toEqual({ a: "2026-12-19T04:20:00.000Z", b: ["2026-12-18"], c: "hello", d: 4 });
  });

  it("keeps the example's date on the same day as the example's now, at any time of day", async () => {
    const day = EXAMPLE_NOW.slice(0, 10);
    await fc.assert(
      fc.property(fc.integer({ min: -400 * 86_400_000, max: 400 * 86_400_000 }), (shift) => rebaseTimes(day, shift) === rebaseTimes(EXAMPLE_NOW, shift).slice(0, 10)),
    );
  });
});

// A request body per POST route that the contract accepts.
const SAMPLE: Partial<Record<RouteName, { params?: Record<string, string>; body?: unknown }>> = {
  stackUp: { body: {} },
  stackDown: { body: {} },
  repoAdd: { body: { path: "/tmp/devstation-fixture" } },
  worktreeGet: { params: { id: "fixture-main-e205" } },
  worktreeCreate: { body: { repo: "fixture", branch: "feat/new" } },
  worktreeAdopt: { body: { path: "/tmp/devstation-fixture" } },
  worktreeRemove: { params: { id: "fixture-feat-x-1a2b" }, body: { dry_run: true } },
  worktreeKeep: { params: { id: "fixture-main-e205" }, body: { hours: 24 } },
  dbReset: { params: { id: "fixture-main-e205" }, body: {} },
  reap: { body: { dry_run: true } },
  telemetryList: { body: { kind: "agent" } },
  telemetryGet: { body: { kind: "agent", id: "e6a551c0-feac-4778-9ffa-e98f64eec6c2", view: "timeline" } },
  telemetrySearch: { body: { kind: "app", query: "fixture failure" } },
  tokenSpend: { body: { group_by: "model" } },
  indexRebuild: { body: {} },
  configPreview: { body: { set: { "retention.app_days": 7 } } },
  agentPurgePreview: { body: { older_than_days: 30 } },
  agentPurge: { body: { older_than_days: 30 } },
  configPatch: { body: { set: { "warnings.bucket_gb": 30 } } },
  daemonRestart: { body: {} },
};

describe("mock API", () => {
  it("answers every contract route with a response that matches its schema", async () => {
    const mock = await createMock({ now: NOW });
    for (const name of Object.keys(ROUTES) as RouteName[]) {
      const s = SAMPLE[name] ?? {};
      const res = await mock.invoke(name, s.params ?? {}, s.body ?? null);
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(200);
      expect(ROUTES[name].response.safeParse(res.body).success, name).toBe(true);
    }
  });

  it("returns contract errors for bad input and unknown ids", async () => {
    const mock = await createMock({ now: NOW });
    expect((await mock.invoke("telemetryList", {}, { kind: "nope" })).status).toBe(400);
    const nf = await mock.invoke("worktreeGet", { id: "nope" }, null);
    expect(nf.status).toBe(404);
    expect(nf.body).toMatchObject({ error: { code: "not_found" } });
    const guard = await mock.invoke("worktreeRemove", { id: "fixture-feat-x-1a2b" }, { dry_run: false });
    expect(guard.status).toBe(409);
  });

  it("agent purge: the preview lists the 45-day-old Codex objects, the purge deletes exactly those and the storage figures follow", async () => {
    const mock = await createMock({ now: NOW });
    const codexBefore = (await mock.store.list("agent/codex/")).length;
    const preview = await mock.invoke("agentPurgePreview", {}, { older_than_days: 30 });
    const p = AgentPurgePreviewSchema.parse(preview.body);
    expect(p.total.objects).toBeGreaterThan(0);
    expect(p.areas.every((a) => a.area.startsWith("agent/codex/"))).toBe(true);
    expect((await mock.invoke("agentPurgePreview", {}, { older_than_days: 0 })).status).toBe(400);
    expect((await mock.invoke("agentPurgePreview", {}, { older_than_days: 30, tool: "claude-code" })).body).toMatchObject({ total: { objects: 0, bytes: 0 } });
    const done = AgentPurgeResultSchema.parse((await mock.invoke("agentPurge", {}, { older_than_days: 30 })).body);
    expect(done.deleted.total).toEqual(p.total);
    expect((await mock.store.list("agent/codex/")).length).toBe(codexBefore - p.total.objects);
    const o = await mock.overview();
    expect(o.storage.agent.bytes).toBe(await sumUnder(mock.store, "agent/"));
  });

  it("the overview's storage figures equal a direct sum of the store's object sizes per prefix", async () => {
    const mock = await createMock({ now: NOW });
    const o = await mock.overview();
    expect(o.storage.agent.bytes).toBe(await sumUnder(mock.store, "agent/"));
    expect(o.storage.app.bytes).toBe(await sumUnder(mock.store, "app/"));
    expect(o.storage.index.bytes).toBe(await sumUnder(mock.store, "index/"));
    for (const t of o.storage.agent.by_tool) expect(t.bytes).toBe(await sumUnder(mock.store, `agent/${t.tool}/`));
    for (const w of o.storage.app.by_worktree) expect(w.bytes).toBe(await sumUnder(mock.store, `app/${w.worktree}/`));
    expect(o.storage.agent.bytes).toBeGreaterThan(0);
    expect(o.storage.app.by_worktree.filter((w) => w.bytes > 0).length).toBeGreaterThanOrEqual(2);
  });

  it("the worktree stack lists every registered worktree with its port block, flagged first", async () => {
    const mock = await createMock({ now: NOW });
    const o = await mock.overview();
    const live = mock.registry.worktrees.filter((w) => w.status !== "reaped");
    expect(o.worktrees.map((r) => r.id).toSorted()).toEqual(live.map((w) => w.id).toSorted());
    for (const w of live) {
      const row = o.worktrees.find((r) => r.id === w.id);
      const services = mock.registry.repos.find((r) => r.name === w.repo)?.manifest.services ?? [];
      expect(row?.services.map((s) => [s.name, s.port])).toEqual(services.map((s, i) => [s, (w.port_base ?? 0) + i]));
    }
    expect(o.worktrees[0]?.status).toBe("flagged");
    const rest = o.worktrees.filter((r) => r.status !== "flagged").map((r) => r.last_activity_at);
    expect(rest).toEqual(rest.toSorted().toReversed());
    expect(o.worktrees.some((r) => r.last_log_at !== null)).toBe(true);
  });

  it("collector down shows in the overview and is pushed as a health event", async () => {
    const mock = await createMock({ now: NOW });
    const seen: ServerEvent[] = [];
    const off = mock.subscribe((e) => seen.push(e));
    mock.setHealth("collector", false, "connection refused");
    off();
    const o = await mock.overview();
    expect(o.pipeline.checks.find((c) => c.name === "collector")?.ok).toBe(false);
    expect(o.pipeline.warnings.some((w) => w.code === "check_failed_collector")).toBe(true);
    const health = seen.find((e) => e.type === "health");
    expect(health?.type === "health" && health.checks.find((c) => c.name === "collector")?.ok).toBe(false);
    expect(seen.some((e) => e.type === "overview.updated")).toBe(true);
  });

  it("notifications carry a UI link", async () => {
    const mock = await createMock({ now: NOW });
    const seen: ServerEvent[] = [];
    mock.subscribe((e) => seen.push(e));
    const n = mock.notifyFlagged("fixture-feat-x-1a2b");
    expect(n.link).toBe("/worktrees/fixture-feat-x-1a2b");
    expect(seen).toEqual([{ type: "notification", notification: n }]);
  });

  it("spend totals equal the sum of the rollup rows", async () => {
    const mock = await createMock({ now: NOW });
    const res = await mock.invoke("tokenSpend", {}, { group_by: "tool", from: "2026-12-01T00:00:00Z" });
    const out = ROUTES.tokenSpend.response.parse(res.body);
    expect(out.rows.map((r) => r.key).toSorted()).toEqual(["claude-code", "codex"]);
    expect(out.totals.output_tokens).toBe(out.rows.reduce((n, r) => n + r.output_tokens, 0));
    expect(out.totals.output_tokens).toBe(90 + 44);
  });
});
