/**
 * launchd LaunchAgent for `devstationd` (DESIGN.md "Daemon"): starts at login, restarts on crash.
 * `installLaunchAgent` only writes the plist unless it is handed a `launchctl` runner, so tests
 * (and anything run against a temporary HOME) never touch the real launchd session.
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_FILES } from "@devstation/contracts";
import type { Exec } from "./docker.ts";

export const LAUNCH_AGENT_LABEL = "dev.devstation.devstationd";

/** The daemon entry point in this repository (Node runs `.ts` directly). */
export const DAEMON_ENTRY = path.resolve(import.meta.dirname, "..", "..", "daemon", "src", "main.ts");

export interface LaunchAgentOptions {
  home: string;
  /** Command line; default: this Node binary and the daemon entry point. */
  program?: readonly string[];
  /** `DEVSTATION_HOME` for the daemon; omitted means `~/.devstation`. */
  devstationHome?: string;
  /** Where the log goes; default: the state directory. */
  stateDir?: string;
}

function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const str = (s: string): string => `<string>${esc(s)}</string>`;

export function renderLaunchAgent(opts: LaunchAgentOptions): string {
  const program = opts.program ?? [process.execPath, DAEMON_ENTRY];
  const stateDir = opts.stateDir ?? opts.devstationHome ?? path.join(opts.home, ".devstation");
  const log = path.join(stateDir, STATE_FILES.daemonLog);
  // launchd starts agents with a minimal PATH; docker (colima) and gh live in Homebrew's bin.
  const pathDirs = [...new Set([path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])];
  const env: [string, string][] = [
    ["PATH", pathDirs.join(":")],
    ["HOME", opts.home],
  ];
  if (opts.devstationHome !== undefined) env.push(["DEVSTATION_HOME", opts.devstationHome]);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
${program.map((a) => `    ${str(a)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${esc(k)}</key>\n    ${str(v)}`).join("\n")}
  </dict>
  <key>WorkingDirectory</key>
  ${str(opts.home)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  ${str(log)}
  <key>StandardErrorPath</key>
  ${str(log)}
</dict>
</plist>
`;
}

/**
 * True when this process is devstationd started by its LaunchAgent: launchd (pid 1) is the parent
 * and names the job in `XPC_SERVICE_NAME`. The plist has KeepAlive, so such a process may exit to
 * restart; any other process must not, since nothing would start it again.
 */
export function isLaunchAgentProcess(env: Record<string, string | undefined>, ppid: number): boolean {
  return env.XPC_SERVICE_NAME === LAUNCH_AGENT_LABEL && ppid === 1;
}

export interface InstallLaunchAgentOptions extends LaunchAgentOptions {
  /** Runner for `launchctl`. Without one the plist is written but not loaded. */
  launchctl?: Exec;
  uid?: number;
  /** Write nothing and run nothing; report what would happen. */
  dryRun?: boolean;
}

export interface InstallLaunchAgentResult {
  path: string;
  loaded: boolean;
  /** False when the plist on disk already matched and the agent was loaded: nothing was reloaded. */
  changed: boolean;
  /** The launchctl commands that (re)load the agent. */
  commands: string[][];
}

export function launchAgentPath(home: string): string {
  return path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

/**
 * Writes the plist and (with a runner) reloads the agent. Reloading restarts devstationd, so an
 * install that finds the same plist already loaded leaves it alone.
 */
export async function installLaunchAgent(opts: InstallLaunchAgentOptions): Promise<InstallLaunchAgentResult> {
  const file = launchAgentPath(opts.home);
  const domain = `gui/${opts.uid ?? process.getuid?.() ?? 0}`;
  const commands = [
    ["launchctl", "bootout", `${domain}/${LAUNCH_AGENT_LABEL}`],
    ["launchctl", "bootstrap", domain, file],
  ];
  const content = renderLaunchAgent(opts);
  const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === content;
  const loadedNow = same && opts.launchctl !== undefined && (await opts.launchctl("launchctl", ["print", `${domain}/${LAUNCH_AGENT_LABEL}`])).code === 0;
  if (loadedNow) return { path: file, loaded: true, changed: false, commands: [] };
  if (opts.dryRun === true) return { path: file, loaded: false, changed: true, commands };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (opts.launchctl === undefined) return { path: file, loaded: false, changed: true, commands };
  for (const [i, [cmd, ...args]] of commands.entries()) {
    const r = await opts.launchctl(cmd ?? "launchctl", args);
    // bootout fails when the agent is not loaded yet; only bootstrap must succeed.
    if (i === 1 && r.code !== 0) throw new Error(`launchctl ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
  }
  return { path: file, loaded: true, changed: true, commands };
}
