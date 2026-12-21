import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  OverviewSchema,
  WorktreeDetailSchema,
  defaultConfig,
  type ReapDecision,
  type ServiceCheck,
  type StoragePanel,
  type WorktreeActivity,
  type WorktreeEntry,
  type WorktreeLiveStatus,
} from "@devstation/contracts";
import { composeOverview, composeWorktreeDetail, notifiableWarnings, withDatabaseBytes, type OverviewInputs } from "../src/overview.ts";

const NOW = new Date("2026-12-18T12:00:00Z");
const config = defaultConfig();
const iso = (msAgo: number): string => new Date(NOW.getTime() - msAgo).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

function entry(id: string, over: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return {
    id,
    repo: "fixture",
    repo_root: "/r/fixture",
    path: `/r/wt/${id}`,
    branch: `feat/${id}`,
    is_primary: false,
    port_base: 41000,
    database: `wt_${id.replaceAll("-", "_")}`,
    created_at: iso(10 * HOUR),
    last_activity_at: iso(HOUR),
    status: "active",
    pr: null,
    flags: [],
    keep_until: null,
    missing_since: null,
    queue_namespace: null,
    reap: null,
    reaped_at: null,
    ...over,
  };
}

function decision(id: string, over: Partial<ReapDecision> = {}, quiet = false): ReapDecision {
  return {
    worktree: id,
    decision: "keep",
    reason: null,
    flags: [],
    facts: { primary: false, merged: null, clean: true, pushed: true, idle_hours: 1, quiet, kept: false, head_sha: "abc1234" },
    reap_in_seconds: 47 * 3600,
    explanation: "active",
    ...over,
  };
}

function live(e: WorktreeEntry, over: Partial<WorktreeLiveStatus> = {}): WorktreeLiveStatus {
  return {
    entry: e,
    services: [
      { name: "api", port: (e.port_base ?? 0) + 0, listening: true, foreign_listener: false },
      { name: "worker", port: (e.port_base ?? 0) + 1, listening: false, foreign_listener: false },
    ],
    database: { exists: true, bytes: 7_700_000 },
    env_file: { path: `${e.path}/.env.devstation`, present: true, matches_registry: true },
    decision: decision(e.id),
    warnings: [],
    ...over,
  };
}

function activity(id: string, over: Partial<WorktreeActivity> = {}): WorktreeActivity {
  return {
    worktree: id,
    last_log_at: iso(MIN),
    requests_last_hour: 3,
    errors_last_hour: 0,
    last_telemetry_by_service: { api: iso(MIN) },
    agent: { active: false, tool: null, session_id: null, last_seen_at: null },
    app_log_bytes: 1234,
    ...over,
  };
}

const storage: StoragePanel = {
  taken_at: iso(MIN),
  total_bytes: 300,
  agent: {
    bytes: 100,
    objects: 2,
    by_tool: [{ tool: "codex", bytes: 100, objects: 2, by_signal: [{ signal: "logs", bytes: 100, objects: 2 }], oldest_day: null, growth_bytes_per_day: null }],
    oldest_day: null,
    growth_bytes_per_day: null,
  },
  app: {
    bytes: 150,
    objects: 3,
    by_worktree: [
      { worktree: "a-main-0001", bytes: 100, objects: 2, database_bytes: null },
      { worktree: "_unassigned", bytes: 50, objects: 1, database_bytes: null },
    ],
  },
  index: { bytes: 50, objects: 1 },
  trend: [],
  warnings: [],
};

const okChecks: ServiceCheck[] = (["collector", "store", "postgres"] as const).map((name) => ({ name, ok: true, checked_at: NOW.toISOString(), detail: null }));

function inputs(over: Partial<OverviewInputs> = {}): OverviewInputs {
  const a = entry("a-main-0001");
  return {
    now: NOW,
    config,
    storage,
    live: [live(a)],
    activity: [activity(a.id)],
    checks: okChecks,
    collector: { export_failures: 0, queue_depth: 0, last_record: [{ source: "codex", at: iso(MIN) }] },
    indexer: { checkpoint_at: iso(MIN), lag_seconds: 60 },
    reaper: { last_run_at: iso(HOUR), last_ok: true },
    orphans: { databases: [], build_databases: [], port_blocks: [], prefixes: [], queues: [] },
    diskFreeBytes: 100 * 1024 ** 3,
    trends: { exportFailuresGrew: false, queueGrew: false, unassignedGrew: false },
    unavailable: [],
    ...over,
  };
}

