/**
 * Repo registration, worktree create/adopt/reconcile, template build and database reset
 * (DESIGN.md "Worktree registry, ports and env file", "Database per worktree").
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  ConflictError,
  ENV_FILE_NAME,
  MANIFEST_FILE,
  ManifestSchema,
  NotFoundError,
  branchSlug,
  templateBuildDatabase,
  templateDatabase,
  worktreeDatabase,
  worktreeId,
  type RepoEntry,
  type WorktreeEntry,
} from "@devstation/contracts";
import { errorMessage, nowIso, queueFor, type Ctx } from "./context.ts";
import { envVars, writeEnvFile } from "./envfile.ts";
import {
  commonDir,
  currentBranch,
  ensureIgnored,
  pathExists,
  toplevel,
  treeHash,
  worktreeAdd,
  worktreeList,
} from "./git.ts";
import { allocateBlock } from "./ports.ts";

export async function findEntry(ctx: Ctx, id: string): Promise<{ entry: WorktreeEntry; repo: RepoEntry }> {
  const reg = await ctx.registry.read();
  const entry = reg.worktrees.find((w) => w.id === id);
  if (entry === undefined) throw new NotFoundError(`worktree ${id} not found`);
  const repo = reg.repos.find((r) => r.name === entry.repo);
  if (repo === undefined) throw new NotFoundError(`repo ${entry.repo} not found`);
  return { entry, repo };
}

async function readManifest(root: string): Promise<RepoEntry["manifest"]> {
  const file = path.join(root, MANIFEST_FILE);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    throw new NotFoundError(`no ${MANIFEST_FILE} at ${root}`);
  }
  return ManifestSchema.parse(JSON.parse(text));
}

/**
 * Registers a worktree path: allocates a free port block and writes the entry. Idempotent: a live
 * entry for the same path (or id) is returned as is; a reaped entry with the same id is replaced.
 */
export async function registerEntry(ctx: Ctx, repo: RepoEntry, wtPath: string, branch: string, isPrimary: boolean): Promise<{ entry: WorktreeEntry; created: boolean }> {
  const id = worktreeId(repo.name, branch, wtPath);
  return ctx.registry.update(async (r) => {
    const live = r.worktrees.find((w) => w.status !== "reaped" && (w.path === wtPath || w.id === id));
    if (live !== undefined) return { entry: live, created: false };
    const taken = new Set(r.worktrees.flatMap((w) => (w.port_base === null ? [] : [w.port_base])));
    const portBase = await allocateBlock(ctx.deps.config.worktree_ports, taken, ctx.probe);
    const now = nowIso(ctx);
    const entry: WorktreeEntry = {
      id,
      repo: repo.name,
      repo_root: repo.root,
      path: wtPath,
      branch,
      is_primary: isPrimary,
      port_base: portBase,
      database: worktreeDatabase(id),
      created_at: now,
      last_activity_at: now,
      status: "active",
      pr: null,
      flags: [],
      keep_until: null,
      missing_since: null,
      queue_namespace: queueFor(ctx, repo.manifest).allocate(id),
      reap: null,
      reaped_at: null,
    };
    r.worktrees = [...r.worktrees.filter((w) => w.id !== id), entry];
    return { entry, created: true };
  });
}

/** Clones the worktree's database from the template if absent, and writes its env file. */
export async function provision(ctx: Ctx, id: string): Promise<{ entry: WorktreeEntry; createdDb: boolean }> {
  const { entry, repo } = await findEntry(ctx, id);
  let createdDb = false;
  if (!(await ctx.pg.exists(entry.database))) {
    const tpl = templateDatabase(repo.name);
    // A failed rebuild leaves the previous template in place; new worktrees keep cloning it.
    if (!(await ctx.pg.exists(tpl))) throw new ConflictError(`template ${tpl} for ${repo.name} is not ready (${repo.template.status})`);
    if (repo.template.status !== "ready") ctx.deps.log.warn("cloning the previous template; the last rebuild did not finish", { repo: repo.name, status: repo.template.status });
    await ctx.pg.create(entry.database, tpl);
    createdDb = true;
  } else {
    ctx.deps.log.info("worktree database already exists; keeping it", { worktree: id, database: entry.database });
  }
  if (await ensureIgnored(entry.path, ENV_FILE_NAME)) {
    ctx.deps.log.warn(`${ENV_FILE_NAME} was not gitignored; added to info/exclude`, { worktree: id });
  }
  await writeEnvFile(entry, repo, ctx.deps.config);
  ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id });
  return { entry, createdDb };
}

