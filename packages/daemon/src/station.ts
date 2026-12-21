/**
 * An isolated station for `devstation e2e` and the daemon-level tests: a temp state dir and HOME,
 * free ports (never the canonical ones, which other projects hold on this machine), a unique
 * Compose project, and devstationd either in-process or as a child process (so a test can kill
 * it). `teardown()` removes everything it created: processes, containers, volumes, temp dirs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import {
  ConfigSchema,
  ROUTES,
  STATE_FILES,
  type DevstationConfig,
  type DevstationConfigInput,
  type Logger,
  type RouteName,
} from "@devstation/contracts";
import { execFileRunner } from "@devstation/ingest";
import { homeLocator } from "@devstation/read-path";
import { S3Store } from "@devstation/store";
import type { z } from "zod";
import { runCli, type CliIo } from "./cli.ts";
import { startDaemon, type RunningDaemon } from "./daemon.ts";

/** Ports other projects hold on this machine, and the canonical ones: never used by a station. */
const RESERVED = new Set([4317, 4318, 4700, 5432, 9000, 9001, 9324]);

function listenFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => {
      resolve(false);
    });
    s.listen(port, "127.0.0.1", () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

/** An ephemeral port that is free on 127.0.0.1 now and not reserved or already taken. */
export async function freePort(taken: Set<number> = new Set()): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const a = s.address();
        s.close(() => {
          resolve(typeof a === "object" && a !== null ? a.port : 0);
        });
      });
    });
    if (port > 0 && !RESERVED.has(port) && !taken.has(port) && (await listenFree(port))) {
      taken.add(port);
      return port;
    }
  }
}

export const quietLog: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Fast jobs and a 1-second collector batch, so a station answers within seconds. */
export const FAST: DevstationConfigInput = {
  collector: { batch_seconds: 1 },
  jobs: { indexer_seconds: 2, health_seconds: 2, storage_accounting_minutes: 2 / 60, reconcile_minutes: 1, template_check_minutes: 1 },
};

export interface StationOptions {
  log?: Logger;
  /** Merged over `FAST` and the station's ports. */
  config?: DevstationConfigInput;
  /** Indexer settle window for the in-process daemon (production default 60 s). */
  settleMs?: number;
  uiDir?: string | null;
  /** In-process daemon: bring the stack up at start, as devstationd does (default true). */
  upOnStart?: boolean;
  /** Run devstationd as `node <entry>` with these extra env vars instead of in-process. */
  child?: { entry: string; env?: Record<string, string> };
}

type Body<N extends RouteName> = (typeof ROUTES)[N]["request"] extends z.ZodType ? z.input<(typeof ROUTES)[N]["request"]> : undefined;
type Result<N extends RouteName> = z.output<(typeof ROUTES)[N]["response"]>;

export class ApiFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Station {
  base: string;
  stateDir: string;
  home: string;
  project: string;
  config: DevstationConfig;
  url: string;
  store: S3Store;
  /** The in-process daemon (null when it runs as a child process). */
  daemon: RunningDaemon | null;
  /** The child daemon's log lines (child mode). */
  childLog: string[];
  api<N extends RouteName>(name: N, params?: Record<string, string>, body?: Body<N>): Promise<Result<N>>;
  /** Runs the `devstation` CLI against this station. */
  cli(argv: readonly string[], cwd?: string): Promise<{ code: number; out: string; err: string }>;
  /** Runs SQL on the station's Postgres (maintenance database unless named). */
  sql<R extends pg.QueryResultRow>(text: string, params?: unknown[], database?: string): Promise<R[]>;
  /** Child mode: SIGKILLs the daemon (no cleanup runs). */
  killDaemon(): Promise<void>;
  /** Child mode: starts the daemon again on the same state dir and waits for it to answer. */
  startDaemonAgain(env?: Record<string, string>): Promise<void>;
  /** Waits until the stack reports every service healthy (child mode brings it up at start). */
  waitReady(timeoutMs?: number): Promise<void>;
  /** `docker compose stop|start <service>` on this station's own project. */
  compose(args: readonly string[]): Promise<void>;
  teardown(): Promise<void>;
}

