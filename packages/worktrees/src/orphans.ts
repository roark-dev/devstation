/**
 * Orphan sweep (DESIGN.md "Orphan sweep"). The registry is the source of truth; anything it does
 * not account for is reported at once. First sightings persist in `orphans.json` in the state
 * directory so the grace period survives restarts.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  OrphansSchema,
  WORKTREE_ID_MAX,
  WORKTREE_ID_PATTERN,
  appWorktreePrefix,
  templateDatabase,
  type Orphans,
  type Registry,
} from "@devstation/contracts";
import { errorMessage, log, nowIso, type Ctx } from "./context.ts";
import { orphanQueues, usesSqs } from "./queue.ts";
import { isNotFound, writeAtomic } from "./registry.ts";
import type { ReaperMode } from "./reaper.ts";

export const ORPHAN_STATE_FILE = "orphans.json";

const OrphanStateSchema = z.object({ first_seen: z.record(z.string(), z.string()) });
type OrphanState = z.infer<typeof OrphanStateSchema>;

function statePath(ctx: Ctx): string {
  return path.join(ctx.deps.stateDir, ORPHAN_STATE_FILE);
}

async function readState(ctx: Ctx): Promise<OrphanState> {
  try {
    return OrphanStateSchema.parse(JSON.parse(await fs.readFile(statePath(ctx), "utf8")));
  } catch (err) {
    if (isNotFound(err)) return { first_seen: {} };
    throw err;
  }
}

const BUILD_DB = /^tpl_[a-z0-9_]+_build$/;

/** What exists that the registry does not account for, with each item's state key. */
type Scan = {
  dbs: string[];
  builds: string[];
  ports: { port_base: number; worktree: string }[];
  prefixes: { prefix: string; bytes: number }[];
  queues: { name: string; namespace: string }[];
};

/**
 * `<namespace>_*` queues on the shared broker with no active registry entry. The broker is only
 * contacted when some repo uses SQS; if it is unreachable the queue scan is skipped with a warning
 * so the rest of the sweep still runs.
 */
async function scanQueues(ctx: Ctx, reg: Registry): Promise<Scan["queues"]> {
  const needed = reg.repos.some((r) => usesSqs(r.manifest)) || reg.worktrees.some((w) => w.queue_namespace !== null);
  if (!needed) return [];
  const live = reg.worktrees.filter((w) => w.status !== "reaped");
  const active = new Set([...live.map((w) => w.id), ...live.flatMap((w) => (w.queue_namespace === null ? [] : [w.queue_namespace]))]);
  try {
    return orphanQueues(await ctx.broker().listQueueNames(), active);
  } catch (err) {
    ctx.deps.log.warn("orphan sweep: could not list SQS queues", { error: errorMessage(err) });
    return [];
  }
}

export async function scanOrphans(ctx: Ctx, reg: Registry): Promise<Scan> {
  const live = reg.worktrees.filter((w) => w.status !== "reaped");
  const accounted = new Set(live.map((w) => w.database));
  const templates = new Set(reg.repos.map((r) => templateDatabase(r.name)));
  const building = new Set([...ctx.building].map((r) => `${templateDatabase(r)}_build`));
  const all = await ctx.pg.databases();
  const dbs = all.map((d) => d.name).filter((n) => n.startsWith("wt_") && !accounted.has(n));
  const builds = all.map((d) => d.name).filter((n) => BUILD_DB.test(n) && !templates.has(n) && !building.has(n));
  const ports = reg.worktrees
    .filter((w) => w.status === "reaped" && w.port_base !== null)
    .map((w) => ({ port_base: w.port_base ?? 0, worktree: w.id }));
  const livePrefixes = new Set(live.map((w) => appWorktreePrefix(w.id)));
  const sizes = new Map<string, number>();
  for (const o of await ctx.deps.store.list("app/")) {
    const seg = o.key.split("/")[1];
    // Only worktree-shaped segments can be a reaped or unregistered worktree's prefix; `_unassigned`,
    // `_invalid` and the doctor probe's `_doctor` are the collector's and doctor's own.
    if (seg === undefined || seg.length > WORKTREE_ID_MAX || !WORKTREE_ID_PATTERN.test(seg)) continue;
    const prefix = `app/${seg}/`;
    if (livePrefixes.has(prefix)) continue;
    sizes.set(prefix, (sizes.get(prefix) ?? 0) + o.size);
  }
  const prefixes = [...sizes].map(([prefix, bytes]) => ({ prefix, bytes })).toSorted((a, b) => a.prefix.localeCompare(b.prefix));
  return { dbs, builds, ports, prefixes, queues: await scanQueues(ctx, reg) };
}

/** Current orphans without changing anything. */
export async function findOrphans(ctx: Ctx): Promise<Orphans> {
  const reg = await ctx.registry.read();
  const state = await readState(ctx);
  return toOrphans(ctx, await scanOrphans(ctx, reg), state);
}