/** register + provision, rolling back what this call created if provisioning fails. */
async function registerAndProvision(ctx: Ctx, repo: RepoEntry, wtPath: string, branch: string, isPrimary: boolean): Promise<WorktreeEntry> {
  const { entry, created } = await registerEntry(ctx, repo, wtPath, branch, isPrimary);
  let createdDb = false;
  try {
    const res = await provision(ctx, entry.id);
    createdDb = res.createdDb;
    return res.entry;
  } catch (err) {
    if (created) {
      await ctx.registry.update((r) => {
        r.worktrees = r.worktrees.filter((w) => w.id !== entry.id);
      });
      if (createdDb) await ctx.pg.drop(entry.database);
    }
    throw err;
  }
}

async function runSetup(ctx: Ctx, entry: WorktreeEntry, repo: RepoEntry): Promise<void> {
  const setup = repo.manifest.commands.setup;
  if (setup === undefined) return;
  try {
    await ctx.runCommand(setup, entry.path, envVars(entry, repo, ctx.deps.config));
  } catch (err) {
    ctx.deps.log.warn("setup command failed", { worktree: entry.id, error: errorMessage(err) });
    ctx.deps.notify({ level: "warning", title: `Setup failed in ${entry.id}`, body: errorMessage(err), link: `/worktrees/${entry.id}` });
  }
}

async function setTemplate(ctx: Ctx, repoName: string, t: Partial<RepoEntry["template"]>): Promise<void> {
  await ctx.registry.update((r) => {
    const repo = r.repos.find((x) => x.name === repoName);
    if (repo !== undefined) repo.template = { ...repo.template, ...t };
  });
}

export async function templateHash(repo: RepoEntry): Promise<string> {
  return treeHash(repo.root, `refs/heads/${repo.default_branch}`, repo.manifest.template_inputs);
}

/**
 * Builds `tpl_<repo>`: migrate + seed into `tpl_<repo>_build` from the primary checkout, then swap
 * it in under the final name and mark it a template that accepts no connections.
 */
export async function buildTemplate(ctx: Ctx, repoName: string): Promise<void> {
  ctx.building.add(repoName);
  const build = templateBuildDatabase(repoName);
  try {
    const reg = await ctx.registry.read();
    const repo = reg.repos.find((r) => r.name === repoName);
    if (repo === undefined) throw new NotFoundError(`repo ${repoName} not found`);
    const primary = reg.worktrees.find((w) => w.repo === repoName && w.is_primary && w.status !== "reaped");
    if (primary === undefined) throw new NotFoundError(`repo ${repoName} has no registered primary checkout`);
    const hash = await templateHash(repo);
    await setTemplate(ctx, repoName, { status: "building", last_error: null });
    await ctx.pg.drop(build);
    await ctx.pg.create(build, null);
    const env = envVars(primary, repo, ctx.deps.config, build);
    await ctx.runCommand(repo.manifest.commands.migrate, repo.root, env);
    await ctx.runCommand(repo.manifest.commands.seed, repo.root, env);
    const tpl = templateDatabase(repoName);
    await ctx.pg.drop(tpl);
    await ctx.pg.rename(build, tpl);
    await ctx.pg.markTemplate(tpl);
    await setTemplate(ctx, repoName, { status: "ready", input_hash: hash, built_at: nowIso(ctx), last_error: null });
    ctx.deps.log.info("template built", { repo: repoName, hash });
  } catch (err) {
    await setTemplate(ctx, repoName, { status: "failed", last_error: errorMessage(err) });
    await ctx.pg.drop(build).catch(() => undefined);
    ctx.deps.notify({ level: "error", title: `Template build failed for ${repoName}`, body: errorMessage(err), link: null });
    throw err;
  } finally {
    ctx.building.delete(repoName);
  }
}

