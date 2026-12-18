/**
 * WorktreesModule lifecycle with real git in temp dirs, fake Postgres and MemoryStore.
 * The same checks run against a real Postgres and the fixture app in *.int.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConflictError,
  ENV_FILE_NAME,
  EnvFileSchema,
  RegistrySchema,
  parseEnvFile,
  renderEnvFile,
} from "@devstation/contracts";
import { readReaperLog } from "../src/reaper-log.ts";
import { FakePg, quietProbe } from "./helpers/fakes.ts";
import { addWorktree, commit, sh } from "./helpers/repo.ts";
import { station, type Station } from "./helpers/setup.ts";

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});
function make(opts: Parameters<typeof station>[0] = {}): Station {
  const s = station(opts);
  bases.push(s.base);
  return s;
}
const pgOf = (s: Station): FakePg => s.adapters.pg as FakePg;

describe("repo add", () => {
  it("registers the repo and its primary checkout and builds the template under a temporary name", async () => {
    const commands: string[] = [];
    const s = make({ adapters: { runCommand: (c, cwd, env) => Promise.resolve(void commands.push(`${c} @${cwd} ${env.DATABASE_URL ?? ""}`)) } });
    const repo = await s.mod.addRepo(s.repo.root);
    expect(repo).toMatchObject({ name: "fixture", root: s.repo.root, template: { status: "ready", database: "tpl_fixture" } });
    expect(repo.template.input_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(commands).toEqual([
      `node src/migrate.ts @${s.repo.root} postgres://devstation:devstation@localhost:5432/tpl_fixture_build`,
      `node src/seed.ts @${s.repo.root} postgres://devstation:devstation@localhost:5432/tpl_fixture_build`,
    ]);
    expect(pgOf(s).dbs.get("tpl_fixture")).toMatchObject({ is_template: true, allow_connections: false });
    expect(pgOf(s).dbs.has("tpl_fixture_build")).toBe(false);
    const [primary] = await s.mod.list();
    expect(primary).toMatchObject({ is_primary: true, branch: "main", path: s.repo.root, port_base: 41000, status: "active" });
    expect(pgOf(s).dbs.get(primary?.database ?? "")).toMatchObject({ from: "tpl_fixture" });
    // env file is valid, matches the registry, and does not dirty the checkout
    const env = fs.readFileSync(path.join(s.repo.root, ENV_FILE_NAME), "utf8");
    EnvFileSchema.parse(parseEnvFile(env));
    expect(sh(s.repo.root, "status", "--porcelain")).toBe("");
    // the registry file validates and is idempotent under a second add
    RegistrySchema.parse(JSON.parse(fs.readFileSync(path.join(s.deps.stateDir, "registry.json"), "utf8")));
    await s.mod.addRepo(s.repo.root);
    expect(await s.mod.list()).toHaveLength(1);
    expect(await s.mod.listRepos()).toHaveLength(1);
  });

  it("refuses a linked worktree as the repo root", async () => {
    const s = make();
    const wt = addWorktree(s.repo, "feat/x");
    await expect(s.mod.addRepo(wt)).rejects.toThrow(ConflictError);
  });

  it("records a failed template build and leaves no build database behind", async () => {
    const s = make({ adapters: { runCommand: (c) => (c.includes("seed") ? Promise.reject(new Error("seed broke")) : Promise.resolve()) } });
    await expect(s.mod.addRepo(s.repo.root)).rejects.toThrow("seed broke");
    expect((await s.mod.listRepos())[0]?.template).toMatchObject({ status: "failed", last_error: "seed broke" });
    expect([...pgOf(s).dbs.keys()]).toEqual([]);
    expect(s.deps.notifications.some((n) => n.level === "error")).toBe(true);
  });
});

describe("worktree create / adopt / reconcile", () => {
  it("two creates yield two disjoint port blocks, two cloned databases and two env files; setup runs", async () => {
    const setups: string[] = [];
    const s = make({
      adapters: {
        runCommand: (c, cwd) => {
          if (c === "node --version") setups.push(cwd);
          return Promise.resolve();
        },
      },
    });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/a");
    const b = await s.mod.create("fixture", "feat/b");
    expect(a.path).toBe(path.join(s.base, "fixture-worktrees", "feat-a"));
    expect([a.port_base, b.port_base]).toEqual([41010, 41020]);
    expect(a.database).not.toBe(b.database);
    for (const e of [a, b]) {
      expect(pgOf(s).dbs.get(e.database)).toMatchObject({ from: "tpl_fixture" });
      const repo = (await s.mod.listRepos())[0];
      if (repo === undefined || e.port_base === null) throw new Error("setup");
      expect(fs.readFileSync(path.join(e.path, ENV_FILE_NAME), "utf8")).toBe(
        renderEnvFile({
          worktree: e.id,
          repo: "fixture",
          services: ["api", "worker"],
          portBase: e.port_base,
          databaseUrl: `postgres://devstation:devstation@localhost:5432/${e.database}`,
          otlpEndpoint: "http://localhost:4318",
        }),
      );
    }
    expect(setups).toEqual([a.path, b.path]);
    await expect(s.mod.create("fixture", "feat/a")).rejects.toThrow(ConflictError);
  });

  it("skips a block with a busy port", async () => {
    const s = make({ adapters: { probe: quietProbe(new Set([41015])) } });
    await s.mod.addRepo(s.repo.root);
    expect((await s.mod.create("fixture", "feat/a")).port_base).toBe(41020);
  });

  it("rolls back the registry entry and database when provisioning fails", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    pgOf(s).failNext = { op: "create wt_", error: new Error("disk full") };
    await expect(s.mod.create("fixture", "feat/a")).rejects.toThrow("disk full");
    expect((await s.mod.list()).map((w) => w.branch)).toEqual(["main"]);
  });

  it("adopts a worktree made with plain `git worktree add` on reconcile, and marks deleted ones missing", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const plain = addWorktree(s.repo, "feat/plain");
    const r1 = await s.mod.reconcile();
    expect(r1.adopted).toHaveLength(1);
    const adopted = await s.mod.get(r1.adopted[0] ?? "");
    expect(adopted).toMatchObject({ path: plain, branch: "feat/plain", is_primary: false, status: "active" });
    expect(fs.existsSync(path.join(plain, ENV_FILE_NAME))).toBe(true);
    expect(pgOf(s).dbs.has(adopted.database)).toBe(true);
    expect((await s.mod.reconcile()).adopted).toEqual([]);

    fs.rmSync(plain, { recursive: true });
    const r2 = await s.mod.reconcile();
    expect(r2.missing).toEqual([adopted.id]);
    expect(await s.mod.get(adopted.id)).toMatchObject({ status: "flagged", flags: ["missing"] });
    // the reaper flags, never reaps, a missing worktree
    const run = await s.mod.reap({ dryRun: true });
    expect(run.decisions.find((d) => d.worktree === adopted.id)).toMatchObject({ decision: "flag", flags: ["missing"] });
  });

  it("reconcile follows a branch switch inside a worktree without changing its id", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/one");
    sh(a.path, "checkout", "-q", "-b", "feat/two");
    await s.mod.reconcile();
    expect(await s.mod.get(a.id)).toMatchObject({ id: a.id, branch: "feat/two" });
  });

  it("adopt is explicit too, and idempotent", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const plain = addWorktree(s.repo, "feat/adopt-me");
    const a = await s.mod.adopt(plain);
    expect(await s.mod.adopt(path.join(plain, "src"))).toEqual(a);
    await expect(s.mod.adopt(s.base)).rejects.toThrow();
  });
});

describe("template check", () => {
  it("rebuilds only when the template inputs change on the default branch", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const hash1 = (await s.mod.listRepos())[0]?.template.input_hash;
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
    // a change outside template_inputs does not count
    commit(s.repo.root, "README.md", "hi");
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
    // a change on another branch does not count
    const wt = addWorktree(s.repo, "feat/mig");
    commit(wt, "migrations/002_x.sql", "ALTER TABLE items ADD COLUMN x int;");
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
    // a new migration on main does
    commit(s.repo.root, "migrations/002_y.sql", "ALTER TABLE items ADD COLUMN y int;");
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: ["fixture"] });
    expect((await s.mod.listRepos())[0]?.template.input_hash).not.toBe(hash1);
    expect(pgOf(s).dbs.get("tpl_fixture")).toMatchObject({ is_template: true });
  });

  it("a failed rebuild keeps the previous template usable for new worktrees", async () => {
    let fail = false;
    const s = make({ adapters: { runCommand: (c) => (fail && c.includes("migrate") ? Promise.reject(new Error("bad migration")) : Promise.resolve()) } });
    await s.mod.addRepo(s.repo.root);
    fail = true;
    commit(s.repo.root, "migrations/002_bad.sql", "nope");
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
    expect((await s.mod.listRepos())[0]?.template).toMatchObject({ status: "failed", last_error: "bad migration" });
    expect(pgOf(s).dbs.has("tpl_fixture")).toBe(true);
    const a = await s.mod.create("fixture", "feat/after-fail");
    expect(pgOf(s).dbs.get(a.database)).toMatchObject({ from: "tpl_fixture" });
  });
});

describe("orphan sweep", () => {
  it("reports a hand-made wt_ database at once and drops it only after the grace period, in enabled mode", async () => {
    const s = make({ config: { reaper: { enabled: true, orphan_grace_minutes: 60 } } });
    await s.mod.addRepo(s.repo.root);
    await pgOf(s).create("wt_by_hand", null);
    const r1 = await s.mod.reap({ dryRun: false });
    expect(r1.orphans.databases.map((d) => d.name)).toEqual(["wt_by_hand"]);
    expect(pgOf(s).dbs.has("wt_by_hand")).toBe(true);
    expect((await s.mod.orphans()).databases).toHaveLength(1);
    s.deps.clock.advanceMinutes(59);
    await s.mod.reap({ dryRun: false });
    expect(pgOf(s).dbs.has("wt_by_hand")).toBe(true);
    s.deps.clock.advanceMinutes(2);
    await s.mod.reap({ dryRun: false });
    expect(pgOf(s).dbs.has("wt_by_hand")).toBe(false);
    const log = await readReaperLog(s.deps.stateDir, 50);
    expect(log.filter((l) => l.action === "orphan_reported")).toHaveLength(1);
    expect(log.find((l) => l.action === "orphan_dropped")?.deleted.database).toBe("wt_by_hand");
    // registered databases are never touched
    expect(pgOf(s).dbs.has((await s.mod.list())[0]?.database ?? "")).toBe(true);
  });

  it("removes a leftover template build database (enabled), and only reports it otherwise", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    await pgOf(s).create("tpl_fixture_build", null);
    await s.mod.reap({ dryRun: false }); // report-only
    expect(pgOf(s).dbs.has("tpl_fixture_build")).toBe(true);
    const enabled = s.restart();
    Object.assign(s.deps.config.reaper, { enabled: true });
    const run = await enabled.reap({ dryRun: false });
    expect(run.orphans.build_databases.map((b) => b.name)).toEqual(["tpl_fixture_build"]);
    expect(pgOf(s).dbs.has("tpl_fixture_build")).toBe(false);
    expect(pgOf(s).dbs.has("tpl_fixture")).toBe(true);
  });
});

describe("keep, touch, live status, db reset", () => {
  it("a kept worktree is not reaped until the keep expires", async () => {
    const s = make({ config: { reaper: { enabled: true } } });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/keep");
    await s.mod.keep(a.id, 72);
    s.deps.clock.advanceHours(49);
    expect((await s.mod.reap({ dryRun: true })).decisions.find((d) => d.worktree === a.id)?.decision).toBe("keep");
    await s.mod.keep(a.id, null);
    expect((await s.mod.reap({ dryRun: true })).decisions.find((d) => d.worktree === a.id)?.decision).toBe("reap");
  });

  it("touch moves last activity forward only", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const [p] = await s.mod.list();
    const later = new Date(Date.parse(p?.last_activity_at ?? "") + 60_000);
    await s.mod.touch(p?.id ?? "", later);
    await s.mod.touch(p?.id ?? "", new Date(0));
    await s.mod.touch("unknown-id", later);
    expect((await s.mod.list())[0]?.last_activity_at).toBe(later.toISOString());
  });

  it("live status reports ports, database, env file and decision", async () => {
    const s = make({ adapters: { probe: { ...quietProbe(), isListening: (p) => Promise.resolve(p === 41010), listenerCwd: () => Promise.resolve("/elsewhere") } } });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/live");
    fs.appendFileSync(path.join(a.path, ENV_FILE_NAME), "EXTRA=1\n");
    const st = (await s.mod.liveStatus()).find((x) => x.entry.id === a.id);
    expect(st?.services).toEqual([
      { name: "api", port: 41010, listening: true, foreign_listener: true },
      { name: "worker", port: 41011, listening: false, foreign_listener: false },
    ]);
    expect(st?.database).toEqual({ exists: true, bytes: 8_000_000 });
    expect(st?.env_file).toMatchObject({ present: true, matches_registry: false });
    expect(st?.decision?.decision).toBe("keep");
    expect(st?.warnings.map((w) => w.code).toSorted()).toEqual(["env_mismatch", "foreign_listener"]);
  });

  it("db reset re-clones from the template, or migrates and seeds from scratch", async () => {
    const cmds: string[] = [];
    const s = make({ adapters: { runCommand: (c, cwd) => Promise.resolve(void cmds.push(`${c}@${cwd}`)) } });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/reset");
    await s.mod.resetDb(a.id, { fromScratch: false });
    expect(pgOf(s).dbs.get(a.database)).toMatchObject({ from: "tpl_fixture" });
    cmds.length = 0;
    await s.mod.resetDb(a.id, { fromScratch: true });
    expect(pgOf(s).dbs.get(a.database)).toMatchObject({ from: null });
    expect(cmds).toEqual([`node src/migrate.ts@${a.path}`, `node src/seed.ts@${a.path}`]);
  });
});
