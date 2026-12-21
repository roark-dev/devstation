/**
 * Session location: which repo, worktree and branch an agent session ran in, read from the agent's
 * own local session log (the OTel records carry no folder unless Devstation's shell hook tagged them).
 *
 * - Claude Code: `<home>/.claude/projects/<encoded cwd>/<session id>.jsonl`; the first entry with a
 *   `cwd` gives the folder the session started in, its `gitBranch` the branch. Subagent transcripts
 *   (`<project>/<session id>/subagents/…`) are not read: the parent session's transcript is the one.
 * - Codex: `<home>/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl` (and `archived_sessions/`);
 *   the first record is `session_meta` with `payload.cwd` and `payload.git.branch`.
 *
 * From the folder: `repo` is the folder name of the main checkout (git common dir), `worktree` the
 * Devstation worktree id when a registry entry claims the folder, else the folder name of the
 * worktree's top level (of the folder itself when git cannot tell). Only names leave this module.
 */
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { RegistrySchema, STATE_FILES, type AgentTool, type SessionLocation } from "@devstation/contracts";

const run = promisify(execFile);

export interface SessionLocator {
  /** The session's location from its log; null when no log (or no folder in it) is found. Never throws. */
  locate(tool: AgentTool, sessionId: string): Promise<SessionLocation | null>;
}

export interface AgentLogRoots {
  claudeProjects: string;
  /** Searched in order; the first file for an id wins. */
  codexSessions: readonly string[];
}

/** The default log folders under a home directory. */
export function agentLogRoots(home: string): AgentLogRoots {
  return {
    claudeProjects: path.join(home, ".claude", "projects"),
    codexSessions: [path.join(home, ".codex", "sessions"), path.join(home, ".codex", "archived_sessions")],
  };
}

/** A Devstation worktree as the registry records it (reaped entries included: their paths still name them). */
export interface DevstationWorktree {
  id: string;
  path: string;
  repo_root: string;
}

/** Worktrees from `<stateDir>/registry.json`; none when the file is missing or unreadable. */
export async function registryWorktrees(stateDir: string): Promise<DevstationWorktree[]> {
  try {
    const reg = RegistrySchema.parse(JSON.parse(await fs.readFile(path.join(stateDir, STATE_FILES.registry), "utf8")));
    return reg.worktrees.map((w) => ({ id: w.id, path: w.path, repo_root: w.repo_root }));
  } catch {
    return [];
  }
}

export interface LogLocatorOptions {
  roots: AgentLogRoots;
  worktrees: () => Promise<readonly DevstationWorktree[]>;
  /** A lookup that misses lists the log folders again, at most this often (ms). Default 60 s. */
  relistMs?: number;
  now?: () => number;
}

export const DEFAULT_RELIST_MS = 60_000;

/** Lines of a Claude transcript read while looking for the first `cwd`. */
const CLAUDE_MAX_LINES = 500;
/** Records at the head of a Codex rollout searched for `session_meta`. */
const CODEX_MAX_LINES = 5;

const CODEX_FILE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

interface LogStart {
  cwd: string;
  branch: string | null;
}

interface Folder {
  repo: string | null;
  worktree: string | null;
  head: string | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function rec(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** A recorded branch; `HEAD` (detached) counts as none. */
function branchName(v: unknown): string | null {
  const s = str(v)?.trim() ?? null;
  return s === null || s === "" || s === "HEAD" ? null : s;
}

/** Parsed JSON of the first `max` lines of a file that satisfy `pick`. */
async function firstLine<T>(file: string, max: number, pick: (o: Record<string, unknown>) => T | null): Promise<T | null> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > max) break;
      let o: Record<string, unknown> | null;
      try {
        o = rec(JSON.parse(line));
      } catch {
        continue;
      }
      const v = o === null ? null : pick(o);
      if (v !== null) return v;
    }
    return null;
  } finally {
    rl.close();
    stream.destroy();
  }
}

function claudeStart(file: string): Promise<LogStart | null> {
  return firstLine(file, CLAUDE_MAX_LINES, (o) => {
    const cwd = str(o.cwd);
    return cwd === null ? null : { cwd, branch: branchName(o.gitBranch) };
  });
}

function codexStart(file: string): Promise<LogStart | null> {
  return firstLine(file, CODEX_MAX_LINES, (o) => {
    if (o.type !== "session_meta") return null;
    const p = rec(o.payload);
    const cwd = str(p?.cwd);
    return cwd === null ? null : { cwd, branch: branchName(rec(p?.git)?.branch) };
  });
}

async function dirents(dir: string): Promise<{ name: string; dir: boolean }[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).map((d) => ({ name: d.name, dir: d.isDirectory() })).toSorted((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}

/** Session id -> transcript path, for the top-level `<id>.jsonl` files of every project folder. */
async function listClaude(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const p of await dirents(root)) {
    if (!p.dir) continue;
    for (const f of await dirents(path.join(root, p.name))) {
      if (f.dir || !f.name.endsWith(".jsonl")) continue;
      const id = f.name.slice(0, -".jsonl".length).toLowerCase();
      if (!out.has(id)) out.set(id, path.join(root, p.name, f.name));
    }
  }
  return out;
}