export async function addRepo(ctx: Ctx, inputPath: string): Promise<RepoEntry> {
  const root = await toplevel(inputPath);
  const gitDir = await fs.realpath(path.join(root, ".git")).catch(() => null);
  if (gitDir === null || gitDir !== (await commonDir(root))) {
    throw new ConflictError(`${root} is not a primary checkout; register the repo from its main worktree`);
  }
  const manifest = await readManifest(root);
  const repo = await ctx.registry.update((r) => {
    const existing = r.repos.find((x) => x.name === manifest.name);
    if (existing !== undefined) {
      if (existing.root !== root) throw new ConflictError(`repo ${manifest.name} is already registered at ${existing.root}`);
      existing.manifest = manifest;
      existing.default_branch = manifest.default_branch;
      return existing;
    }
    const entry: RepoEntry = {
      name: manifest.name,
      root,
      default_branch: manifest.default_branch,
      manifest,
      template: { database: templateDatabase(manifest.name), status: "absent", input_hash: null, built_at: null, last_error: null },
      added_at: nowIso(ctx),
    };
    r.repos.push(entry);
    return entry;
  });
  await registerEntry(ctx, repo, root, await currentBranch(root), true);
  if (repo.template.status !== "ready" || !(await ctx.pg.exists(templateDatabase(repo.name)))) await buildTemplate(ctx, repo.name);
  const primary = (await ctx.registry.read()).worktrees.find((w) => w.repo === repo.name && w.is_primary && w.status !== "reaped");
  if (primary !== undefined) await provision(ctx, primary.id);
  const out = (await ctx.registry.read()).repos.find((x) => x.name === repo.name);
  if (out === undefined) throw new NotFoundError(`repo ${repo.name} vanished`);
  return out;
}

export function defaultWorktreePath(repo: RepoEntry, branch: string): string {
  return path.join(path.dirname(repo.root), `${repo.name}-worktrees`, branchSlug(branch) || "head");
}

