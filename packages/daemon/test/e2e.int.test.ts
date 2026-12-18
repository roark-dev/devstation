/**
 * `devstation e2e --replay` as an automated test: the seven DESIGN.md steps against an isolated
 * station (temp state and HOME, free ports, its own Compose project), with the recorded Claude
 * Code and Codex fixtures replayed through the collector instead of spending tokens.
 */
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/cli.ts";

describe("devstation e2e --replay", () => {
  it("passes all seven steps and tears the station down", async () => {
    const out: string[] = [];
    const io: CliIo = {
      out: (s) => {
        out.push(s);
        process.stdout.write(`${s}\n`);
      },
      err: (s) => out.push(s),
      env: {},
      cwd: process.cwd(),
      fetch,
      spawnDaemon: () => undefined,
      openUrl: () => undefined,
    };
    const code = await runCli(["e2e", "--replay"], io);
    expect(out.filter((l) => l.startsWith("FAIL"))).toEqual([]);
    expect(code).toBe(0);
    for (let n = 1; n <= 7; n++) expect(out.some((l) => l.startsWith(`ok   ${n}.`)), `step ${n}`).toBe(true);
    expect(out.at(-1)).toBe("station torn down");
  }, 600_000);
});
