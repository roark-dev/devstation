/** GhCli against a fake `gh` executable: never calls GitHub. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GhCli, parseGhPrView } from "../src/gh.ts";
import { tmpDir } from "./helpers/fakes.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeGh(script: string): string {
  const d = tmpDir("gh");
  dirs.push(d);
  const bin = path.join(d, "gh");
  fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
}

const at = new Date("2026-12-17T12:00:00Z");

describe("GhCli", () => {
  it("maps a merged PR", async () => {
    const bin = fakeGh(`[ "$1 $2 $3" = "pr view feat/x" ] || exit 9
echo '{"number":12,"state":"MERGED","mergedAt":"2026-12-16T10:00:00Z","headRefOid":"${"a".repeat(40)}"}'`);
    expect(await new GhCli({ bin, now: () => at }).pr("/", "feat/x")).toEqual({
      available: true,
      pr: { number: 12, state: "merged", merged_at: "2026-12-16T10:00:00.000Z", head_sha: "a".repeat(40), checked_at: at.toISOString() },
    });
  });

  it("no PR for the branch is available-but-null; auth failure or a missing binary is unavailable", async () => {
    const none = fakeGh(`echo 'no pull requests found for branch "feat/x"' >&2; exit 1`);
    expect(await new GhCli({ bin: none }).pr("/", "feat/x")).toEqual({ available: true, pr: null });
    const unauth = fakeGh(`echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4`);
    expect(await new GhCli({ bin: unauth }).pr("/", "feat/x")).toMatchObject({ available: false });
    expect(await new GhCli({ bin: "/nonexistent/gh" }).pr("/", "feat/x")).toMatchObject({ available: false });
  });

  it("parses open and closed states", () => {
    expect(parseGhPrView('{"number":1,"state":"OPEN","mergedAt":null,"headRefOid":"abc1234"}', at)).toMatchObject({ state: "open", merged_at: null, head_sha: "abc1234" });
    expect(parseGhPrView('{"number":2,"state":"CLOSED"}', at)).toMatchObject({ state: "closed", head_sha: null });
  });
});