export async function createWorktree(ctx: Ctx, repoName: string, branch: string, wtPath?: string): Promise<WorktreeEntry> {
  const reg = await ctx.registry.read();
  const repo = reg.repos.find((r) => r.name === repoName);
  if (repo === undefined) throw new NotFoundError(`repo ${repoName} not found`);
  if (!(await ctx.pg.exists(templateDatabase(repoName)))) throw new ConflictError(`template for ${repoName} is not ready (${repo.template.status})`);
  const target = path.resolve(wtPath ?? defaultWorktreePath(repo, branch));
  if (await pathExists(target)) throw new ConflictError(`${target} already exists`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await worktreeAdd(repo.root, target, branch, repo.default_branch);
  const real = await fs.realpath(target);
  const entry = await registerAndProvision(ctx, repo, real, branch, false);
  await runSetup(ctx, entry, repo);
  return entry;
}

async function repoForPath(ctx: Ctx, top: string): Promise<RepoEntry> {
  const cd = await commonDir(top);
  for (const repo of (await ctx.registry.read()).repos) {
    const repoCd = await commonDir(repo.root).catch(() => null);
    if (repoCd === cd) return repo;
  }
  throw new NotFoundError(`${top} is not a worktree of a registered repo`);
}

export async function adoptWorktree(ctx: Ctx, inputPath: string): Promise<WorktreeEntry> {
  const top = await toplevel(inputPath);
  const repo = await repoForPath(ctx, top);
  return registerAndProvision(ctx, repo, top, await currentBranch(top), top === repo.root);
}

/** `git worktree list` per repo: adopt unknown worktrees, mark missing ones, clear ones that came back. */
export async function reconcile(ctx: Ctx): Promise<{ adopted: string[]; missing: string[] }> {
  const adopted: string[] = [];
  const missing: string[] = [];
  for (const repo of (await ctx.registry.read()).repos) {
    let listed: string[];
    const branchOf = new Map<string, string>();
    try {
      const wts = await worktreeList(repo.root);
      listed = [];
      for (const w of wts) {
        if (w.bare || w.prunable || !(await pathExists(w.path))) continue;
        const real = await fs.realpath(w.path);
        listed.push(real);
        if (w.branch !== null) branchOf.set(real, w.branch);
      }
    } catch (err) {
      ctx.deps.log.warn("reconcile: git worktree list failed", { repo: repo.name, error: errorMessage(err) });
      continue;
    }
    const reg = await ctx.registry.read();
    const known = new Set(reg.worktrees.filter((w) => w.repo === repo.name && w.status !== "reaped").map((w) => w.path));
    for (const p of listed) {
      if (known.has(p)) continue;
      try {
        const e = await registerAndProvision(ctx, repo, p, await currentBranch(p), p === repo.root);
        adopted.push(e.id);
      } catch (err) {
        ctx.deps.log.warn("reconcile: adopt failed", { path: p, error: errorMessage(err) });
      }
    }
    const present = new Set(listed);
    const changed = await ctx.registry.update((r) => {
      const ids: string[] = [];
      for (const e of r.worktrees) {
        if (e.repo !== repo.name || (e.status !== "active" && e.status !== "flagged")) continue;
        const branch = branchOf.get(e.path);
        if (branch !== undefined && branch !== e.branch) {
          // the id stays: it names the worktree, not the branch
          e.branch = branch;
          ids.push(e.id);
        }
        if (!present.has(e.path)) {
          if (e.missing_since === null) {
            e.missing_since = nowIso(ctx);
            e.status = "flagged";
            e.flags = [...new Set([...e.flags, "missing" as const])];
            missing.push(e.id);
            ids.push(e.id);
          }
        } else if (e.missing_since !== null) {
          e.missing_since = null;
          e.flags = e.flags.filter((f) => f !== "missing");
          if (e.flags.length === 0) e.status = "active";
          ids.push(e.id);
        }
      }
      return ids;
    });
    for (const id of changed) ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id });
  }
  return { adopted, missing };
}

/** Rebuilds each repo's template when the hash of its template inputs on the default branch changed. */
export async function templateCheck(ctx: Ctx): Promise<{ rebuilt: string[] }> {
  const rebuilt: string[] = [];
  for (const repo of (await ctx.registry.read()).repos) {
    try {
      const hash = await templateHash(repo);
      const ready = repo.template.status === "ready" && (await ctx.pg.exists(templateDatabase(repo.name)));
      if (ready && hash === repo.template.input_hash) continue;
      await buildTemplate(ctx, repo.name);
      rebuilt.push(repo.name);
    } catch (err) {
      ctx.deps.log.error("template check failed", { repo: repo.name, error: errorMessage(err) });
    }
  }
  return { rebuilt };
}

/** `devstation db reset`: drop and re-clone, or `--from-scratch` migrate + seed an empty database. */
export async function resetDb(ctx: Ctx, id: string, fromScratch: boolean): Promise<WorktreeEntry> {
  const { entry, repo } = await findEntry(ctx, id);
  if (entry.status !== "active" && entry.status !== "flagged") throw new ConflictError(`worktree ${id} is ${entry.status}`);
  const tpl = templateDatabase(repo.name);
  if (!fromScratch && !(await ctx.pg.exists(tpl))) throw new ConflictError(`template ${tpl} is not ready`);
  await ctx.pg.drop(entry.database);
  if (fromScratch) {
    await ctx.pg.create(entry.database, null);
    const env = envVars(entry, repo, ctx.deps.config);
    await ctx.runCommand(repo.manifest.commands.migrate, entry.path, env);
    await ctx.runCommand(repo.manifest.commands.seed, entry.path, env);
  } else {
    await ctx.pg.create(entry.database, tpl);
  }
  await writeEnvFile(entry, repo, ctx.deps.config);
  ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id });
  return entry;
}
