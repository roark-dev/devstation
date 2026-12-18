/**
 * Daemon assembly: config, store, modules, scheduler, HTTP server. `startDaemon` is what
 * `devstationd` runs and what tests call with a temporary state dir and port 0.
 */
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import path from "node:path";
import type { DevstationConfig, Logger, ModuleDeps, Modules } from "@devstation/contracts";
import { S3Store } from "@devstation/store";
import { loadConfig } from "./config.ts";
import { EventBus } from "./events.ts";
import { Scheduler } from "./scheduler.ts";
import { createServer } from "./server.ts";
import { stubModules } from "./stubs.ts";

export const VERSION = "0.1.0";

export function jsonLogger(stream: NodeJS.WritableStream = process.stderr): Logger {
  const line = (level: string, msg: string, fields?: Record<string, unknown>): void => {
    stream.write(`${JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields })}\n`);
  };
  return {
    info: (m, f) => {
      line("info", m, f);
    },
    warn: (m, f) => {
      line("warn", m, f);
    },
    error: (m, f) => {
      line("error", m, f);
    },
  };
}

export interface StartOptions {
  stateDir: string;
  /** Overrides config.ports.daemon; 0 picks a free port (tests). */
  port?: number;
  config?: DevstationConfig;
  /** Build real modules from deps; defaults to stubs. Phase 2 passes the track factories. */
  modules?: (deps: ModuleDeps) => Modules;
  log?: Logger;
  uiDir?: string | null;
  /** Start background jobs (default true). */
  jobs?: boolean;
}

export interface RunningDaemon {
  port: number;
  url: string;
  server: http.Server;
  scheduler: Scheduler;
  events: EventBus;
  modules: Modules;
  stop(): Promise<void>;
}

/** Resolves true when nothing listens on 127.0.0.1:port. */
export function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => {
      resolve(false);
    });
    s.listen(port, host, () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

const sec = (n: number): number => n * 1000;
const min = (n: number): number => n * 60_000;

/** Registers the DESIGN.md background jobs against the modules. */
export function registerJobs(s: Scheduler, m: Modules, c: DevstationConfig): void {
  s.add("indexer", sec(c.jobs.indexer_seconds), () => m.readPath.indexOnce());
  s.add("health", sec(c.jobs.health_seconds), () => m.ingest.health(), { runAtStart: true });
  s.add("storage-accounting", min(c.jobs.storage_accounting_minutes), () => m.readPath.accountStorage({ full: false }));
  s.add("storage-accounting-full", min(24 * 60), () => m.readPath.accountStorage({ full: true }));
  s.add("worktree-reconcile", min(c.jobs.reconcile_minutes), () => m.worktrees.reconcile());
  s.add("template-check", min(c.jobs.template_check_minutes), () => m.worktrees.templateCheck());
  s.add("reaper", min(c.reaper.interval_minutes), () => m.worktrees.reap({ dryRun: false }));
  s.add("retention-sweep", min(24 * 60), () => m.ingest.sweepRetention());
}

export async function startDaemon(opts: StartOptions): Promise<RunningDaemon> {
  const config = opts.config ?? loadConfig(opts.stateDir);
  const log = opts.log ?? jsonLogger();
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const events = new EventBus();
  const deps: ModuleDeps = {
    config,
    stateDir: opts.stateDir,
    store: new S3Store(config.store),
    clock: { now: () => new Date() },
    log,
    notify: (n) => {
      events.notify(n);
    },
    emit: (e) => {
      events.emit(e);
    },
  };
  const modules = opts.modules ? opts.modules(deps) : stubModules();
  const scheduler = new Scheduler(log);
  registerJobs(scheduler, modules, config);

  const port = opts.port ?? config.ports.daemon;
  if (port !== 0 && !(await portFree(port))) {
    throw new Error(`port ${port} is already in use on 127.0.0.1; set ports.daemon in ${path.join(opts.stateDir, "config.json")}`);
  }
  const server = createServer({
    config,
    stateDir: opts.stateDir,
    modules,
    events,
    version: VERSION,
    startedAt: new Date(),
    uiDir: opts.uiDir ?? null,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
  if (opts.jobs ?? true) scheduler.start();
  log.info("devstationd listening", { port: actualPort, state_dir: opts.stateDir });

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    server,
    scheduler,
    events,
    modules,
    stop: async () => {
      await scheduler.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => {
        resolve();
      }));
    },
  };
}
