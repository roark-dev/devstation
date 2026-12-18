/**
 * M2 (DESIGN.md "Acceptance checks → M2") and the database isolation tests "Conflicting migrations"
 * and "Template rebuild", at module level: real git repos in temp dirs, the fixture app, and a
 * throwaway Postgres 18 container on a free port.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_FILE_NAME, EnvFileSchema, defaultConfig, parseEnvFile, type WorktreeEntry } from "@devstation/contracts";
import { shellRunner } from "../src/context.ts";
import { PgClientAdmin } from "../src/pg.ts";
import { netProbe } from "../src/ports.ts";
import { cleanEnv, getJson, otlpSink, startService, stopAll, waitFor, type Sink } from "./helpers/apps.ts";
import { startPostgres, type PgContainer } from "./helpers/pg-container.ts";
import { addWorktree, commit } from "./helpers/repo.ts";
import { station, type Station } from "./helpers/setup.ts";

const run = promisify(execFile);

let pgc: PgContainer;
let sink: Sink;
let s: Station;
let a: WorktreeEntry;
let b: WorktreeEntry;

async function columns(database: string): Promise<string[]> {
  const rows = await pgc.query<{ column_name: string }>(
    database,
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'items' ORDER BY ordinal_position",
  );
  return rows.map((r) => r.column_name);
}

function ports(e: WorktreeEntry): { api: number; worker: number } {
  const env = parseEnvFile(fs.readFileSync(path.join(e.path, ENV_FILE_NAME), "utf8"));
  return { api: Number(env.PORT_API), worker: Number(env.PORT_WORKER) };
}

async function migrate(e: WorktreeEntry): Promise<string> {
  const { stdout } = await run(process.execPath, ["src/migrate.ts"], { cwd: e.path, env: cleanEnv() });
  return stdout;
}

beforeAll(async () => {
  pgc = await startPostgres();
  sink = await otlpSink();
  const conn = { host: "127.0.0.1", port: pgc.port, user: "devstation", password: "devstation" };
  s = station({
    config: { ports: { postgres: pgc.port, otlp_http: sink.port }, postgres: { host: "127.0.0.1" } },
    adapters: { pg: new PgClientAdmin(conn), probe: netProbe, runCommand: shellRunner },
  });
}, 180_000);

afterAll(async () => {
  await stopAll();
  await sink.close();
  await pgc.stop();
  fs.rmSync(s.base, { recursive: true, force: true });
});

describe("M2: daemon, registry, ports, databases (module level)", () => {
  it("`repo add` on the fixture app builds its template database", async () => {
    expect(pgc.port).not.toBe(5432);
    const repo = await s.mod.addRepo(s.repo.root);
    expect(repo.template).toMatchObject({ status: "ready", database: "tpl_fixture" });
    const dbs = await pgc.databases();
    expect(dbs.find((d) => d.datname === "tpl_fixture")).toEqual({ datname: "tpl_fixture", datistemplate: true, datallowconn: false });
    expect(dbs.some((d) => d.datname === "tpl_fixture_build")).toBe(false);
    // the primary checkout gets its own clone, migrated and seeded via the template
    const [primary] = await s.mod.list();
    expect(primary?.is_primary).toBe(true);
    const items = await pgc.query<{ name: string }>(primary?.database ?? "", "SELECT name FROM items ORDER BY id");
    expect(items.map((r) => r.name)).toEqual(["alpha", "beta", "gamma"]);
  });

  it("two `worktree create` calls yield two port blocks and two databases, and both fixture apps run at once", async () => {
    a = await s.mod.create("fixture", "feat/a");
    b = await s.mod.create("fixture", "feat/b");
    expect(a.port_base).not.toBe(b.port_base);
    expect(Math.abs((a.port_base ?? 0) - (b.port_base ?? 0))).toBeGreaterThanOrEqual(10);
    expect(a.database).not.toBe(b.database);
    const names = (await pgc.databases()).map((d) => d.datname);
    expect(names).toEqual(expect.arrayContaining([a.database, b.database]));
    for (const e of [a, b]) EnvFileSchema.parse(parseEnvFile(fs.readFileSync(path.join(e.path, ENV_FILE_NAME), "utf8")));

    for (const e of [a, b]) {
      startService(e.path, "api");
      startService(e.path, "worker");
    }
    for (const e of [a, b]) {
      const p = ports(e);
      expect(p.api).toBe(e.port_base);
      await waitFor(() => getJson(p.api, "/healthz"), `api of ${e.id}`);
      await waitFor(() => getJson(p.worker, "/healthz"), `worker of ${e.id}`);
      expect(await getJson(p.api, "/hello")).toEqual({ hello: e.id });
      expect(await getJson(p.api, "/items")).toHaveLength(3);
    }
    const live = await s.mod.liveStatus();
    for (const e of [a, b]) {
      const st = live.find((x) => x.entry.id === e.id);
      expect(st?.services.every((x) => x.listening && !x.foreign_listener)).toBe(true);
      expect(st?.env_file.matches_registry).toBe(true);
      expect(st?.database.exists).toBe(true);
    }
  });

  it("queue isolation: a job enqueued in one worktree is run only by that worktree's worker", async () => {
    const enqueued = (await getJson(ports(a).api, "/jobs", "POST", JSON.stringify({ name: "only-a" }))) as { enqueued: number };
    await getJson(ports(b).api, "/jobs", "POST", JSON.stringify({ name: "only-b" }));
    const done = async (db: string, name: string): Promise<{ worker: string }> => {
      const rows = await pgc.query<{ status: string; worker: string }>(db, "SELECT status, worker FROM jobs WHERE name = $1", [name]);
      const row = rows[0];
      if (row?.status !== "done") throw new Error(`job ${name} is ${row?.status ?? "absent"}`);
      return row;
    };
    expect((await waitFor(() => done(a.database, "only-a"), "job in a")).worker.startsWith(`${a.id}@`)).toBe(true);
    expect((await waitFor(() => done(b.database, "only-b"), "job in b")).worker.startsWith(`${b.id}@`)).toBe(true);
    expect(enqueued.enqueued).toBeGreaterThan(0);
    // neither database ever saw the other's job
    expect(await pgc.query(a.database, "SELECT 1 FROM jobs WHERE name = 'only-b'")).toEqual([]);
    expect(await pgc.query(b.database, "SELECT 1 FROM jobs WHERE name = 'only-a'")).toEqual([]);
  });

  it("a migration applied in one worktree is absent from the other", async () => {
    fs.writeFileSync(path.join(a.path, "migrations", "002_add_color.sql"), "ALTER TABLE items ADD COLUMN color text;\n");
    expect(await migrate(a)).toContain("applied 002_add_color.sql");
    expect(await getJson(ports(a).api, "/schema")).toEqual({ items: ["id", "name", "note", "color"] });
    expect(await getJson(ports(b).api, "/schema")).toEqual({ items: ["id", "name", "note"] });
  });

  it("two worktrees apply conflicting migrations (rename vs drop of one column): both succeed, the template is unchanged", async () => {
    const hashBefore = (await s.mod.listRepos())[0]?.template.input_hash;
    fs.writeFileSync(path.join(a.path, "migrations", "003_rename_note.sql"), "ALTER TABLE items RENAME COLUMN note TO remark;\n");
    fs.writeFileSync(path.join(b.path, "migrations", "002_drop_note.sql"), "ALTER TABLE items DROP COLUMN note;\n");
    expect(await migrate(a)).toContain("applied 003_rename_note.sql");
    expect(await migrate(b)).toContain("applied 002_drop_note.sql");
    expect(await getJson(ports(a).api, "/schema")).toEqual({ items: ["id", "name", "remark", "color"] });
    expect(await getJson(ports(b).api, "/schema")).toEqual({ items: ["id", "name"] });
    // template unchanged: still a template, same input hash, and a fresh clone has the original schema
    expect((await pgc.databases()).find((d) => d.datname === "tpl_fixture")).toMatchObject({ datistemplate: true, datallowconn: false });
    expect((await s.mod.listRepos())[0]?.template.input_hash).toBe(hashBefore);
    const c = await s.mod.create("fixture", "feat/c");
    expect(await columns(c.database)).toEqual(["id", "name", "note"]);
  });

  it("a worktree made with plain `git worktree add` is adopted by reconciliation (scheduled every ≤ 5 minutes)", async () => {
    expect(defaultConfig().jobs.reconcile_minutes).toBeLessThanOrEqual(5);
    const plain = addWorktree(s.repo, "feat/plain");
    const { adopted } = await s.mod.reconcile();
    expect(adopted).toHaveLength(1);
    const e = await s.mod.get(adopted[0] ?? "");
    expect(e).toMatchObject({ path: plain, branch: "feat/plain", status: "active" });
    expect(await columns(e.database)).toEqual(["id", "name", "note"]);
    expect(fs.existsSync(path.join(plain, ENV_FILE_NAME))).toBe(true);
  });

  it("changing a migration on the default branch rebuilds the template; a new worktree gets the new schema, existing ones are untouched", async () => {
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
    commit(s.repo.root, "migrations/002_add_size.sql", "ALTER TABLE items ADD COLUMN size int;\n", "add size");
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: ["fixture"] });
    expect((await pgc.databases()).find((d) => d.datname === "tpl_fixture")).toMatchObject({ datistemplate: true, datallowconn: false });
    const d = await s.mod.create("fixture", "feat/d");
    expect(await columns(d.database)).toEqual(["id", "name", "note", "size"]);
    expect(await columns(a.database)).toEqual(["id", "name", "remark", "color"]);
    expect(await columns(b.database)).toEqual(["id", "name"]);
    // the running apps never noticed
    expect(await getJson(ports(a).api, "/items")).toHaveLength(3);
    expect(await getJson(ports(b).api, "/items")).toHaveLength(3);
    expect(await s.mod.templateCheck()).toEqual({ rebuilt: [] });
  });

  it("db reset re-clones from the current template", async () => {
    await stopAll();
    await s.mod.resetDb(b.id, { fromScratch: false });
    expect(await columns(b.database)).toEqual(["id", "name", "note", "size"]);
  });
});
