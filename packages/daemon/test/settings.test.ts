/**
 * Settings at daemon level: `GET/PATCH /api/config`, the retention preview, live apply, restart,
 * the origin + token guard, and the notifications switch. Every daemon runs on a temp state dir
 * with a MemoryStore and stub modules (the real ingest module only for lifecycle rules), so
 * nothing touches ~/.devstation or the live stack.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import {
  ApiErrorSchema,
  ConfigPatchResponseSchema,
  ConfigPreviewSchema,
  ConfigSchema,
  ConfigViewSchema,
  DaemonRestartResponseSchema,
  ROUTES,
  STATE_FILES,
  TOKEN_HEADER,
  applySettings,
  defaultConfig,
  hourPartition,
  type DevstationConfig,
  type Logger,
  type ModuleDeps,
  type RouteName,
  type SettingPath,
} from "@devstation/contracts";
import { createIngestModule, lifecycleRules } from "@devstation/ingest";
import { MemoryStore } from "@devstation/store";
import { loadConfig } from "../src/config.ts";
import { startDaemon, type RunningDaemon, type StartOptions } from "../src/daemon.ts";
import { SettingsService } from "../src/settings.ts";
import { freePort } from "../src/station.ts";
import { stubModules } from "../src/stubs.ts";
import { collectEvents } from "./helpers/sse.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const DAY = 86_400_000;
const tmpDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-settings-test-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** A minimal built UI: the daemon injects its token into this page. */
function uiDir(): string {
  const d = tmp();
  fs.writeFileSync(path.join(d, "index.html"), "<!doctype html><html><head><title>t</title></head><body></body></html>");
  return d;
}

interface Running {
  d: RunningDaemon;
  dir: string;
  store: MemoryStore;
  deps: () => ModuleDeps;
  origin: string;
}

const daemons: RunningDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
});

async function start(over: Partial<StartOptions> & { dir?: string; store?: MemoryStore } = {}): Promise<Running> {
  const dir = over.dir ?? tmp();
  const store = over.store ?? new MemoryStore("devstation-telemetry");
  let captured: ModuleDeps | null = null;
  const d = await startDaemon({
    stateDir: dir,
    port: 0,
    log: quiet,
    jobs: false,
    uiDir: uiDir(),
    store,
    // The real ingest module for lifecycle rules only (nothing here runs Docker); stubs elsewhere.
    modules: (deps) => {
      captured = deps;
      const stubs = stubModules();
      const ingest = createIngestModule(deps, { project: "settings-unit", home: dir });
      return { ...stubs, ingest: { ...stubs.ingest, applyRetention: () => ingest.applyRetention(), sweepRetention: () => ingest.sweepRetention() } };
    },
    ...over,
  });
  daemons.push(d);
  return {
    d,
    dir,
    store,
    deps: () => {
      if (captured === null) throw new Error("modules not built");
      return captured;
    },
    origin: d.url,
  };
}

interface Reply {
  status: number;
  body: unknown;
}

/** Raw HTTP so a test controls Origin and Host exactly. */
function request(r: Running, method: string, p: string, opts: { body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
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
          // HTML or empty
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

/** The token as the UI gets it: from the page the daemon serves. */
async function pageToken(r: Running): Promise<string> {
  const page = await request(r, "GET", "/settings");
  const m = /<meta name="devstation-token" content="([^"]+)">/.exec(String(page.body));
  if (m?.[1] === undefined) throw new Error(`no token in the page: ${String(page.body)}`);
  return m[1];
}

async function ui(r: Running, name: RouteName, body?: unknown): Promise<Reply> {
  const route = ROUTES[name];
  return request(r, route.method, route.path, { body, headers: { origin: r.origin, [TOKEN_HEADER]: await pageToken(r), "x-devstation-actor": "ui" } });
}

const fileText = (dir: string): string | null => {
  const f = path.join(dir, STATE_FILES.config);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
};