/** Session id -> rollout path, walking `YYYY/MM/DD` (any depth up to 4). */
async function listCodex(roots: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const e of await dirents(dir)) {
      if (e.dir) {
        if (depth < 4) await walk(path.join(dir, e.name), depth + 1);
        continue;
      }
      const id = CODEX_FILE.exec(e.name)?.[1]?.toLowerCase();
      if (id !== undefined && !out.has(id)) out.set(id, path.join(dir, e.name));
    }
  };
  for (const r of roots) await walk(r, 0);
  return out;
}

export type Git = (cwd: string, args: readonly string[]) => Promise<string | null>;

/** `git` in `cwd`, stdout or null on any failure. GIT_* variables of the daemon are not passed on. */
export const runGit: Git = async (cwd, args) => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0";
  try {
    return (await run("git", args, { cwd, env, timeout: 10_000 })).stdout;
  } catch {
    return null;
  }
};

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

function within(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`);
}

/** Name of the main checkout from a git common dir: `<root>/.git` -> root's name, `<name>.git` (bare) -> name. */
export function repoNameOf(commonDir: string): string {
  const base = path.basename(commonDir);
  return base === ".git" ? path.basename(path.dirname(commonDir)) : base.replace(/\.git$/, "");
}

/** Repo, worktree and current branch of a folder (see the module comment). */
export async function folderOf(cwd: string, worktrees: readonly DevstationWorktree[], git: Git = runGit): Promise<Folder> {
  const real = await realpathOrNull(cwd);
  let repo: string | null = null;
  let top: string | null = null;
  let head: string | null = null;
  if (real !== null) {
    const out = await git(real, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]);
    const [common, toplevel] = (out ?? "").split("\n").map((l) => l.trim());
    if (common !== undefined && common !== "" && toplevel !== undefined && toplevel !== "") {
      repo = repoNameOf(common);
      top = toplevel;
      head = branchName((await git(top, ["symbolic-ref", "--short", "-q", "HEAD"]))?.trim());
    }
  }
  // The longest registry path containing the folder (as recorded, or resolved while it exists).
  let best: { wt: DevstationWorktree; len: number } | null = null;
  for (const wt of worktrees) {
    const candidates = [wt.path, await realpathOrNull(wt.path)].filter((p): p is string => p !== null);
    for (const c of candidates) {
      const hit = [cwd, real, top].some((p) => p !== null && within(p, c));
      if (hit && (best === null || c.length > best.len)) best = { wt, len: c.length };
    }
  }
  if (best !== null) return { repo: repo ?? path.basename(best.wt.repo_root), worktree: best.wt.id, head };
  return { repo, worktree: path.basename(top ?? real ?? cwd) || null, head };
}

/** A locator over the agents' log folders. Listings and folder lookups are cached; a miss relists (throttled). */
export function logLocator(opts: LogLocatorOptions): SessionLocator {
  const relistMs = opts.relistMs ?? DEFAULT_RELIST_MS;
  const now = opts.now ?? Date.now;
  const listings = new Map<AgentTool, { at: number; files: Map<string, string> }>();
  const folders = new Map<string, Promise<Folder>>();

  const listing = async (tool: AgentTool, refresh: boolean): Promise<Map<string, string>> => {
    const cur = listings.get(tool);
    if (cur !== undefined && !(refresh && now() - cur.at >= relistMs)) return cur.files;
    const files = tool === "claude-code" ? await listClaude(opts.roots.claudeProjects) : await listCodex(opts.roots.codexSessions);
    listings.set(tool, { at: now(), files });
    folders.clear(); // the registry or the folders may have changed too
    return files;
  };

  const folder = (cwd: string): Promise<Folder> => {
    let f = folders.get(cwd);
    if (f === undefined) {
      f = opts.worktrees().then((wts) => folderOf(cwd, wts));
      folders.set(cwd, f);
    }
    return f;
  };

  return {
    async locate(tool, sessionId) {
      try {
        const id = sessionId.toLowerCase();
        const file = (await listing(tool, false)).get(id) ?? (await listing(tool, true)).get(id);
        if (file === undefined) return null;
        const start = tool === "claude-code" ? await claudeStart(file) : await codexStart(file);
        if (start === null) return null;
        const f = await folder(start.cwd);
        return { repo: f.repo, worktree: f.worktree, branch: start.branch ?? f.head, source: tool === "claude-code" ? "claude-code-log" : "codex-log" };
      } catch {
        return null;
      }
    },
  };
}

/** The daemon's locator: the agents' default log folders under `home`, worktree ids from the registry in `stateDir`. */
export function homeLocator(home: string, stateDir: string): SessionLocator {
  return logLocator({ roots: agentLogRoots(home), worktrees: () => registryWorktrees(stateDir) });
}
