/**
 * DESIGN.md "Database isolation tests", at daemon level: a real devstationd (child process, so
 * one test can kill it) on an isolated station, driven through the `devstation` CLI and the HTTP
 * API only. The worktrees package covers the same cases at module level (m2/m5 int tests).
 */
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RegistrySchema, STATE_FILES, appWorktreePrefix, blockPorts, type WorktreeEntry } from "@devstation/contracts";
import { E2E_REPO, envOf, getJson, makeFixtureRepo, poll, runNode, startApp, stopApps } from "../src/e2e.ts";
import { portFree } from "../src/daemon.ts";
import { startStation, type Station } from "../src/station.ts";

const CHILD = path.join(import.meta.dirname, "helpers", "child-daemon.ts");

let s: Station;
let repoRoot: string;
const apps: ChildProcess[] = [];
let a: WorktreeEntry;
let b: WorktreeEntry;

async function create(branch: string): Promise<WorktreeEntry> {
  const r = await s.cli(["worktree", "create", branch, "--repo", E2E_REPO, "--json"]);
  expect(r.code, r.err).toBe(0);
  return JSON.parse(r.out) as WorktreeEntry;
}

async function rm(id: string): Promise<void> {
  const r = await s.cli(["worktree", "rm", id]);
  expect(r.code, r.err).toBe(0);
}

async function columns(db: string): Promise<string[]> {
  const rows = await s.sql<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'items' ORDER BY ordinal_position",
    [],
    db,
  );
  return rows.map((r) => r.column_name);
}

async function databases(): Promise<string[]> {
  return (await s.sql<{ datname: string }>("SELECT datname FROM pg_database ORDER BY datname")).map((r) => r.datname);
}

async function apiOf(wt: WorktreeEntry, p: string): Promise<unknown> {
  return getJson(`http://127.0.0.1:${envOf(wt).PORT_API ?? ""}${p}`);
}

function commitOnMain(file: string, content: string): void {
  fs.writeFileSync(path.join(repoRoot, file), content);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  execFileSync("git", ["add", file], { cwd: repoRoot, env });
  execFileSync("git", ["commit", "-q", "-m", `add ${file}`], { cwd: repoRoot, env });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repoRoot, env });
}

beforeAll(async () => {
  s = await startStation({
    child: { entry: CHILD, env: { DEVSTATION_TEST_SETTLE_MS: "3000" } },
    config: { reaper: { enabled: true, orphan_grace_minutes: 0.1 }, jobs: { template_check_minutes: 0.05 } },
  });
  await s.waitReady();
  repoRoot = await makeFixtureRepo(s.base);
  expect((await s.cli(["repo", "add", repoRoot])).code).toBe(0);
  a = await create("iso/a");
  b = await create("iso/b");
  for (const wt of [a, b]) {
    apps.push(startApp(wt.path, "api"));
    await poll(`${wt.id} api`, async () => ((await apiOf(wt, "/healthz")) as { ok: boolean }).ok || null, 30_000);
  }
}, 300_000);

afterAll(async () => {
  await stopApps(apps);
  await s.teardown();
}, 120_000);

