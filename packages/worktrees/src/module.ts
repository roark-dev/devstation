/**
 * `createWorktreesModule(deps)`: the `WorktreesModule` contract (packages/contracts/src/modules.ts).
 * Every mutation runs under one lock: the daemon is the registry's single writer.
 */
import {
  ConflictError,
  NotFoundError,
  blockPorts,
  type ModuleDeps,
  type Warning,
  type WorktreeEntry,
  type WorktreeLiveStatus,
  type WorktreesModule,
} from "@devstation/contracts";
import { Mutex, makeCtx, type Ctx, type WorktreesAdapters } from "./context.ts";
import { envFileStatus } from "./envfile.ts";
import { pathExists } from "./git.ts";
import {
  addRepo,
  adoptWorktree,
  createWorktree,
  findEntry,
  reconcile,
  resetDb,
  templateCheck,
} from "./lifecycle.ts";
import { findOrphans } from "./orphans.ts";
import { evaluate, recheckAndReap, runReaper } from "./reaper.ts";
import { readReaperLog } from "./reaper-log.ts";
import { runSequence } from "./sequence.ts";

async function remove(ctx: Ctx, id: string, dryRun: boolean): ReturnType<WorktreesModule["remove"]> {
  const { entry, repo } = await findEntry(ctx, id);
  if (entry.status === "reaped") throw new ConflictError(`worktree ${id} is already reaped`);
  const { decision } = await evaluate(ctx, entry, repo, true);
  if (entry.status === "reaping" && entry.reap !== null) {
    const resume = { ...decision, decision: "reap" as const, reason: entry.reap.reason, flags: [], explanation: "resuming interrupted reap" };
    if (dryRun) return { decision: resume, removed: false, entry };
    const res = await runSequence(ctx, id, entry.reap.reason, entry.reap.head_sha);
    return { decision: resume, removed: res.done, entry: res.entry };
  }
  if (dryRun) return { decision, removed: false, entry };
  if (decision.decision !== "reap") throw new ConflictError(`not removing ${id}: ${decision.explanation}`);
  const res = await recheckAndReap(ctx, id, decision, true);
  if (!res.reaped && res.error !== null && res.entry.status === "flagged") throw new ConflictError(`not removing ${id}: ${res.error}`);
  return { decision, removed: res.reaped, entry: res.entry };
}

async function liveStatus(ctx: Ctx): Promise<WorktreeLiveStatus[]> {
  const reg = await ctx.registry.read();
  const out: WorktreeLiveStatus[] = [];
  for (const entry of reg.worktrees) {
    if (entry.status === "reaped") continue;
    const repo = reg.repos.find((r) => r.name === entry.repo);
    if (repo === undefined) continue;
    const warnings: Warning[] = [];
    const link = `/worktrees/${entry.id}`;
    const services: WorktreeLiveStatus["services"] = [];
    if (entry.port_base !== null) {
      const ports = blockPorts(ctx.deps.config.worktree_ports, entry.port_base);
      for (const [i, name] of repo.manifest.services.entries()) {
        const port = ports[i] ?? entry.port_base + i;
        const listening = await ctx.probe.isListening(port);
        let foreign = false;
        if (listening) {
          const cwd = await ctx.probe.listenerCwd(port);
          foreign = cwd !== null && cwd !== entry.path && !cwd.startsWith(`${entry.path}/`);
          if (foreign) warnings.push({ code: "foreign_listener", level: "warning", message: `port ${port} (${name}) is held by a process outside the worktree (${cwd ?? "?"})`, link });
        }
        services.push({ name, port, listening, foreign_listener: foreign });
      }
    }
    const exists = await ctx.pg.exists(entry.database).catch(() => false);
    const bytes = exists ? await ctx.pg.size(entry.database).catch(() => null) : null;
    if (!exists && entry.status !== "reaping") warnings.push({ code: "database_missing", level: "error", message: `database ${entry.database} is missing`, link });
    const env =
      entry.port_base !== null && (await pathExists(entry.path))
        ? await envFileStatus(entry, repo, ctx.deps.config)
        : { path: `${entry.path}/.env.devstation`, present: false, matches_registry: false };
    if (env.present && !env.matches_registry) warnings.push({ code: "env_mismatch", level: "warning", message: "env file differs from the registry", link });
    if (entry.status === "flagged") warnings.push({ code: "flagged", level: "warning", message: `flagged: ${entry.flags.join(", ")}`, link });
    let decision = null;
    try {
      if (entry.status !== "reaping") decision = (await evaluate(ctx, entry, repo, false)).decision;
    } catch {
      decision = null;
    }
    out.push({ entry, services, database: { exists, bytes }, env_file: env, decision, warnings });
  }
  return out;
}

export function createWorktreesModule(deps: ModuleDeps, adapters: Partial<WorktreesAdapters> = {}): WorktreesModule {
  const ctx = makeCtx(deps, adapters);
  const lock = new Mutex();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => lock.run(fn);

  return {
    listRepos: async () => (await ctx.registry.read()).repos,
    addRepo: (p) => locked(() => addRepo(ctx, p)),
    list: async () => (await ctx.registry.read()).worktrees,
    get: async (id) => (await findEntry(ctx, id)).entry,
    create: (repo, branch, p) => locked(() => createWorktree(ctx, repo, branch, p)),
    adopt: (p) => locked(() => adoptWorktree(ctx, p)),
    remove: (id, opts) => locked(() => remove(ctx, id, opts.dryRun)),
    keep: (id, hours) =>
      locked(() =>
        ctx.registry.update((r): WorktreeEntry => {
          const e = r.worktrees.find((w) => w.id === id);
          if (e === undefined) throw new NotFoundError(`worktree ${id} not found`);
          e.keep_until = hours === null ? null : new Date(ctx.deps.clock.now().getTime() + hours * 3_600_000).toISOString();
          return e;
        }),
      ),
    resetDb: (id, opts) => locked(() => resetDb(ctx, id, opts.fromScratch)),
    reap: (opts) => locked(() => runReaper(ctx, opts.dryRun)),
    reaperLog: (limit) => readReaperLog(deps.stateDir, limit),
    reconcile: () => locked(() => reconcile(ctx)),
    templateCheck: () => locked(() => templateCheck(ctx)),
    orphans: () => findOrphans(ctx),
    liveStatus: () => liveStatus(ctx),
    touch: (id, at) =>
      ctx.registry.update((r) => {
        const e = r.worktrees.find((w) => w.id === id);
        if (e !== undefined && at.getTime() > new Date(e.last_activity_at).getTime()) e.last_activity_at = at.toISOString();
      }),
  };
}
