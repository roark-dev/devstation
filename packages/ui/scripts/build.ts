/**
 * `node packages/ui/scripts/build.ts [--shell]`: builds the web UI into packages/ui/dist/
 * (served by the daemon at /); with --shell also bundles the Electron main process into
 * packages/ui/shell/dist/main.mjs.
 */
import { buildShell, buildWeb, SHELL_DIST_DIR, UI_DIST_DIR } from "../src/build.ts";

const web = await buildWeb(UI_DIST_DIR);
console.log(`web UI: ${web.file} (${web.modules.length} modules)`);
if (process.argv.includes("--shell")) {
  const shell = await buildShell(SHELL_DIST_DIR);
  console.log(`desktop shell: ${shell.file}`);
}
