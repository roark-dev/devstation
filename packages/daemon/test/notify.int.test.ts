/**
 * M6 "A flagged worktree raises a desktop notification that opens the worktree's page", up to the
 * daemon's event stream: the desktop shell turns `/api/events` notifications into native ones
 * (packages/ui shell tests cover that hop with a recording host; the native banner itself is manual).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UI_PATHS, type WorktreeEntry } from "@devstation/contracts";
import { E2E_REPO, makeFixtureRepo, poll } from "../src/e2e.ts";
import { startStation, type Station } from "../src/station.ts";
import { collectEvents } from "./helpers/sse.ts";

let s: Station;

beforeAll(async () => {
  // Idle after a fraction of a second, so the reaper wants this worktree at once; report-only mode.
  // Notifications are off by default (Settings); this check is about them, so turn them on.
  s = await startStation({ config: { reaper: { enabled: false, idle_hours: 0.0001, quiet_minutes: 0 }, notifications: { enabled: true } } });
  await s.waitReady();
}, 300_000);

afterAll(async () => {
  await s.teardown();
}, 120_000);

describe("flagged worktree notification", () => {
  it("a reaper run that flags a dirty worktree notifies once, linking to the worktree's page; nothing is deleted", async () => {
    const root = await makeFixtureRepo(s.base);
    expect((await s.cli(["repo", "add", root])).code).toBe(0);
    const r = await s.cli(["worktree", "create", "notify/dirty", "--repo", E2E_REPO, "--json"]);
    expect(r.code, r.err).toBe(0);
    const wt = JSON.parse(r.out) as WorktreeEntry;
    fs.writeFileSync(path.join(wt.path, "scratch.txt"), "uncommitted work\n");
    await new Promise((res) => setTimeout(res, 1_000));

    const events = await collectEvents(s.url);
    try {
      const run = await s.cli(["reap", "--json"]);
      expect(run.code, run.err).toBe(0);
      expect((JSON.parse(run.out) as { flagged: string[] }).flagged).toEqual([wt.id]);
      const note = await poll(
        "a notification for the flagged worktree",
        () => Promise.resolve(events.events.find((e) => e.type === "notification" && e.notification.link === UI_PATHS.worktree(wt.id)) ?? null),
        30_000,
      );
      expect(note.type === "notification" && note.notification.level).toBe("warning");
      const row = (await s.api("overview")).worktrees.find((w) => w.id === wt.id);
      expect(row?.status).toBe("flagged");
      expect(row?.warnings.map((w) => w.code)).toContain("flagged");
      expect(fs.existsSync(path.join(wt.path, "scratch.txt"))).toBe(true);
      expect((await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [wt.database])).length).toBe(1);
      // the daemon's watch job does not raise the same warning again while it lasts
      await new Promise((res) => setTimeout(res, s.config.jobs.health_seconds * 3000));
      expect(events.events.filter((e) => e.type === "notification" && e.notification.link === UI_PATHS.worktree(wt.id)).length).toBe(1);
    } finally {
      events.close();
    }
  }, 120_000);
});
