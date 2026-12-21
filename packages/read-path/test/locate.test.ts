/**
 * Session location from the agents' own session logs (Claude Code project transcripts, Codex
 * rollouts). Everything runs in temp dirs: throwaway git repos and worktrees, synthetic logs.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentLogRoots, logLocator, type DevstationWorktree } from "../src/locate.ts";

let tmp: string;
let home: string;
let repoDir: string;
let featDir: string;
let dsDir: string;
let plainDir: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore", env: { PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" } });
}

/** A Claude Code transcript: a few lines without `cwd`, then entries with it (the first one wins). */
function claudeLog(sessionId: string, project: string, cwds: readonly string[], branch: string | null): void {
  const dir = path.join(home, ".claude", "projects", project);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "permission-mode", sessionId },
    { type: "file-history-snapshot", sessionId },
    ...cwds.map((cwd) => ({ type: "user", sessionId, cwd, ...(branch === null ? {} : { gitBranch: branch }), message: { role: "user", content: "synthetic" } })),
  ];
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** A Codex rollout file whose first record is `session_meta`. */
function codexLog(id: string, cwd: string, branch: string | null, day = "2026/12/20", root = "sessions"): void {
  const dir = path.join(home, ".codex", root, ...day.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const meta = { type: "session_meta", payload: { id, session_id: id, cwd, git: { branch, commit_hash: "0".repeat(40), repository_url: "https://example.invalid/r.git" } } };
  fs.writeFileSync(path.join(dir, `rollout-2026-12-20T10-00-00-${id}.jsonl`), `${JSON.stringify(meta)}\n${JSON.stringify({ type: "event_msg", payload: {} })}\n`);
}

const C1 = "aaaaaaaa-0000-4000-8000-000000000001";
const C2 = "aaaaaaaa-0000-4000-8000-000000000002";
const C3 = "aaaaaaaa-0000-4000-8000-000000000003";
const C4 = "aaaaaaaa-0000-4000-8000-000000000004";
const X1 = "019b0000-0000-7000-8000-000000000001";
const X2 = "019b0000-0000-7000-8000-000000000002";

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ds-locate-")));
  home = path.join(tmp, "home");
  fs.mkdirSync(home);
  repoDir = path.join(tmp, "code", "alpha");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-q", "-b", "main");
  git(repoDir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  featDir = path.join(tmp, "tracks", "alpha-feat");
  git(repoDir, "worktree", "add", "-q", "-b", "feat/x", featDir);
  dsDir = path.join(tmp, "tracks", "alpha-ds");
  git(repoDir, "worktree", "add", "-q", "-b", "ds/branch", dsDir);
  plainDir = path.join(tmp, "plain");
  fs.mkdirSync(path.join(plainDir, "sub"), { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const worktrees = (): Promise<readonly DevstationWorktree[]> => Promise.resolve([{ id: "alpha-ds-1a2b", path: dsDir, repo_root: repoDir }]);

describe("logLocator", () => {
  it("Claude Code: repo is the main checkout's folder, worktree the worktree folder, branch from the log", async () => {
    claudeLog(C1, "-p-alpha-feat", [path.join(featDir), path.join(repoDir)], "feat/x");
    claudeLog(C2, "-p-alpha", [path.join(repoDir)], "main");
    const loc = logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 0 });
    // A session that moved folder keeps the folder it started in.
    expect(await loc.locate("claude-code", C1)).toEqual({ repo: "alpha", worktree: "alpha-feat", branch: "feat/x", source: "claude-code-log" });
    expect(await loc.locate("claude-code", C2)).toEqual({ repo: "alpha", worktree: "alpha", branch: "main", source: "claude-code-log" });
  });

  it("a Devstation-managed worktree is named by its registry id", async () => {
    claudeLog(C3, "-p-alpha-ds", [dsDir], "ds/branch");
    const loc = logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 0 });
    expect(await loc.locate("claude-code", C3)).toEqual({ repo: "alpha", worktree: "alpha-ds-1a2b", branch: "ds/branch", source: "claude-code-log" });
  });

  it("Codex: reads session_meta (cwd, git.branch), also from archived sessions", async () => {
    codexLog(X1, path.join(featDir), "feat/x");
    codexLog(X2, plainDir, null, "2026/12/19", "archived_sessions");
    const loc = logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 0 });
    expect(await loc.locate("codex", X1)).toEqual({ repo: "alpha", worktree: "alpha-feat", branch: "feat/x", source: "codex-log" });
    expect(await loc.locate("codex", X1.toUpperCase())).toEqual({ repo: "alpha", worktree: "alpha-feat", branch: "feat/x", source: "codex-log" });
    // Not a git checkout: no repo, the folder name as worktree.
    expect(await loc.locate("codex", X2)).toEqual({ repo: null, worktree: "plain", branch: null, source: "codex-log" });
  });

  it("a subfolder of a checkout resolves to its worktree; a missing log is null; a deleted folder keeps its name", async () => {
    claudeLog(C4, "-p-gone", [path.join(tmp, "tracks", "deleted-wt")], "gone");
    const loc = logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 0 });
    expect(await loc.locate("claude-code", "bbbbbbbb-0000-4000-8000-00000000dead")).toBeNull();
    expect(await loc.locate("claude-code", C4)).toEqual({ repo: null, worktree: "deleted-wt", branch: "gone", source: "claude-code-log" });
    const sub = "aaaaaaaa-0000-4000-8000-000000000005";
    fs.mkdirSync(path.join(featDir, "pkg"), { recursive: true });
    claudeLog(sub, "-p-alpha-sub", [path.join(featDir, "pkg")], null);
    // No branch in the log: the folder's current branch.
    expect(await loc.locate("claude-code", sub)).toEqual({ repo: "alpha", worktree: "alpha-feat", branch: "feat/x", source: "claude-code-log" });
  });

  it("a deleted Devstation worktree still resolves through the registry (id, and the repo from its root)", async () => {
    const gone = path.join(tmp, "tracks", "alpha-reaped");
    const s = "aaaaaaaa-0000-4000-8000-000000000006";
    claudeLog(s, "-p-alpha-reaped", [gone], "old");
    const loc = logLocator({ roots: agentLogRoots(home), worktrees: () => Promise.resolve([{ id: "alpha-old-9f9f", path: gone, repo_root: repoDir }]), relistMs: 0 });
    expect(await loc.locate("claude-code", s)).toEqual({ repo: "alpha", worktree: "alpha-old-9f9f", branch: "old", source: "claude-code-log" });
  });

  it("a log that appears after a miss is found once the listing is older than relistMs", async () => {
    let now = 0;
    const loc = logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 60_000, now: () => now });
    const s = "aaaaaaaa-0000-4000-8000-000000000007";
    expect(await loc.locate("claude-code", s)).toBeNull();
    claudeLog(s, "-p-late", [repoDir], "main");
    now = 30_000;
    expect(await loc.locate("claude-code", s)).toBeNull(); // listed 30 s ago: no relist yet
    now = 61_000;
    expect(await loc.locate("claude-code", s)).toMatchObject({ repo: "alpha", worktree: "alpha" });
  });

  it("missing roots and unreadable logs give null, never an error", async () => {
    const loc = logLocator({ roots: agentLogRoots(path.join(tmp, "no-home")), worktrees, relistMs: 0 });
    expect(await loc.locate("claude-code", C1)).toBeNull();
    expect(await loc.locate("codex", X1)).toBeNull();
    const s = "aaaaaaaa-0000-4000-8000-000000000008";
    const dir = path.join(home, ".claude", "projects", "-p-bad");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${s}.jsonl`), "not json\n{\"type\":\"user\"}\n");
    expect(await logLocator({ roots: agentLogRoots(home), worktrees, relistMs: 0 }).locate("claude-code", s)).toBeNull();
  });
});
