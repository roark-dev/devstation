import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildShell, buildWeb } from "../src/build.ts";

// Module ids are absolute; match against the repo-relative path so the checkout's own location
// (e.g. a worktree under .../electron/) cannot match the patterns.
const REPO = path.join(import.meta.dirname, "..", "..", "..");
const rel = (id: string): string => (path.isAbsolute(id) ? path.relative(REPO, id) : id);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-ui-build-"));
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("build", () => {
  it("builds a static web UI with no Electron, shell or Node code in it", async () => {
    const out = path.join(tmp, "web");
    const web = await buildWeb(out);
    expect(fs.readdirSync(out).toSorted()).toEqual(["app.js", "index.html", "style.css"]);
    expect(web.modules.some((m) => m.endsWith("src/web/main.ts"))).toBe(true);
    for (const m of web.modules) {
      expect(rel(m)).not.toMatch(/(^|[/\\])(shell|electron|mock)[/\\]|^node:|fixtures\.ts$/);
    }
    const js = fs.readFileSync(web.file, "utf8");
    expect(js).not.toMatch(/["']electron["']/);
    expect(js).not.toMatch(/["']node:/);
    const index = fs.readFileSync(path.join(out, "index.html"), "utf8");
    expect(index).toContain('src="/app.js"');
  });

  it("bundles the shell separately with electron left external", async () => {
    const shell = await buildShell(path.join(tmp, "shell"));
    const js = fs.readFileSync(shell.file, "utf8");
    expect(js).toMatch(/from ["']electron["']/);
    expect(shell.modules.some((m) => m.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`))).toBe(false);
  });
});
