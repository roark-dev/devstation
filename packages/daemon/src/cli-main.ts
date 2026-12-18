/**
 * `devstation` entry point (bin/devstation). Kept apart from cli.ts so that modules the CLI loads
 * lazily (e2e.ts → station.ts → cli.ts) never wait on this file's top-level await.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { runCli } from "./cli.ts";

const code = await runCli(process.argv.slice(2), {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
  env: process.env,
  cwd: process.cwd(),
  fetch,
  spawnDaemon: () => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "main.ts")], { detached: true, stdio: "ignore" });
    child.unref();
  },
  openUrl: (url) => {
    spawn("open", [url], { stdio: "ignore", detached: true }).unref();
  },
});
process.exit(code);