describe("GET /api/config", () => {
  it("shows saved, running and default config with credentials redacted; notifications off; nothing pending", async () => {
    const r = await start();
    const res = await request(r, "GET", "/api/config");
    expect(res.status).toBe(200);
    const v = ConfigViewSchema.parse(res.body);
    expect(v.file).toBe(path.join(r.dir, STATE_FILES.config));
    expect(v.saved.notifications.enabled).toBe(false);
    expect(v.overrides).toEqual({});
    expect(v.restart_pending).toEqual([]);
    expect(v.supervised).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(defaultConfig().store.secret_access_key);
    expect(v.running.store.secret_access_key).toBe("••••");
  });

  it("/api/system no longer ships credentials either", async () => {
    const r = await start();
    const res = await request(r, "GET", "/api/system");
    expect(JSON.stringify(res.body)).not.toContain(defaultConfig().store.secret_access_key);
  });
});

describe("PATCH /api/config persistence", () => {
  it("writes only overrides, atomically, keeps a backup, audits, and the settings survive a daemon restart", async () => {
    const dir = tmp();
    const previous = `${JSON.stringify({ reaper: { idle_hours: 72 } }, null, 2)}\n`;
    fs.writeFileSync(path.join(dir, STATE_FILES.config), previous);
    const r = await start({ dir });
    const res = await ui(r, "configPatch", { set: { "retention.app_days": 30, "notifications.enabled": true, "warnings.bucket_gb": 20 } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const out = ConfigPatchResponseSchema.parse(res.body);
    expect(out.changes.map((c) => c.path).toSorted()).toEqual(["notifications.enabled", "retention.app_days"]);
    expect(out.restart_required).toBe(false);
    // bucket_gb equals its default, so it is not an override
    expect(JSON.parse(fileText(dir) ?? "")).toEqual({ retention: { app_days: 30 }, reaper: { idle_hours: 72 }, notifications: { enabled: true } });
    expect(fs.readFileSync(path.join(dir, `${STATE_FILES.config}.bak`), "utf8")).toBe(previous);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const audit = fs.readFileSync(path.join(dir, STATE_FILES.auditLog), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(audit.at(-1)).toMatchObject({ actor: "ui", action: "configPatch", ok: true, detail: { changes: expect.arrayContaining([expect.objectContaining({ path: "retention.app_days", from: 14, to: 30 })]) as unknown } });

    await r.d.stop();
    daemons.splice(daemons.indexOf(r.d), 1);
    const again = await start({ dir });
    const v = ConfigViewSchema.parse((await request(again, "GET", "/api/config")).body);
    expect(v.running.retention.app_days).toBe(30);
    expect(v.running.notifications.enabled).toBe(true);
    expect(v.running.reaper.idle_hours).toBe(72);
  });

  it("rejects invalid values with an error per field and leaves the file as it was", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, STATE_FILES.config), '{"retention":{"agent_days":400}}\n');
    const r = await start({ dir });
    const before = fileText(dir);
    const res = await ui(r, "configPatch", { set: { "retention.agent_days": -3, "ports.daemon": 99_999, "notifications.enabled": "yes" } });
    expect(res.status).toBe(400);
    const err = ApiErrorSchema.parse(res.body);
    expect(Object.keys((err.error.details as { fields: Record<string, string> }).fields).toSorted()).toEqual(["notifications.enabled", "ports.daemon", "retention.agent_days"]);
    expect(fileText(dir)).toBe(before);
    expect(fs.existsSync(path.join(dir, `${STATE_FILES.config}.bak`))).toBe(false);
    // an unknown or credential path is refused by the request schema
    expect((await ui(r, "configPatch", { set: { "store.secret_access_key": "x" } })).status).toBe(400);
    expect(fileText(dir)).toBe(before);
  });
});

function service(dir: string, running: DevstationConfig = loadConfig(dir)): SettingsService {
  return new SettingsService({
    stateDir: dir,
    running,
    store: new MemoryStore("b"),
    applyRetention: () => Promise.resolve({ applied: true, read_back: true, error: null }),
    clock: { now: () => new Date() },
    isPortFree: () => Promise.resolve(true),
    supervised: false,
    log: quiet,
  });
}

