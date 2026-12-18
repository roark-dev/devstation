import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderEnvFile } from "@devstation/contracts";
import { RC_FILES, hookInstalled, shellInit } from "../src/shell.ts";

let root: string;
let wt: string;
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ingest-shell-")));
  wt = path.join(root, "acme-feat-x");
  fs.mkdirSync(path.join(wt, "src", "deep"), { recursive: true });
  fs.writeFileSync(
    path.join(wt, ".env.devstation"),
    renderEnvFile({
      worktree: "acme-feat-x-3f2a",
      repo: "acme",
      services: ["api"],
      portBase: 41000,
      databaseUrl: "postgres://u:p@localhost:5432/wt",
      otlpEndpoint: "http://localhost:4318",
    }),
  );
  fs.mkdirSync(path.join(root, "outside"));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const TAG = "devstation.worktree=acme-feat-x-3f2a,devstation.repo=acme";

function run(shell: "zsh" | "bash", body: string, env: NodeJS.ProcessEnv = {}): string {
  const hook = path.join(root, `hook.${shell}`);
  fs.writeFileSync(hook, shellInit(shell));
  const args = shell === "zsh" ? ["-f", "-c", `source ${hook}\n${body}`] : ["--norc", "--noprofile", "-c", `source ${hook}\n${body}`];
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OTEL_")));
  return execFileSync(shell, args, { env: { ...clean, ...env }, encoding: "utf8" });
}

describe.each(["zsh", "bash"] as const)("shellInit(%s)", (shell) => {
  it("exports the worktree tag inside a registered worktree, at any depth", () => {
    const out = run(shell, `cd ${wt}/src/deep; _devstation_hook; echo "$OTEL_RESOURCE_ATTRIBUTES"; env | grep '^OTEL_' | sort`);
    expect(out.split("\n")).toEqual([TAG, `OTEL_RESOURCE_ATTRIBUTES=${TAG}`, ""]);
  });

  it("removes the tag it set after leaving the worktree, and leaves a user's own value alone", () => {
    const out = run(shell, `cd ${wt}; _devstation_hook; cd ${root}/outside; _devstation_hook; echo "[\${OTEL_RESOURCE_ATTRIBUTES-unset}]"`);
    expect(out).toBe("[unset]\n");
    const mine = run(shell, `cd ${root}/outside; _devstation_hook; echo "$OTEL_RESOURCE_ATTRIBUTES"`, { OTEL_RESOURCE_ATTRIBUTES: "team=x" });
    expect(mine).toBe("team=x\n");
  });

  it("registers itself to run before every prompt, once", () => {
    const probe = shell === "zsh" ? 'source "$HOOK"; print -r -- "$precmd_functions"' : 'source "$HOOK"; echo "$PROMPT_COMMAND"';
    const hook = path.join(root, `hook.${shell}`);
    const out = run(shell, probe, { HOOK: hook });
    expect(out.match(/_devstation_hook/g)).toHaveLength(1);
  });

  it("never exports an endpoint or anything besides OTEL_RESOURCE_ATTRIBUTES", () => {
    const script = shellInit(shell);
    expect(script).not.toMatch(/OTEL_EXPORTER/);
    expect([...script.matchAll(/export (\w+)/g)].map((m) => m[1])).toEqual(["OTEL_RESOURCE_ATTRIBUTES"]);
  });
});

describe("hookInstalled", () => {
  it("finds the eval line in a zsh or bash rc file under home", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-home-"));
    try {
      expect(hookInstalled(home)).toBe(false);
      fs.writeFileSync(path.join(home, ".zshrc"), 'export X=1\neval "$(devstation shell-init zsh)"\n');
      expect(hookInstalled(home)).toBe(true);
      expect(RC_FILES).toContain(".bashrc");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
