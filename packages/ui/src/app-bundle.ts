/**
 * Assembles `Devstation.app` on macOS from the installed Electron.app (the `electron`
 * devDependency, checksum-verified by `install-electron`), so the bundled Electron is always
 * the lockfile's version and nothing new is downloaded or depended on:
 *
 *   Contents/MacOS/Devstation            Electron's executable, renamed
 *   Contents/Resources/app/              package.json + the bundled shell (main.mjs)
 *   Contents/Resources/Devstation.icns   built from assets/icon.svg
 *   Contents/Info.plist                  name, bundle id, icon, devstation:// URL type
 *
 * Electron's helper apps keep their stock names (Electron looks them up by its product
 * name first). The bundle is re-signed ad hoc, as the stock one is. Uses macOS tools only:
 * ditto, plutil, qlmanage, sips, iconutil, codesign.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DEEP_LINK_SCHEME } from "./routes.ts";

export const APP_NAME = "Devstation";
export const BUNDLE_ID = "dev.devstation.app";
export const ICNS_FILE = `${APP_NAME}.icns`;
export const URL_SCHEME = DEEP_LINK_SCHEME.replace(/:$/, "");
export const ICON_SVG = path.join(import.meta.dirname, "..", "assets", "icon.svg");
export const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };
export type PlistDict = Record<string, PlistValue>;

/** Electron's Info.plist rewritten for Devstation. Every key it does not name is kept as is. */
export function appInfoPlist(base: PlistDict, version: string): PlistDict {
  // default_app.asar is not shipped, so its integrity entry goes too.
  const kept = Object.fromEntries(Object.entries(base).filter(([k]) => k !== "ElectronAsarIntegrity"));
  return {
    ...kept,
    CFBundleName: APP_NAME,
    CFBundleDisplayName: APP_NAME,
    CFBundleExecutable: APP_NAME,
    CFBundleIdentifier: BUNDLE_ID,
    CFBundleIconFile: ICNS_FILE,
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    CFBundleURLTypes: [{ CFBundleURLName: `${APP_NAME} link`, CFBundleURLSchemes: [URL_SCHEME] }],
  };
}

/** `Resources/app/package.json`: `productName` is what Electron reports as the app's name (and its userData dir). */
export function appManifest(version: string, shellFile: string): Record<string, string | boolean> {
  return { name: APP_NAME.toLowerCase(), productName: APP_NAME, version, main: path.basename(shellFile), private: true };
}

/** The images `iconutil` needs in an `.iconset`, with their pixel sizes. */
export const ICONSET: readonly { name: string; px: number }[] = [16, 32, 128, 256, 512].flatMap((pt) => [
  { name: `icon_${pt}x${pt}.png`, px: pt },
  { name: `icon_${pt}x${pt}@2x.png`, px: pt * 2 },
]);

function run(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function readPlist(file: string): PlistDict {
  return JSON.parse(run("plutil", ["-convert", "json", "-o", "-", file])) as PlistDict;
}

function writePlist(file: string, dict: PlistDict): void {
  fs.writeFileSync(file, JSON.stringify(dict));
  run("plutil", ["-convert", "xml1", file]);
}

/** The installed Electron.app, as the `electron` package reports its binary (`…/Electron.app/Contents/MacOS/Electron`). */
export function electronAppPath(): string {
  const bin: unknown = createRequire(import.meta.url)("electron");
  if (typeof bin !== "string") throw new Error("the electron package did not export a binary path");
  const appDir = path.resolve(bin, "..", "..", "..");
  if (!fs.existsSync(appDir) || path.extname(appDir) !== ".app") {
    throw new Error(`no Electron.app at ${appDir}: run \`pnpm --filter @devstation/ui exec install-electron\``);
  }
  return appDir;
}

/** Renders `svgFile` with Quick Look at 1024 px, scales it with sips and packs an .icns with iconutil. */
export function buildIcns(svgFile: string, outFile: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-icon-"));
  try {
    run("qlmanage", ["-t", "-s", "1024", "-o", tmp, svgFile]);
    const png = path.join(tmp, `${path.basename(svgFile)}.png`);
    if (!fs.existsSync(png)) throw new Error(`qlmanage did not render ${svgFile}`);
    const iconset = path.join(tmp, "icon.iconset");
    fs.mkdirSync(iconset);
    for (const i of ICONSET) run("sips", ["-z", String(i.px), String(i.px), png, "--out", path.join(iconset, i.name)]);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    run("iconutil", ["-c", "icns", "-o", outFile, iconset]);
    return outFile;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export interface AssembleOptions {
  electronApp: string;
  shellFile: string;
  icnsFile: string;
  /** Directory that receives `Devstation.app`. */
  outDir: string;
  version: string;
}

/** Removes `appPath` only if it is missing or a Devstation bundle; refuses anything else. */
export function removeOwnBundle(appPath: string): void {
  if (!fs.existsSync(appPath)) return;
  const plist = path.join(appPath, "Contents", "Info.plist");
  const id = fs.existsSync(plist) ? readPlist(plist).CFBundleIdentifier : undefined;
  if (id !== BUNDLE_ID) throw new Error(`${appPath} exists and is not ${BUNDLE_ID} (found ${typeof id === "string" ? id : "no bundle id"}); not touching it`);
  fs.rmSync(appPath, { recursive: true, force: true });
}

/** Builds `<outDir>/Devstation.app` and returns its path. */
export function assembleApp(o: AssembleOptions): string {
  const appPath = path.join(o.outDir, `${APP_NAME}.app`);
  removeOwnBundle(appPath);
  fs.mkdirSync(o.outDir, { recursive: true });
  run("ditto", [o.electronApp, appPath]);
  const contents = path.join(appPath, "Contents");
  const resources = path.join(contents, "Resources");
  const base = readPlist(path.join(contents, "Info.plist"));
  const exe = typeof base.CFBundleExecutable === "string" ? base.CFBundleExecutable : "Electron";
  fs.renameSync(path.join(contents, "MacOS", exe), path.join(contents, "MacOS", APP_NAME));
  for (const f of ["default_app.asar", typeof base.CFBundleIconFile === "string" ? base.CFBundleIconFile : "electron.icns"]) {
    fs.rmSync(path.join(resources, f), { force: true });
  }
  fs.copyFileSync(o.icnsFile, path.join(resources, ICNS_FILE));
  const appDir = path.join(resources, "app");
  fs.mkdirSync(appDir);
  fs.copyFileSync(o.shellFile, path.join(appDir, path.basename(o.shellFile)));
  fs.writeFileSync(path.join(appDir, "package.json"), `${JSON.stringify(appManifest(o.version, o.shellFile), null, 2)}\n`);
  writePlist(path.join(contents, "Info.plist"), appInfoPlist(base, o.version));
  run("codesign", ["--force", "--deep", "--sign", "-", appPath]);
  run("codesign", ["--verify", "--deep", "--strict", appPath]);
  return appPath;
}