describe("SettingsService (persist → load)", () => {
  const editable = fc.record({
    days: fc.integer({ min: 15, max: 3650 }),
    app: fc.integer({ min: 15, max: 400 }),
    gb: fc.double({ min: 0.5, max: 1e4, noNaN: true, noDefaultInfinity: true }),
    cap: fc.integer({ min: 8 * 1024, max: 1e7 }),
    notify: fc.boolean(),
    port: fc.integer({ min: 20_000, max: 40_000 }),
  });
  const patchOf = fc.tuple(editable, fc.subarray<SettingPath>(["retention.agent_days", "retention.app_days", "warnings.bucket_gb", "mcp.response_cap_bytes", "notifications.enabled", "ports.daemon"], { minLength: 1 })).map(([v, keys]) => {
    const all: Partial<Record<SettingPath, number | boolean>> = {
      "retention.agent_days": Math.max(v.days, 365),
      "retention.app_days": v.app,
      "warnings.bucket_gb": v.gb,
      "mcp.response_cap_bytes": v.cap,
      "notifications.enabled": v.notify,
      "ports.daemon": v.port,
    };
    return Object.fromEntries(keys.map((k) => [k, all[k]])) as Partial<Record<SettingPath, number | boolean>>;
  });


  it("property: any valid partial patch round-trips through persist → load", async () => {
    await fc.assert(
      fc.property(patchOf, async (set) => {
        const dir = tmp();
        const out = await service(dir).patch({ set, confirm_retention_decrease: false });
        const expected = applySettings(defaultConfig(), set);
        if (!expected.ok) throw new Error("generator made an invalid patch");
        expect(loadConfig(dir)).toEqual(expected.config);
        expect(out.changes).toEqual(expected.changes);
      }),
      { numRuns: 40 },
    );
  });

  it("property: an invalid value never changes the file", async () => {
    const bad = fc.oneof(
      fc.record({ k: fc.constant<SettingPath>("retention.agent_days"), v: fc.oneof(fc.integer({ max: 0 }), fc.constant(2.5), fc.string()) }),
      fc.record({ k: fc.constant<SettingPath>("ports.postgres"), v: fc.oneof(fc.integer({ min: 65_536 }), fc.constant(4700), fc.constant(41_001)) }),
      fc.record({ k: fc.constant<SettingPath>("warnings.free_disk_gb"), v: fc.oneof(fc.double({ max: 0, noNaN: true }), fc.boolean()) }),
      fc.record({ k: fc.constant<SettingPath>("store.endpoint"), v: fc.oneof(fc.constant("nope"), fc.constant(""), fc.integer()) }),
    );
    const dir = tmp();
    fs.writeFileSync(path.join(dir, STATE_FILES.config), '{"mcp":{"response_cap_bytes":9000}}\n');
    const before = fileText(dir);
    const s = service(dir);
    await fc.assert(
      fc.property(bad, async ({ k, v }) => {
        await expect(s.patch({ set: { [k]: v }, confirm_retention_decrease: true })).rejects.toThrow();
        expect(fileText(dir)).toBe(before);
      }),
      { numRuns: 60 },
    );
  });
});

