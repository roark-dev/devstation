/**
 * The git operations the worktrees module needs, through the `git` CLI. Nothing here passes
 * `--force` to a deleting command: `git worktree remove` refuses dirty worktrees by design.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export class GitError extends Error {
  readonly stderr: string;
  constructor(args: readonly string[], stderr: string) {
    super(`git ${args.join(" ")}: ${stderr.trim() || "failed"}`);
    this.name = "GitError";
    this.stderr = stderr;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export async function git(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd, env: gitEnv(), maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    return stdout;
  } catch (err) {
    const stderr = typeof err === "object" && err !== null && "stderr" in err && typeof err.stderr === "string" ? err.stderr : String(err);
    throw new GitError(args, stderr);
  }
}

async function ok(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function toplevel(p: string): Promise<string> {
  return fs.realpath((await git(p, ["rev-parse", "--show-toplevel"])).trim());
}

/** Absolute, real path of the shared `.git` directory, the same for every worktree of a repo. */
export async function commonDir(p: string): Promise<string> {
  const out = (await git(p, ["rev-parse", "--git-common-dir"])).trim();
  return fs.realpath(path.resolve(p, out));
}

export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  prunable: boolean;
}

export async function worktreeList(repoRoot: string): Promise<GitWorktree[]> {
  const out = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  const list: GitWorktree[] = [];
  for (const block of out.split("\n\n")) {
    const lines = block.split("\n").filter((l) => l !== "");
    const wt = lines.find((l) => l.startsWith("worktree "));
    if (wt === undefined) continue;
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice(5) ?? null;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
    list.push({
      path: wt.slice(9),
      head,
      branch,
      bare: lines.includes("bare"),
      prunable: lines.some((l) => l.startsWith("prunable")),
    });
  }
  return list;
}

/** Branch checked out at `p`, or `HEAD` when detached. */
export async function currentBranch(p: string): Promise<string> {
  return (await git(p, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

export async function statusPorcelain(p: string): Promise<string> {
  return git(p, ["status", "--porcelain", "--untracked-files=all"]);
}

export async function revParse(cwd: string, ref: string): Promise<string | null> {
  try {
    return (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || null;
  } catch {
    return null;
  }
}

export async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  return ok(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
}

/** Commits reachable from `ref` that no remote-tracking ref contains. */
export async function unpushedCount(cwd: string, ref: string): Promise<number> {
  return Number((await git(cwd, ["rev-list", "--count", ref, "--not", "--remotes"])).trim());
}

export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return ok(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
}

export async function commitTime(cwd: string, ref: string): Promise<Date | null> {
  try {
    const s = (await git(cwd, ["log", "-1", "--format=%ct", ref])).trim();
    return s === "" ? null : new Date(Number(s) * 1000);
  } catch {
    return null;
  }
}

/** Newest mtime among tracked and untracked, non-ignored files. */
export async function newestFileMtime(p: string): Promise<Date | null> {
  const out = await git(p, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  let newest = 0;
  for (const rel of new Set(out.split("\0"))) {
    if (rel === "") continue;
    try {
      const st = await fs.lstat(path.join(p, rel));
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {
      // deleted tracked file
    }
  }
  return newest === 0 ? null : new Date(newest);
}

/** Creates a worktree: an existing local branch, else the remote branch, else a new branch off the default branch. */
export async function worktreeAdd(repoRoot: string, wtPath: string, branch: string, defaultBranch: string): Promise<void> {
  if (await branchExists(repoRoot, branch)) {
    await git(repoRoot, ["worktree", "add", wtPath, branch]);
    return;
  }
  const remote = `refs/remotes/origin/${branch}`;
  if (await ok(repoRoot, ["show-ref", "--verify", "--quiet", remote])) {
    await git(repoRoot, ["worktree", "add", "--track", "-b", branch, wtPath, `origin/${branch}`]);
    return;
  }
  await git(repoRoot, ["worktree", "add", "-b", branch, wtPath, defaultBranch]);
}

/** `git worktree remove` without `--force`: fails on a dirty or locked worktree. */
export async function worktreeRemove(repoRoot: string, wtPath: string): Promise<void> {
  await git(repoRoot, ["worktree", "remove", wtPath]);
}

export async function worktreePrune(repoRoot: string): Promise<void> {
  await git(repoRoot, ["worktree", "prune"]);
}

export async function branchDelete(repoRoot: string, branch: string): Promise<void> {
  await git(repoRoot, ["branch", "-D", branch]);
}

/** `sha256:<hex>` of the tree entries under `inputs` at `ref`. */
export async function treeHash(repoRoot: string, ref: string, inputs: readonly string[]): Promise<string> {
  const out = await git(repoRoot, ["ls-tree", "-r", "--full-tree", ref, "--", ...inputs]);
  return `sha256:${createHash("sha256").update(out).digest("hex")}`;
}

export async function isIgnored(p: string, rel: string): Promise<boolean> {
  return ok(p, ["check-ignore", "-q", "--no-index", rel]);
}

/** Adds `rel` to the repo's `info/exclude` unless git already ignores it. */
export async function ensureIgnored(p: string, rel: string): Promise<boolean> {
  if (await isIgnored(p, rel)) return false;
  const excl = path.join(await commonDir(p), "info", "exclude");
  await fs.mkdir(path.dirname(excl), { recursive: true });
  let current = "";
  try {
    current = await fs.readFile(excl, "utf8");
  } catch {
    current = "";
  }
  const sep = current === "" || current.endsWith("\n") ? "" : "\n";
  await fs.appendFile(excl, `${sep}/${rel}\n`);
  return true;
}
