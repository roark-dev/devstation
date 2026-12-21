/**
 * `POST /api/telemetry/purge[/preview]`: the one-off agent telemetry purge behind the Settings
 * guard, its audit entry, and the index rebuild that follows. Temp state dir, MemoryStore, the
 * real read path (no agent log locator); nothing touches ~/.devstation or the live store.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  AgentPurgePreviewSchema,
  AgentPurgeResultSchema,
  ApiErrorSchema,
  AuditEntrySchema,
  ROUTES,
  STATE_FILES,
  StoragePanelSchema,
  TOKEN_HEADER,
  TokenSpendOutputSchema,
  type Logger,
  type RouteName,
} from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { createReadPathModule } from "@devstation/read-path";
import { MemoryStore } from "@devstation/store";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { stubModules } from "../src/stubs.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const DAY = 86_400_000;
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const tmpDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-purge-test-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
});

interface Running {
  d: RunningDaemon;
  dir: string;
  store: MemoryStore;
}

async function start(): Promise<Running> {
  const dir = tmp();
  const uiDir = tmp();
  fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><html><head><title>t</title></head><body></body></html>");
  const store = new MemoryStore("devstation-telemetry");
  const d = await startDaemon({
    stateDir: dir,
    port: 0,
    log: quiet,
    jobs: false,
    uiDir,
    store,
    modules: (deps) => ({ ...stubModules(), readPath: createReadPathModule(deps, { locator: null, indexer: { settleMs: 0 } }) }),
  });
  daemons.push(d);
  return { d, dir, store };
}

function request(r: Running, method: string, p: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: r.d.port, path: p, method, headers: { "content-type": "application/json", ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          // HTML
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

async function pageToken(r: Running): Promise<string> {
  const page = await request(r, "GET", "/sessions");
  const m = /<meta name="devstation-token" content="([^"]+)">/.exec(String(page.body));
  if (m?.[1] === undefined) throw new Error("no token in the page");
  return m[1];
}

async function ui(r: Running, name: RouteName, body: unknown): Promise<{ status: number; body: unknown }> {
  const route = ROUTES[name];
  return request(r, route.method, route.path, { body, headers: { origin: r.d.url, [TOKEN_HEADER]: await pageToken(r), "x-devstation-actor": "ui" } });
}

function audit(dir: string) {
  const f = path.join(dir, STATE_FILES.auditLog);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => AuditEntrySchema.parse(JSON.parse(l)));
}

const agentKeys = (s: MemoryStore): string[] => [...s.objects.keys()].filter((k) => k.startsWith("agent/")).toSorted();
const rawBytes = (s: MemoryStore, prefix: string): number => [...s.objects].filter(([k]) => k.startsWith(prefix)).reduce((n, [, v]) => n + v.body.byteLength, 0);

/** The fixtures written 40 days ago and again now: each session has an old and a new half. */
async function seed(r: Running): Promise<{ old: string[]; recent: string[] }> {
  const old = fixtureObjects({ at: new Date(Date.now() - 40 * DAY), sources: ["claude-code", "codex"] });
  const recent = fixtureObjects({ at: new Date(), sources: ["claude-code", "codex"] });
  for (const o of [...old, ...recent]) await r.store.put(o.key, o.body);
  await r.d.modules.readPath.rebuildIndex();
  return { old: old.map((o) => o.key), recent: recent.map((o) => o.key) };
}

