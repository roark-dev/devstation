/**
 * `node packages/ui/scripts/package-app.ts [--out DIR] [--install]` (macOS): bundles the shell
 * and builds `Devstation.app` from the installed Electron (see src/app-bundle.ts).
 *
 * Without --install the app is written to `--out` (default packages/ui/shell/dist/).
 * With --install it is built in a temp dir, then replaces ~/Applications/Devstation.app
 * (refused while that app is running, or if the path holds some other app), is registered
 * with Launch Services and launched once, which makes it the devstation:// handler.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_NAME, ICNS_FILE, ICON_SVG, LSREGISTER, assembleApp, buildIcns, electronAppPath, readPlist, removeOwnBundle } from "../src/app-bundle.ts";
import { SHELL_DIST_DIR, UI_PACKAGE_DIR, buildShell } from "../src/build.ts";

if (process.platform !== "darwin") throw new Error("Devstation.app is macOS only");

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const install = process.argv.includes("--install");
const version = (JSON.parse(fs.readFileSync(path.join(UI_PACKAGE_DIR, "package.json"), "utf8")) as { version: string }).version;

const electronApp = electronAppPath();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-app-"));
try {
  const shell = await buildShell(path.join(tmp, "shell"));
  const icns = buildIcns(ICON_SVG, path.join(tmp, ICNS_FILE));
  const outDir = install ? path.join(tmp, "out") : path.resolve(arg("--out") ?? SHELL_DIST_DIR);
  const built = assembleApp({ electronApp, shellFile: shell.file, icnsFile: icns, outDir, version });
  const electronVersion = readPlist(path.join(electronApp, "Contents", "Frameworks", "Electron Framework.framework", "Resources", "Info.plist"))
    .CFBundleVersion;
  console.log(`built ${built} (Devstation ${version}, Electron ${typeof electronVersion === "string" ? electronVersion : "unknown"})`);

  if (install) {
    const target = path.join(os.homedir(), "Applications", `${APP_NAME}.app`);
    const exe = path.join(target, "Contents", "MacOS", APP_NAME);
    let running = false;
    try {
      execFileSync("pgrep", ["-f", exe], { stdio: "ignore" });
      running = true;
    } catch {
      // pgrep exits 1 when nothing matches.
    }
    if (running) throw new Error(`${APP_NAME} is running from ${target}: quit it (Cmd-Q) and run this again`);
    removeOwnBundle(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    execFileSync("ditto", [built, target]);
    execFileSync(LSREGISTER, ["-f", target]);
    // The shell registers itself as the devstation:// handler on every launch.
    execFileSync("open", [target]);
    console.log(`installed ${target} and launched it`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