const codes = (ws: { code: string }[]): string[] => ws.map((w) => w.code);

describe("composeOverview", () => {
  it("validates against the contract and fills database bytes, the unassigned size and the last-record list", () => {
    const o = OverviewSchema.parse(composeOverview(inputs()));
    expect(o.storage.app.by_worktree.find((r) => r.worktree === "a-main-0001")?.database_bytes).toBe(7_700_000);
    expect(o.storage.app.by_worktree.find((r) => r.worktree === "_unassigned")?.database_bytes).toBeNull();
    expect(o.pipeline.unassigned_bytes).toBe(50);
    expect(o.pipeline.last_record).toEqual([
      { source: "codex", at: iso(MIN) },
      { source: "app:a-main-0001", at: iso(MIN) },
    ]);
    expect(o.pipeline.warnings).toEqual([]);
    const row = o.worktrees[0];
    expect(row?.services.map((s) => [s.name, s.listening, s.last_telemetry_at])).toEqual([
      ["api", true, iso(MIN)],
      ["worker", false, null],
    ]);
    expect(row?.storage).toEqual({ app_log_bytes: 1234, database_bytes: 7_700_000 });
    expect(row?.warnings).toEqual([]);
  });

  it("splits active from idle by the quiet fact and shows the time left before an idle reap", () => {
    const a = entry("a-main-0001");
    const o = composeOverview(inputs({ live: [live(a, { decision: decision(a.id, { reap_in_seconds: 3600 }, true) })] }));
    expect(o.worktrees[0]).toMatchObject({ status: "idle", reap_in_seconds: 3600 });
    const busy = composeOverview(inputs());
    expect(busy.worktrees[0]).toMatchObject({ status: "active" });
  });

  it("warns on a silent listening service, errors in the last hour, a missing env file, and keeps the module's warnings", () => {
    const a = entry("a-main-0001");
    const o = composeOverview(
      inputs({
        live: [
          live(a, {
            env_file: { path: "/x", present: false, matches_registry: false },
            warnings: [{ code: "database_missing", level: "error", message: "gone", link: "/worktrees/a-main-0001" }],
          }),
        ],
        activity: [activity(a.id, { errors_last_hour: 2, last_telemetry_by_service: { api: iso(6 * MIN) } })],
      }),
    );
    expect(codes(o.worktrees[0]?.warnings ?? []).toSorted()).toEqual(["database_missing", "env_missing", "errors_last_hour", "silent_service"]);
    for (const w of o.worktrees[0]?.warnings ?? []) expect(w.link).toBe("/worktrees/a-main-0001");
  });

  it("raises pipeline warnings: failed checks, export failures, a growing queue or unassigned size, indexer lag, reaper, orphans, disk", () => {
    const o = composeOverview(
      inputs({
        checks: okChecks.map((c) => (c.name === "collector" ? { ...c, ok: false, detail: "down" } : c)),
        indexer: { checkpoint_at: iso(10 * MIN), lag_seconds: 600 },
        reaper: { last_run_at: iso(3 * HOUR), last_ok: false },
        orphans: { databases: [{ name: "wt_x", first_seen_at: iso(0), drop_after: iso(-HOUR) }], build_databases: [], port_blocks: [], prefixes: [], queues: [] },
        diskFreeBytes: 1024 ** 3,
        trends: { exportFailuresGrew: true, queueGrew: true, unassignedGrew: true },
        unavailable: [{ what: "storage", error: "store down" }],
      }),
    );
    expect(codes(o.pipeline.warnings).toSorted()).toEqual(
      ["unavailable:storage", "check_failed:collector", "disk_low", "export_failures", "indexer_lag", "orphans", "queue_growing", "reaper_failed", "reaper_stale", "unassigned_growing"].toSorted(),
    );
  });

  it("property: one row per live worktree, flagged first, then most recently active", async () => {
    const arb = fc.uniqueArray(
      fc.record({ n: fc.integer({ min: 1, max: 9999 }), flagged: fc.boolean(), ago: fc.integer({ min: 0, max: 100 * HOUR }) }),
      { selector: (r) => r.n, maxLength: 8 },
    );
    await fc.assert(
      fc.property(arb, (specs) => {
        const entries = specs.map((s) => entry(`w-${s.n}-abcd`, { status: s.flagged ? "flagged" : "active", last_activity_at: iso(s.ago), port_base: 41000 + 10 * (s.n % 99) }));
        const o = OverviewSchema.parse(composeOverview(inputs({ live: entries.map((e) => live(e)), activity: entries.map((e) => activity(e.id)) })));
        expect(o.worktrees.map((r) => r.id).toSorted()).toEqual(entries.map((e) => e.id).toSorted());
        for (let i = 1; i < o.worktrees.length; i++) {
          const prev = o.worktrees[i - 1];
          const cur = o.worktrees[i];
          if (prev === undefined || cur === undefined) continue;
          const pf = prev.status === "flagged" ? 0 : 1;
          const cf = cur.status === "flagged" ? 0 : 1;
          expect(pf <= cf).toBe(true);
          if (pf === cf) expect(prev.last_activity_at >= cur.last_activity_at).toBe(true);
        }
      }),
    );
  });
});

