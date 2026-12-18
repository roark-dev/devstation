/**
 * `node packages/ui/scripts/mock.ts [--port N] [--no-build]`: builds the web UI and serves it
 * with the mock daemon API on 127.0.0.1. The default port is 0 (a free ephemeral port); a
 * fixed port is checked first and refused if anything listens on it.
 *
 * Manual controls while it runs:
 *   curl -X POST <url>/__mock/health -d '{"name":"collector","ok":false}'
 *   curl -X POST <url>/__mock/notify-flagged -d '{"id":"fixture-feat-x-1a2b"}'
 */
import { buildWeb, UI_DIST_DIR } from "../src/build.ts";
import { startMockServer } from "../src/mock/server.ts";

const i = process.argv.indexOf("--port");
const port = i >= 0 ? Number(process.argv[i + 1]) : 0;
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port takes an integer from 0 to 65535");

if (!process.argv.includes("--no-build")) await buildWeb(UI_DIST_DIR);
const server = await startMockServer({ port, uiDir: UI_DIST_DIR });
console.log(`devstation mock daemon and UI on ${server.url} (Ctrl-C to stop)`);

const stop = (): void => {
  void server.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
