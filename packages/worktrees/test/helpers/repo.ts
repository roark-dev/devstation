/**
 * Throwaway git repos in temp dirs: a bare "origin" plus a primary checkout holding a copy of the
 * fixture app (DESIGN repo contract). Every path is a realpath.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const fixtureApp = path.resolve(import.meta.dirname, "..", "..", "..", "fixture-app");

function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) e[k] = v;
  return { ...e, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
}

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export interface TestRepo {
  base: string;
  root: string;
  remote: string;
}

/** Creates `<base>/origin.git` and `<base>/fixture` (branch main, pushed). */
export function makeFixtureRepo(base: string, name = "fixture", queue?: "postgres" | "sqs"): TestRepo {
  const remote = path.join(base, "origin.git");
  const root = path.join(base, name);
  sh(base, "init", "-q", "--bare", "-b", "main", remote);
  fs.mkdirSync(root);
  for (const d of ["src", "migrations", "seed"]) fs.cpSync(path.join(fixtureApp, d), path.join(root, d), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtureApp, "devstation.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(root, "devstation.json"), `${JSON.stringify({ ...manifest, name, ...(queue === undefined ? {} : { queue }) }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name, private: true, type: "module" }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, ".gitignore"), ".env.devstation\nnode_modules/\n");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "add", "-A");
  sh(root, "commit", "-q", "-m", "fixture app");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "push", "-q", "-u", "origin", "main");
  return { base, root: fs.realpathSync(root), remote };
}

/** `git worktree add -b <branch> <base>/wt/<slug> main`, returning the realpath. */
export function addWorktree(repo: TestRepo, branch: string): string {
  const p = path.join(repo.base, "wt", branch.replaceAll("/", "-"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  sh(repo.root, "worktree", "add", "-q", "-b", branch, p, "main");
  return fs.realpathSync(p);
}

export function commit(cwd: string, file: string, content: string, msg = `change ${file}`): string {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
  sh(cwd, "add", file);
  sh(cwd, "commit", "-q", "-m", msg);
  return sh(cwd, "rev-parse", "HEAD").trim();
}

export function push(cwd: string, branch: string): void {
  sh(cwd, "push", "-q", "-u", "origin", branch);
}

export function head(cwd: string): string {
  return sh(cwd, "rev-parse", "HEAD").trim();
}
