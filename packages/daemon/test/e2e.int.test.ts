/**
 * `devstation e2e --replay` as an automated test, run exactly as a user runs it: the
 * `bin/devstation` executable in a child process. It runs the seven DESIGN.md steps against an
 * isolated station (temp state and HOME, free ports, its own Compose project), with the recorded
 * Claude Code and Codex fixtures replayed through the collector instead of spending tokens.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const BIN = path.join(import.meta.dirname, "..", "bin", "devstation");

function run(args: readonly string[]): Promise<{ code: number; out: string }> {
  // No inherited telemetry or devstation settings: the station sets its own.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:OTEL_|DEVSTATION_)/.test(k)));
  return new Promise((resolve) => {
    execFile(BIN, args, { env, timeout: 570_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, out: `${stdout}${stderr}` });
    });
  });
}

describe("devstation e2e --replay", () => {
  it("passes all seven steps and tears the station down", async () => {
    const { code, out } = await run(["e2e", "--replay"]);
    process.stdout.write(out);
    const lines = out.split("\n");
    expect(lines.filter((l) => l.startsWith("FAIL")), out).toEqual([]);
    expect(code, out).toBe(0);
    for (let n = 1; n <= 7; n++) expect(lines.some((l) => l.startsWith(`ok   ${n}.`)), `step ${n}`).toBe(true);
    expect(lines).toContain("e2e passed: all 7 steps");
    expect(lines).toContain("station torn down");
  }, 600_000);
});