describe("shortening retention", () => {
  const NOW = Date.now();
  const ago = (days: number): string => hourPartition(new Date(NOW - days * DAY));

  async function seeded(): Promise<Running> {
    const store = new MemoryStore("devstation-telemetry");
    await store.put(`agent/claude-code/logs/${ago(100)}/a.json.gz`, "x".repeat(500));
    await store.put(`agent/codex/traces/${ago(200)}/b.json.gz`, "x".repeat(70));
    await store.put(`agent/codex/traces/${ago(2)}/c.json.gz`, "x".repeat(9));
    return start({ store });
  }

  it("previews what would be deleted, refuses to save without confirmation, saves with it", async () => {
    const r = await seeded();
    const before = fileText(r.dir);
    const preview = await ui(r, "configPreview", { set: { "retention.agent_days": 30 } });
    expect(preview.status).toBe(200);
    const p = ConfigPreviewSchema.parse(preview.body);
    expect(p.needs_confirmation).toBe(true);
    expect(p.retention?.total).toEqual({ objects: 2, bytes: 570 });
    expect(p.retention?.areas).toEqual([
      { area: "agent/claude-code/logs", objects: 1, bytes: 500 },
      { area: "agent/codex/traces", objects: 1, bytes: 70 },
    ]);
    expect(fileText(r.dir)).toBe(before);

    const refused = await ui(r, "configPatch", { set: { "retention.agent_days": 30 } });
    expect(refused.status).toBe(409);
    expect(ApiErrorSchema.parse(refused.body).error.message).toMatch(/confirm/);
    expect(fileText(r.dir)).toBe(before);
    expect((await r.store.list("agent/")).length).toBe(3);

    const ok = await ui(r, "configPatch", { set: { "retention.agent_days": 30 }, confirm_retention_decrease: true });
    expect(ok.status).toBe(200);
    expect(JSON.parse(fileText(r.dir) ?? "")).toEqual({ retention: { agent_days: 30 } });
  });

  it("a longer retention needs no confirmation and previews nothing", async () => {
    const r = await seeded();
    const p = ConfigPreviewSchema.parse((await ui(r, "configPreview", { set: { "retention.agent_days": 400 } })).body);
    expect(p).toMatchObject({ needs_confirmation: false, retention: null });
    expect((await ui(r, "configPatch", { set: { "retention.agent_days": 400 } })).status).toBe(200);
  });

  it("re-applies the bucket lifecycle rules live, and the sweeper then uses the new days", async () => {
    const r = await seeded();
    const res = ConfigPatchResponseSchema.parse((await ui(r, "configPatch", { set: { "retention.agent_days": 30 }, confirm_retention_decrease: true })).body);
    expect(res.lifecycle).toEqual({ applied: true, read_back: true, error: null });
    expect(await r.store.getLifecycle()).toEqual(lifecycleRules(ConfigSchema.parse({ retention: { agent_days: 30 } })));
    expect(await r.d.modules.ingest.sweepRetention()).toEqual({ deleted: 2 });
    expect((await r.store.list("agent/")).map((o) => o.key)).toEqual([`agent/codex/traces/${ago(2)}/c.json.gz`]);
  });
});

describe("live apply and restart", () => {
  it("warnings, MCP limits and notifications apply to the running daemon at once", async () => {
    const r = await start();
    const res = ConfigPatchResponseSchema.parse((await ui(r, "configPatch", { set: { "warnings.bucket_gb": 5, "mcp.response_cap_bytes": 9000, "notifications.enabled": true } })).body);
    expect(res.restart_required).toBe(false);
    expect(res.lifecycle).toBeNull();
    // the modules' config object is the running config
    expect(r.deps().config.warnings.bucket_gb).toBe(5);
    expect(r.deps().config.mcp.response_cap_bytes).toBe(9000);
    expect(r.deps().config.notifications.enabled).toBe(true);
  });

  it("ports are saved for the next start, the response says a restart is needed, and a taken port is refused", async () => {
    const r = await start();
    const holder = net.createServer();
    const taken = await freePort();
    await new Promise<void>((resolve) => holder.listen(taken, "127.0.0.1", resolve));
    try {
      const refused = await ui(r, "configPatch", { set: { "ports.postgres": taken } });
      expect(refused.status).toBe(400);
      expect((ApiErrorSchema.parse(refused.body).error.details as { fields: Record<string, string> }).fields["ports.postgres"]).toMatch(/in use/);
      expect(fileText(r.dir)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => holder.close(() => { resolve(); }));
    }
    const free = await freePort();
    const res = ConfigPatchResponseSchema.parse((await ui(r, "configPatch", { set: { "ports.postgres": free } })).body);
    expect(res.restart_required).toBe(true);
    expect(res.view.restart_pending).toEqual([{ path: "ports.postgres", from: 5432, to: free, apply: "restart" }]);
    expect(r.deps().config.ports.postgres).toBe(5432);
    expect(loadConfig(r.dir).ports.postgres).toBe(free);
  });

  it("restart: outside the LaunchAgent it says what to run and keeps running", async () => {
    const r = await start();
    const out = DaemonRestartResponseSchema.parse((await ui(r, "daemonRestart", {})).body);
    expect(out).toMatchObject({ restarting: false, supervised: false });
    expect(out.message).toMatch(/LaunchAgent/);
    expect((await request(r, "GET", "/api/health")).status).toBe(200);
  });

  it("restart: under the LaunchAgent it answers first, then asks the supervisor to restart", async () => {
    const restart = vi.fn();
    const r = await start({ supervisor: { supervised: true, restart } });
    expect(ConfigViewSchema.parse((await request(r, "GET", "/api/config")).body).supervised).toBe(true);
    const out = DaemonRestartResponseSchema.parse((await ui(r, "daemonRestart", {})).body);
    expect(out).toMatchObject({ restarting: true, supervised: true });
    await vi.waitFor(() => {
      expect(restart).toHaveBeenCalledTimes(1);
    });
  });
});