function toOrphans(ctx: Ctx, scan: Scan, state: OrphanState): Orphans {
  const now = nowIso(ctx);
  const graceMs = ctx.deps.config.reaper.orphan_grace_minutes * 60_000;
  const seen = (k: string): string => state.first_seen[k] ?? now;
  return OrphansSchema.parse({
    databases: scan.dbs.map((name) => ({
      name,
      first_seen_at: seen(`db:${name}`),
      drop_after: new Date(new Date(seen(`db:${name}`)).getTime() + graceMs).toISOString(),
    })),
    build_databases: scan.builds.map((name) => ({ name, first_seen_at: seen(`db:${name}`) })),
    port_blocks: scan.ports,
    prefixes: scan.prefixes,
    queues: scan.queues,
  });
}

/**
 * Reports new orphans (log + notification) and, in `enabled` mode, removes orphaned databases and
 * port blocks once their grace period has passed, and leftover template build databases at once.
 * Unregistered `app/` prefixes and orphan namespace queues are only reported (the shared broker
 * may hold queues devstation did not create). `dry_run` changes nothing.
 */
export async function sweepOrphans(ctx: Ctx, mode: ReaperMode): Promise<Orphans> {
  const reg = await ctx.registry.read();
  const scan = await scanOrphans(ctx, reg);
  const state = await readState(ctx);
  const orphans = toOrphans(ctx, scan, state);
  if (mode === "dry_run") return orphans;

  const now = nowIso(ctx);
  const keys = [
    ...scan.dbs.map((n) => `db:${n}`),
    ...scan.builds.map((n) => `db:${n}`),
    ...scan.ports.map((p) => `port:${p.worktree}`),
    ...scan.prefixes.map((p) => `prefix:${p.prefix}`),
    ...scan.queues.map((q) => `queue:${q.name}`),
  ];
  const next: OrphanState = { first_seen: {} };
  const fresh: string[] = [];
  for (const k of keys) {
    const seen = state.first_seen[k];
    next.first_seen[k] = seen ?? now;
    if (seen === undefined) fresh.push(k);
  }
  for (const k of fresh) {
    const [kind, ...rest] = k.split(":");
    const name = rest.join(":");
    await log(ctx, {
      mode,
      action: "orphan_reported",
      reason: "orphan",
      worktree: kind === "port" ? name : null,
      deleted: {},
      error: `orphan ${kind ?? "?"}: ${name}`,
    });
  }
  if (fresh.length > 0) {
    ctx.deps.notify({ level: "warning", title: `${fresh.length} orphan(s) found`, body: fresh.join(", "), link: "/" });
  }

  if (mode === "enabled") await removeOrphans(ctx, orphans, next);
  await writeAtomic(statePath(ctx), `${JSON.stringify(next, null, 2)}\n`);
  return orphans;
}

/**
 * Delete path of the sweep (`enabled` mode only): orphaned `wt_*` databases and port blocks past
 * their grace period, and leftover template build databases at once.
 */
async function removeOrphans(ctx: Ctx, orphans: Orphans, state: OrphanState): Promise<void> {
  const now = ctx.deps.clock.now().getTime();
  const graceMs = ctx.deps.config.reaper.orphan_grace_minutes * 60_000;
  const due = (key: string): boolean => now >= new Date(state.first_seen[key] ?? nowIso(ctx)).getTime() + graceMs;

  for (const db of orphans.databases) {
    if (now < new Date(db.drop_after).getTime()) continue;
    // re-check against the registry right before dropping: a create may have registered it since
    const reg = await ctx.registry.read();
    if (reg.worktrees.some((w) => w.status !== "reaped" && w.database === db.name)) continue;
    await ctx.pg.drop(db.name);
    Reflect.deleteProperty(state.first_seen, `db:${db.name}`);
    await log(ctx, { mode: "enabled", action: "orphan_dropped", reason: "orphan", deleted: { database: db.name } });
  }
  for (const b of orphans.build_databases) {
    const repo = b.name.replace(/^tpl_/, "").replace(/_build$/, "");
    if (ctx.building.has(repo) || [...ctx.building].some((r) => r.replaceAll("-", "_") === repo)) continue;
    await ctx.pg.drop(b.name);
    Reflect.deleteProperty(state.first_seen, `db:${b.name}`);
    await log(ctx, { mode: "enabled", action: "orphan_dropped", reason: "orphan", deleted: { database: b.name } });
  }
  for (const p of orphans.port_blocks) {
    if (!due(`port:${p.worktree}`)) continue;
    await ctx.registry.update((r) => {
      const e = r.worktrees.find((w) => w.id === p.worktree);
      if (e?.status === "reaped") e.port_base = null;
    });
    Reflect.deleteProperty(state.first_seen, `port:${p.worktree}`);
    await log(ctx, { mode: "enabled", action: "orphan_dropped", reason: "orphan", worktree: p.worktree, deleted: { port_base: p.port_base } });
  }
}
