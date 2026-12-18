/**
 * Everything the worktrees module's parts share: the daemon's deps, the registry and the adapters
 * (gh, Postgres, port probe, queue backend, repo command runner), each replaceable in tests.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { STATE_FILES, type ModuleDeps, type ReapStep, type ReaperLogEntry, type RepoEntry } from "@devstation/contracts";
import { GhCli, type GhClient } from "./gh.ts";
import { PgClientAdmin, pgConnection, type PgAdmin } from "./pg.ts";
import { netProbe, type PortProbe } from "./ports.ts";
import { SqsQueue, postgresQueue, usesSqs, type BrokerQueue, type QueueBackend } from "./queue.ts";
import { RegistryFile } from "./registry.ts";
import { appendReaperLog } from "./reaper-log.ts";

/** Runs a repo command (`setup`, `migrate`, `seed`) with `sh -c` in `cwd`. */
export type CommandRunner = (command: string, cwd: string, env: Record<string, string>) => Promise<void>;

export interface ReapHooks {
  /** Test seam: called after each reap step runs (`done`) and after it is recorded (`recorded`). */
  onStep?(worktree: string, step: ReapStep, phase: "done" | "recorded"): void | Promise<void>;
}

export interface WorktreesAdapters {
  gh: GhClient;
  pg: PgAdmin;
  probe: PortProbe;
  /** The shared SQS broker (ElasticMQ locally), for repos whose manifest says `queue: "sqs"`. */
  sqs: BrokerQueue;
  runCommand: CommandRunner;
  hooks: ReapHooks;
}

export interface Ctx extends Omit<WorktreesAdapters, "sqs"> {
  /** The SQS broker, created on first use so a station with no SQS repo never contacts one. */
  broker(): BrokerQueue;
  deps: ModuleDeps;
  registry: RegistryFile;
  /** Repos whose template build is running in this process. */
  building: Set<string>;
}

/** Inherited variables a repo command must not see: the worktree's env file sets its own. */
const SCRUB = /^(?:PORT_|OTEL_|DEVSTATION_|GIT_)|^(?:DATABASE_URL|TRACEPARENT)$/;

export const shellRunner: CommandRunner = (command, cwd, env) =>
  new Promise((resolve, reject) => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SCRUB.test(k)) base[k] = v;
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (b: Buffer): void => {
      out = (out + b.toString("utf8")).slice(-8000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`command ${JSON.stringify(command)} in ${cwd} exited ${code ?? signal ?? "?"}: ${out.trim().slice(-2000)}`));
    });
  });

export function makeCtx(deps: ModuleDeps, adapters: Partial<WorktreesAdapters> = {}): Ctx {
  let sqs = adapters.sqs;
  return {
    broker: () => (sqs ??= new SqsQueue(deps.config.queue)),
    deps,
    registry: new RegistryFile(path.join(deps.stateDir, STATE_FILES.registry)),
    building: new Set(),
    gh: adapters.gh ?? new GhCli({ now: () => deps.clock.now() }),
    pg: adapters.pg ?? new PgClientAdmin(pgConnection(deps.config)),
    probe: adapters.probe ?? netProbe,
    runCommand: adapters.runCommand ?? shellRunner,
    hooks: adapters.hooks ?? {},
  };
}

/** The queue backend for a repo, from its manifest. */
export function queueFor(ctx: Ctx, manifest: RepoEntry["manifest"]): QueueBackend {
  return usesSqs(manifest) ? ctx.broker() : postgresQueue;
}

export function nowIso(ctx: Ctx): string {
  return ctx.deps.clock.now().toISOString();
}

export type LogFields = Partial<Omit<ReaperLogEntry, "at" | "deleted">> & Pick<ReaperLogEntry, "mode" | "action"> & {
  deleted?: Partial<ReaperLogEntry["deleted"]>;
};

export async function log(ctx: Ctx, f: LogFields): Promise<void> {
  await appendReaperLog(ctx.deps.stateDir, {
    at: nowIso(ctx),
    mode: f.mode,
    action: f.action,
    worktree: f.worktree ?? null,
    repo: f.repo ?? null,
    branch: f.branch ?? null,
    head_sha: f.head_sha ?? null,
    reason: f.reason ?? null,
    steps_done: f.steps_done ?? [],
    deleted: {
      worktree_path: null,
      branch: null,
      database: null,
      queue_namespace: null,
      app_prefix: null,
      port_base: null,
      ...f.deleted,
    },
    error: f.error ?? null,
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One async lock: the daemon is the single writer and mutations must not interleave. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}