describe("write guard (origin + token)", () => {
  it("refuses settings writes from another origin, without Origin, without or with a wrong token, or with a foreign Host", async () => {
    const r = await start();
    const token = await pageToken(r);
    const body = { set: { "notifications.enabled": true } };
    const cases: Record<string, Record<string, string>> = {
      "other origin": { origin: "http://evil.example", [TOKEN_HEADER]: token },
      "no origin": { [TOKEN_HEADER]: token },
      "no token": { origin: r.origin },
      "wrong token": { origin: r.origin, [TOKEN_HEADER]: `${token}x` },
      "foreign host (DNS rebinding)": { origin: r.origin, [TOKEN_HEADER]: token, host: `evil.example:${r.d.port}` },
    };
    for (const [what, headers] of Object.entries(cases)) {
      const res = await request(r, "PATCH", "/api/config", { body, headers });
      expect(res.status, what).toBe(403);
      expect(ApiErrorSchema.parse(res.body).error.code, what).toBe("forbidden");
    }
    expect((await request(r, "POST", "/api/config/preview", { body, headers: { origin: r.origin } })).status).toBe(403);
    expect((await request(r, "POST", "/api/daemon/restart", { body: {}, headers: { origin: "http://evil.example", [TOKEN_HEADER]: token } })).status).toBe(403);
    expect(fileText(r.dir)).toBeNull();
    // localhost is the same daemon
    const viaLocalhost = await request(r, "PATCH", "/api/config", { body, headers: { origin: `http://localhost:${r.d.port}`, host: `localhost:${r.d.port}`, [TOKEN_HEADER]: token } });
    expect(viaLocalhost.status).toBe(200);
  });

  it("a page served under a foreign Host gets no token", async () => {
    const r = await start();
    const page = await request(r, "GET", "/", { headers: { host: "evil.example" } });
    expect(String(page.body)).not.toContain("devstation-token");
  });

  it("refuses any cross-origin write, while the CLI (no Origin) keeps working", async () => {
    const r = await start();
    const cross = await request(r, "POST", "/api/reap", { body: { dry_run: true }, headers: { origin: "http://evil.example" } });
    expect(cross.status).toBe(403);
    const cli = await request(r, "POST", "/api/reap", { body: { dry_run: true } });
    expect(cli.status).toBe(501); // stub module: reached the handler
  });
});

describe("legacy /system", () => {
  it("redirects to /settings, keeping the query", async () => {
    const r = await start();
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: r.d.port, path: "/system?x=1" }, resolve).on("error", reject);
    });
    res.resume();
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe("/settings?x=1");
  });
});

describe("notifications switch", () => {
  it("off (the default): no notification events and no banners, while the overview keeps its warnings; on: notifications flow", async () => {
    const r = await start();
    const events = await collectEvents(r.d.url);
    try {
      r.deps().notify({ level: "warning", title: "Collector's sending queue is growing", body: "b", link: "/" });
      const o = (await request(r, "GET", "/api/overview")).body as { pipeline: { warnings: unknown[] } };
      expect(o.pipeline.warnings.length).toBeGreaterThan(0);
      await new Promise((res) => setTimeout(res, 100));
      expect(events.events.filter((e) => e.type === "notification")).toEqual([]);

      expect((await ui(r, "configPatch", { set: { "notifications.enabled": true } })).status).toBe(200);
      r.deps().notify({ level: "warning", title: "now on", body: "b", link: "/" });
      await vi.waitFor(() => {
        expect(events.events.flatMap((e) => (e.type === "notification" ? [e.notification.title] : []))).toEqual(["now on"]);
      });
    } finally {
      events.close();
    }
  });
});