describe("database isolation through the daemon", () => {
  it("conflicting migrations: one worktree renames a column, the other drops it; both succeed, each app sees its own schema, the template is unchanged", async () => {
    const hashBefore = (await s.api("reposList"))[0]?.template.input_hash;
    fs.writeFileSync(path.join(a.path, "migrations", "002_rename_note.sql"), "ALTER TABLE items RENAME COLUMN note TO remark;\n");
    fs.writeFileSync(path.join(b.path, "migrations", "002_drop_note.sql"), "ALTER TABLE items DROP COLUMN note;\n");
    expect(await runNode(a.path, ["src/migrate.ts"])).toContain("applied 002_rename_note.sql");
    expect(await runNode(b.path, ["src/migrate.ts"])).toContain("applied 002_drop_note.sql");
    expect(await apiOf(a, "/schema")).toEqual({ items: ["id", "name", "remark"] });
    expect(await apiOf(b, "/schema")).toEqual({ items: ["id", "name"] });
    const repo = (await s.api("reposList"))[0];
    expect(repo?.template.input_hash).toBe(hashBefore);
    const tpl = await s.sql<{ datistemplate: boolean }>("SELECT datistemplate FROM pg_database WHERE datname = $1", [repo?.template.database]);
    expect(tpl).toEqual([{ datistemplate: true }]);
    // a fresh clone still has the original schema
    const c = await create("iso/c-fresh");
    expect(await columns(c.database)).toEqual(["id", "name", "note"]);
    await rm(c.id);
  });

  it("template rebuild: a migration on the default branch rebuilds the template (scheduled check); a fresh worktree gets it, existing ones carry on", async () => {
    const before = (await s.api("reposList"))[0]?.template;
    commitOnMain("migrations/002_add_size.sql", "ALTER TABLE items ADD COLUMN size int;\n");
    const after = await poll(
      "the daemon's template-check job to rebuild the template",
      async () => {
        const t = (await s.api("reposList"))[0]?.template;
        return t !== undefined && t.status === "ready" && t.input_hash !== before?.input_hash ? t : null;
      },
      60_000,
      1_000,
    );
    expect(after.built_at).not.toBe(before?.built_at);
    const d = await create("iso/d");
    expect(await columns(d.database)).toEqual(["id", "name", "note", "size"]);
    expect(await columns(a.database)).toEqual(["id", "name", "remark"]);
    expect(await columns(b.database)).toEqual(["id", "name"]);
    expect(await apiOf(a, "/items")).toHaveLength(3);
    expect(await apiOf(b, "/items")).toHaveLength(3);
    await rm(d.id);
  });

  it("clone cleanup: after a reap no database exists for that worktree", async () => {
    const e = await create("iso/e");
    expect(await databases()).toContain(e.database);
    await rm(e.id);
    const dbs = await databases();
    expect(dbs.filter((n) => n.startsWith(e.database))).toEqual([]);
    expect((await s.api("worktreesList")).find((w) => w.id === e.id)?.status).toBe("reaped");
  });

  it("interrupted reap: the daemon is killed between worktree removal and database drop; the next run finishes from the recorded step", async () => {
    // b carries an uncommitted migration, so the guardrail would refuse it: reap a clean worktree that ran an app
    const f = await create("iso/f");
    const fApi = startApp(f.path, "api");
    await poll(`${f.id} api`, async () => ((await apiOf(f, "/healthz")) as { ok: boolean }).ok || null, 30_000);
    await stopApps([fApi]);
    await s.killDaemon();
    await s.startDaemonAgain({ DEVSTATION_TEST_KILL_AFTER_STEP: "worktree_removed" });
    const rmF = await s.cli(["worktree", "rm", f.id]);
    expect(rmF.code, rmF.err).toBe(4); // the daemon died mid-request
    await poll("the daemon to be gone", async () => (await fetch(`${s.url}/api/health`).then(() => false, () => true)) || null, 10_000);
    const registry = RegistrySchema.parse(JSON.parse(fs.readFileSync(path.join(s.stateDir, STATE_FILES.registry), "utf8")));
    const mid = registry.worktrees.find((w) => w.id === f.id);
    expect(mid?.status).toBe("reaping");
    expect(mid?.reap?.steps_done).toEqual(["worktree_removed"]);
    expect(fs.existsSync(f.path)).toBe(false);
    expect(await databases()).toContain(f.database);

    await s.startDaemonAgain();
    const r = await s.cli(["reap", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect((JSON.parse(r.out) as { resumed: string[] }).resumed).toEqual([f.id]);
    expect(await databases()).not.toContain(f.database);
    const done = (await s.api("worktreesList")).find((w) => w.id === f.id);
    expect(done).toMatchObject({ status: "reaped", port_base: null });
    for (const p of blockPorts(s.config.worktree_ports, f.port_base ?? 0)) expect(await portFree(p)).toBe(true);
    expect(await s.store.list(appWorktreePrefix(f.id))).toEqual([]);
    // the other worktree is untouched
    expect((await s.api("worktreesList")).find((w) => w.id === a.id)?.status).toBe("active");
    expect(await apiOf(a, "/healthz")).toMatchObject({ ok: true });
  });

  it("orphan sweep: a hand-made wt_ database with no registry entry is reported at once and dropped after the grace period", async () => {
    await s.sql("CREATE DATABASE wt_handmade_orphan_0001");
    const first = await s.cli(["reap", "--json"]);
    expect(first.code, first.err).toBe(0);
    const reported = (JSON.parse(first.out) as { orphans: { databases: { name: string; drop_after: string }[] } }).orphans.databases;
    expect(reported.map((d) => d.name)).toEqual(["wt_handmade_orphan_0001"]);
    expect(await databases()).toContain("wt_handmade_orphan_0001");
    const overview = await s.api("overview");
    expect(overview.pipeline.orphans.databases.map((d) => d.name)).toEqual(["wt_handmade_orphan_0001"]);
    expect(overview.pipeline.warnings.map((w) => w.code)).toContain("orphans");
    const wait = Date.parse(reported[0]?.drop_after ?? "") - Date.now();
    await new Promise((r) => setTimeout(r, Math.max(0, wait) + 500));
    expect((await s.cli(["reap"])).code).toBe(0);
    expect(await databases()).not.toContain("wt_handmade_orphan_0001");
  });

  it("stale build: a leftover tpl_<repo>_build database from a crashed template build is removed", async () => {
    const build = `tpl_${E2E_REPO}_build`;
    await s.sql(`CREATE DATABASE ${build}`);
    expect(await databases()).toContain(build);
    expect((await s.cli(["reap"])).code).toBe(0);
    expect(await databases()).not.toContain(build);
  });
});