describe("withDatabaseBytes", () => {
  it("leaves rows with no live worktree at null", () => {
    expect(withDatabaseBytes(storage, []).app.by_worktree.every((r) => r.database_bytes === null)).toBe(true);
  });
});

describe("composeWorktreeDetail", () => {
  it("builds the detail for a live worktree and for a reaped tombstone", () => {
    const a = entry("a-main-0001");
    const d = WorktreeDetailSchema.parse(composeWorktreeDetail(inputs(), a, live(a), activity(a.id)));
    expect(d.database).toEqual({ name: a.database, exists: true, bytes: 7_700_000 });
    expect(d.row.id).toBe(a.id);
    const reaped = entry("b-gone-0002", { status: "reaped", port_base: null, reaped_at: iso(MIN) });
    const r = WorktreeDetailSchema.parse(composeWorktreeDetail(inputs(), reaped, null, activity(reaped.id, { last_log_at: null })));
    expect(r.row.status).toBe("reaped");
    expect(r.row.services).toEqual([]);
    expect(r.database.exists).toBe(false);
    expect(r.env_file.present).toBe(false);
  });
});

describe("notifiableWarnings", () => {
  it("notifies each new warning once, again after it clears and returns; leaves to the modules what they already notify", () => {
    const seen = new Set<string>();
    const a = entry("a-main-0001", { status: "flagged", flags: ["dirty"] });
    const flagged = composeOverview(
      inputs({
        live: [live(a, { warnings: [{ code: "flagged", level: "warning", message: "flagged: dirty", link: "/worktrees/a-main-0001" }] })],
        checks: okChecks.map((c) => ({ ...c, ok: false })),
        orphans: { databases: [{ name: "wt_x", first_seen_at: iso(0), drop_after: iso(0) }], build_databases: [], port_blocks: [], prefixes: [], queues: [] },
      }),
    );
    expect(flagged.worktrees[0]?.warnings.map((w) => w.code)).toContain("flagged");
    const first = notifiableWarnings(flagged, seen);
    // ingest's health job notifies collector and store; the reaper notifies a new flag and new orphans
    const raised = first.map((w) => w.code);
    expect(raised).toContain("check_failed:postgres");
    expect(raised.filter((c) => ["flagged", "orphans", "check_failed:collector", "check_failed:store"].includes(c))).toEqual([]);
    expect(notifiableWarnings(flagged, seen)).toEqual([]);
    notifiableWarnings(composeOverview(inputs()), seen);
    expect(notifiableWarnings(flagged, seen).map((w) => w.code)).toContain("check_failed:postgres");
  });

  it("shows a queue port held by another project's ElasticMQ as a failed queue check, and notifies it", () => {
    const detail = "port 9324 (queue.endpoint) is held by container preview-photo-queue-1 (Compose project preview, service photo-queue), not devstation's elasticmq";
    const queue: ServiceCheck = { name: "queue", ok: false, checked_at: NOW.toISOString(), detail };
    const o = OverviewSchema.parse(composeOverview(inputs({ checks: [...okChecks, queue] })));
    expect(o.pipeline.checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, detail });
    expect(o.pipeline.warnings).toContainEqual({ code: "check_failed:queue", level: "error", message: `queue is down: ${detail}`, link: "/settings" });
    expect(notifiableWarnings(o, new Set()).map((w) => w.code)).toEqual(["check_failed:queue"]);
  });

  it("notifies a failed Postgres check (ingest only notifies collector and store)", () => {
    const o = composeOverview(inputs({ checks: okChecks.map((c) => (c.name === "postgres" ? { ...c, ok: false } : c)) }));
    expect(notifiableWarnings(o, new Set()).map((w) => w.code)).toEqual(["check_failed:postgres"]);
  });
});