async function waitUntil(what: string, fn: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function startStation(opts: StationOptions = {}): Promise<Station> {
  const log = opts.log ?? quietLog;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "devstation-station-")));
  const stateDir = path.join(base, "state");
  const home = path.join(base, "home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const taken = new Set<number>();
  const ports = {
    otlp_http: await freePort(taken),
    otlp_grpc: await freePort(taken),
    daemon: await freePort(taken),
    postgres: await freePort(taken),
    store_console: await freePort(taken),
  };
  const storePort = await freePort(taken);
  const queuePort = await freePort(taken);
  const extra = opts.config ?? {};
  const config = ConfigSchema.parse({
    ...FAST,
    ...extra,
    ports,
    store: { endpoint: `http://127.0.0.1:${storePort}`, ...extra.store },
    queue: { endpoint: `http://127.0.0.1:${queuePort}`, ...extra.queue },
    collector: { ...FAST.collector, ...extra.collector },
    jobs: { ...FAST.jobs, ...extra.jobs },
  });
  fs.writeFileSync(path.join(stateDir, STATE_FILES.config), `${JSON.stringify(config, null, 2)}\n`);
  const project = `devstation-station-${crypto.randomBytes(4).toString("hex")}`;
  const url = `http://127.0.0.1:${config.ports.daemon}`;
  const store = new S3Store(config.store);
  const childLog: string[] = [];

  let daemon: RunningDaemon | null = null;
  let child: ChildProcess | null = null;
  const childEnv = (env: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(?:OTEL_|DEVSTATION_|PORT_|GIT_)/.test(k) && k !== "DATABASE_URL" && k !== "TRACEPARENT") e[k] = v;
    // The temp HOME hides the user's Docker CLI config (compose plugin, colima context): point at it, read-only.
    const dockerConfig = process.env.DOCKER_CONFIG ?? path.join(os.homedir(), ".docker");
    return { ...e, HOME: home, DOCKER_CONFIG: dockerConfig, DEVSTATION_HOME: stateDir, DEVSTATION_COMPOSE_PROJECT: project, ...opts.child?.env, ...env };
  };
  const keep = (b: Buffer): void => {
    for (const l of b.toString("utf8").split("\n")) if (l !== "") childLog.push(l);
    if (childLog.length > 2000) childLog.splice(0, childLog.length - 2000);
  };
  const health = async (): Promise<boolean> => (await fetch(`${url}/api/health`)).ok;

  async function launch(env?: Record<string, string>): Promise<void> {
    if (opts.child === undefined) {
      daemon = await startDaemon({
        stateDir,
        config,
        log,
        uiDir: opts.uiDir ?? null,
        upOnStart: opts.upOnStart ?? true,
        moduleOptions: { ingest: { project, home }, readPath: { indexer: { settleMs: opts.settleMs ?? 5_000 }, locator: homeLocator(home, stateDir) } },
      });
      return;
    }
    const c = spawn(process.execPath, [opts.child.entry], { env: childEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.on("data", keep);
    c.stderr.on("data", keep);
    child = c;
    await waitUntil("devstationd to answer", health, 30_000);
  }

  async function killDaemon(): Promise<void> {
    const c = child;
    if (c === null) throw new Error("killDaemon needs a child-process daemon");
    if (c.exitCode === null && c.signalCode === null) {
      const exited = new Promise((r) => c.once("exit", r));
      c.kill("SIGKILL");
      await exited;
    }
    child = null;
  }

  await launch();
  const s: Station = {
    base,
    stateDir,
    home,
    project,
    config,
    url,
    store,
    get daemon() {
      return daemon;
    },
    childLog,
    async api(name, params = {}, body) {
      const route = ROUTES[name];
      const p = route.path.replace(/:(\w+)/g, (_m, k: string) => encodeURIComponent(params[k] ?? ""));
      const res = await fetch(`${url}${p}`, {
        method: route.method,
        headers: { "content-type": "application/json", "x-devstation-actor": "cli" },
        body: route.method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      });
      const json: unknown = await res.json();
      if (!res.ok) throw new ApiFailure(res.status, `${name}: HTTP ${res.status} ${JSON.stringify(json)}`);
      return route.response.parse(json) as Result<typeof name>;
    },
    async cli(argv, cwd = base) {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = {
        out: (x) => out.push(x),
        err: (x) => err.push(x),
        env: { DEVSTATION_HOME: stateDir, HOME: home },
        cwd,
        fetch,
        spawnDaemon: () => {
          throw new Error("the station's daemon is already running");
        },
        openUrl: () => undefined,
      };
      const code = await runCli(argv, io);
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
    async sql<R extends pg.QueryResultRow>(text: string, params: unknown[] = [], database = "postgres"): Promise<R[]> {
      const c = new pg.Client({ host: "127.0.0.1", port: config.ports.postgres, user: config.postgres.user, password: config.postgres.password, database });
      await c.connect();
      try {
        return (await c.query<R>(text, params)).rows;
      } finally {
        await c.end();
      }
    },
    killDaemon,
    startDaemonAgain: (env) => launch(env),
    async waitReady(timeoutMs = 180_000) {
      let last = "";
      try {
        await waitUntil(
          "the stack to come up",
          async () => {
            const st = await s.api("stackStatus");
            last = JSON.stringify(st);
            return st.running && st.services.every((x) => x.ok);
          },
          timeoutMs,
        );
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\nlast status: ${last}\ndaemon log:\n${childLog.slice(-25).join("\n")}`, { cause: err });
      }
    },
    async compose(args) {
      const r = await execFileRunner("docker", ["compose", "-p", project, ...args], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`docker compose ${args.join(" ")}: ${r.stderr.trim()}`);
    },
    async teardown() {
      if (daemon !== null) await daemon.stop().catch(() => undefined);
      if (child !== null) await killDaemon().catch(() => undefined);
      // Removes only this station's project: its containers, network and named volumes.
      await execFileRunner("docker", ["compose", "-p", project, "down", "-v", "--remove-orphans", "--timeout", "5"], { timeoutMs: 120_000 });
      store.client.destroy();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
  return s;
}
