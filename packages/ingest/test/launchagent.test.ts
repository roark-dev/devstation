import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Exec } from "../src/docker.ts";
import { LAUNCH_AGENT_LABEL, installLaunchAgent, isLaunchAgentProcess, launchAgentPath, renderLaunchAgent } from "../src/launchagent.ts";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-la-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function plistJson(xml: string): Record<string, unknown> {
  const f = path.join(home, "probe.plist");
  fs.writeFileSync(f, xml);
  execFileSync("plutil", ["-lint", f]);
  return JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", f], { encoding: "utf8" })) as Record<string, unknown>;
}

describe("renderLaunchAgent", () => {
  it("is a valid plist that starts devstationd at login and restarts it on crash", () => {
    const p = plistJson(
      renderLaunchAgent({ home, program: ["/usr/local/bin/node", "/opt/dev & co/daemon/main.ts"], stateDir: path.join(home, ".devstation") }),
    );
    expect(p).toMatchObject({
      Label: LAUNCH_AGENT_LABEL,
      ProgramArguments: ["/usr/local/bin/node", "/opt/dev & co/daemon/main.ts"],
      RunAtLoad: true,
      KeepAlive: true,
      WorkingDirectory: home,
      StandardOutPath: path.join(home, ".devstation", "devstationd.log"),
      StandardErrorPath: path.join(home, ".devstation", "devstationd.log"),
    });
    const env = p.EnvironmentVariables as Record<string, string>;
    expect((env.PATH ?? "").split(":")).toEqual(expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]));
    expect(env.HOME).toBe(home);
    expect(env).not.toHaveProperty("DEVSTATION_HOME");
  });

  it("defaults to this node and the daemon entry point in the repo, and passes a DEVSTATION_HOME override", () => {
    const p = plistJson(renderLaunchAgent({ home, devstationHome: "/tmp/ds" }));
    const args = p.ProgramArguments as string[];
    expect(args[0]).toBe(process.execPath);
    expect(args[1]).toMatch(/packages\/daemon\/src\/main\.ts$/);
    expect(fs.existsSync(args[1] ?? "")).toBe(true);
    expect((p.EnvironmentVariables as Record<string, string>).DEVSTATION_HOME).toBe("/tmp/ds");
    expect(p.StandardOutPath).toBe("/tmp/ds/devstationd.log");
  });
});

// A launchctl stand-in: bootout fails as it does when the agent is not loaded; bootstrap succeeds.
function recorder(calls: string[][]): Exec {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    return Promise.resolve({ code: args[0] === "bootout" ? 3 : 0, stdout: "", stderr: "" });
  };
}
const failing: Exec = () => Promise.resolve({ code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" });

describe("installLaunchAgent", () => {
  it("writes ~/Library/LaunchAgents/<label>.plist under the given home and does not load it without a runner", async () => {
    const r = await installLaunchAgent({ home });
    expect(r.path).toBe(path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`));
    expect(fs.readFileSync(r.path, "utf8")).toBe(renderLaunchAgent({ home }));
    expect(r.loaded).toBe(false);
    expect(r.commands).toEqual([
      ["launchctl", "bootout", `gui/${process.getuid?.() ?? 0}/${LAUNCH_AGENT_LABEL}`],
      ["launchctl", "bootstrap", `gui/${process.getuid?.() ?? 0}`, r.path],
    ]);
  });

  it("with a runner, reloads the agent (bootout, then bootstrap)", async () => {
    const calls: string[][] = [];
    const r = await installLaunchAgent({ home, launchctl: recorder(calls), uid: 501 });
    expect(r.loaded).toBe(true);
    expect(calls).toEqual([
      ["launchctl", "bootout", `gui/501/${LAUNCH_AGENT_LABEL}`],
      ["launchctl", "bootstrap", "gui/501", r.path],
    ]);
  });

  it("leaves an already-loaded agent with the same plist alone (reloading would restart devstationd)", async () => {
    await installLaunchAgent({ home });
    const calls: string[][] = [];
    const r = await installLaunchAgent({ home, launchctl: recorder(calls), uid: 501 });
    expect(r).toMatchObject({ loaded: true, changed: false, commands: [] });
    expect(calls).toEqual([["launchctl", "print", `gui/501/${LAUNCH_AGENT_LABEL}`]]);
  });

  it("a dry run writes nothing and runs no launchctl command", async () => {
    const calls: string[][] = [];
    const r = await installLaunchAgent({ home, launchctl: recorder(calls), uid: 501, dryRun: true });
    expect(r).toMatchObject({ loaded: false, changed: true });
    expect(r.commands.map((c) => c[1])).toEqual(["bootout", "bootstrap"]);
    expect(fs.existsSync(launchAgentPath(home))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("reports a failed bootstrap", async () => {
    await expect(installLaunchAgent({ home, launchctl: failing, uid: 501 })).rejects.toThrow(/Bootstrap failed/);
  });
});

describe("isLaunchAgentProcess", () => {
  it("only devstationd started by launchd for its own label may exit to restart", () => {
    expect(isLaunchAgentProcess({ XPC_SERVICE_NAME: LAUNCH_AGENT_LABEL }, 1)).toBe(true);
    expect(isLaunchAgentProcess({ XPC_SERVICE_NAME: LAUNCH_AGENT_LABEL }, 4242)).toBe(false);
    expect(isLaunchAgentProcess({ XPC_SERVICE_NAME: "0" }, 1)).toBe(false);
    expect(isLaunchAgentProcess({}, 1)).toBe(false);
  });
});