describe("agent telemetry purge (guarded like the Settings writes)", () => {
  it("refuses another origin, no Origin (the CLI), no or a wrong token, and a foreign Host; nothing is deleted", async () => {
    const r = await start();
    await seed(r);
    const before = agentKeys(r.store);
    const token = await pageToken(r);
    const body = { older_than_days: 1 };
    const cases: Record<string, Record<string, string>> = {
      "other origin": { origin: "http://evil.example", [TOKEN_HEADER]: token },
      "no origin": { [TOKEN_HEADER]: token },
      "no token": { origin: r.d.url },
      "wrong token": { origin: r.d.url, [TOKEN_HEADER]: `${token}x` },
      "foreign host": { origin: r.d.url, [TOKEN_HEADER]: token, host: `evil.example:${r.d.port}` },
    };
    for (const [what, headers] of Object.entries(cases)) {
      for (const p of [ROUTES.agentPurge.path, ROUTES.agentPurgePreview.path]) {
        const res = await request(r, "POST", p, { body, headers });
        expect(res.status, `${what} ${p}`).toBe(403);
        expect(ApiErrorSchema.parse(res.body).error.code).toBe("forbidden");
      }
    }
    expect(agentKeys(r.store)).toEqual(before);
    expect(audit(r.dir).filter((e) => e.action === "agentPurge").every((e) => !e.ok)).toBe(true);
  });

  it("refuses fewer than 1 day (400) and deletes nothing", async () => {
    const r = await start();
    await seed(r);
    const before = agentKeys(r.store);
    for (const days of [0, -3, 0.5]) {
      expect((await ui(r, "agentPurge", { older_than_days: days })).status).toBe(400);
      expect((await ui(r, "agentPurgePreview", { older_than_days: days })).status).toBe(400);
    }
    expect(agentKeys(r.store)).toEqual(before);
  });

  it("preview, then purge: deletes exactly the previewed objects, rebuilds the index (partly purged sessions keep their newer half), re-accounts storage and audits counts and bytes", async () => {
    const r = await start();
    const { old, recent } = await seed(r);
    const spend = async () => TokenSpendOutputSchema.parse((await ui(r, "tokenSpend", { group_by: "tool", from: new Date(Date.now() - 60 * DAY).toISOString() })).body);
    const before = await spend();
    const oldBytes = old.reduce((n, k) => n + (r.store.objects.get(k)?.body.byteLength ?? 0), 0);

    const preview = AgentPurgePreviewSchema.parse((await ui(r, "agentPurgePreview", { older_than_days: 30 })).body);
    expect(preview.total).toEqual({ objects: old.length, bytes: oldBytes });
    expect(preview.areas.map((a) => a.area).toSorted()).toEqual([...new Set(old.map((k) => k.split("/").slice(0, 3).join("/")))].toSorted());
    expect(agentKeys(r.store)).toEqual([...old, ...recent].toSorted()); // a preview deletes nothing

    const res = await ui(r, "agentPurge", { older_than_days: 30 });
    expect(res.status).toBe(200);
    const out = AgentPurgeResultSchema.parse(res.body);
    expect(out.deleted.total).toEqual(preview.total);
    expect(out.deleted.areas).toEqual(preview.areas);
    expect(agentKeys(r.store)).toEqual(recent.toSorted());

    // Index: the session survives on its recent half, so its totals (and the rollups behind token_spend) halve.
    const after = await spend();
    expect(before.totals.input_tokens).toBeGreaterThan(0);
    expect(after.totals.input_tokens * 2).toBe(before.totals.input_tokens);
    expect(after.totals.cost_usd * 2).toBeCloseTo(before.totals.cost_usd, 6);
    const list = (await ui(r, "telemetryList", { kind: "agent", from: new Date(Date.now() - 60 * DAY).toISOString() })).body as { items: { session_id: string }[] };
    expect(list.items.map((i) => i.session_id)).toContain(CLAUDE_SESSION);

    // Storage reflects the deletion at once.
    const storage = StoragePanelSchema.parse((await request(r, "GET", ROUTES.storage.path)).body);
    expect(storage.agent.bytes).toBe(rawBytes(r.store, "agent/"));

    const [entry] = audit(r.dir).filter((e) => e.action === "agentPurge" && e.ok);
    expect(entry).toMatchObject({ actor: "ui", ok: true, detail: { older_than_days: 30, tool: null, objects: old.length, bytes: oldBytes } });
    expect(entry?.detail).toHaveProperty("sessions_written");
  });

  it("a session whose objects are all purged leaves the index (summary, detail, rollups)", async () => {
    const r = await start();
    for (const o of fixtureObjects({ at: new Date(Date.now() - 40 * DAY), sources: ["claude-code"] })) await r.store.put(o.key, o.body);
    await r.d.modules.readPath.rebuildIndex();
    const indexKeys = (): string[] => [...r.store.objects.keys()].filter((k) => /^index\/(agent|session|spend)\//.test(k));
    expect(indexKeys().length).toBeGreaterThan(0);
    await ui(r, "agentPurge", { older_than_days: 30 });
    expect(agentKeys(r.store)).toEqual([]);
    expect(indexKeys()).toEqual([]);
    const list = (await ui(r, "telemetryList", { kind: "agent", from: new Date(Date.now() - 60 * DAY).toISOString() })).body as { items: unknown[] };
    expect(list.items).toEqual([]);
  });

  it("per tool: only that tool's objects go", async () => {
    const r = await start();
    const { old } = await seed(r);
    const out = AgentPurgeResultSchema.parse((await ui(r, "agentPurge", { older_than_days: 30, tool: "codex" })).body);
    expect(out.deleted.total.objects).toBe(old.filter((k) => k.startsWith("agent/codex/")).length);
    expect(agentKeys(r.store).filter((k) => old.includes(k)).every((k) => k.startsWith("agent/claude-code/"))).toBe(true);
  });
});
