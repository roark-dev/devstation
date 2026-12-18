/**
 * Devstation.app (macOS): assembled from the installed Electron into a temp dir, checked on
 * disk, then launched through Playwright's `_electron` against the mock daemon with a private
 * `--user-data-dir`. A window shows on screen while this runs. The temp bundle is unregistered
 * from Launch Services and deleted afterwards, so it never stays a devstation:// candidate.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { _electron, type ElectronApplication } from "playwright-core";
import { UI_PATHS } from "@devstation/contracts";
import { BUNDLE_ID, ICNS_FILE, ICON_SVG, LSREGISTER, assembleApp, buildIcns, electronAppPath, readPlist } from "../src/app-bundle.ts";
import { buildShell, buildWeb } from "../src/build.ts";
import { startMockServer, type MockServer } from "../src/mock/server.ts";

const FLAGGED = "fixture-feat-x-1a2b";
const ELECTRON_VERSION = (createRequire(import.meta.url)("electron/package.json") as { version: string }).version;

let tmp = "";
let appPath = "";
let server: MockServer | null = null;
let app: ElectronApplication | null = null;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-app-int-"));
  const shell = await buildShell(path.join(tmp, "shell"));
  const icns = buildIcns(ICON_SVG, path.join(tmp, ICNS_FILE));
  appPath = assembleApp({ electronApp: electronAppPath(), shellFile: shell.file, icnsFile: icns, outDir: path.join(tmp, "out"), version: "0.0.0-test" });
  await buildWeb(path.join(tmp, "web"));
  server = await startMockServer({ port: 0, uiDir: path.join(tmp, "web") });
});

afterAll(async () => {
  if (app !== null) await app.close().catch(() => undefined);
  if (server !== null) await server.close();
  if (appPath !== "") execFileSync(LSREGISTER, ["-u", appPath]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("Devstation.app", () => {
  it("is a signed bundle named Devstation that declares devstation://", () => {
    const plist = readPlist(path.join(appPath, "Contents", "Info.plist"));
    expect(plist).toMatchObject({ CFBundleName: "Devstation", CFBundleExecutable: "Devstation", CFBundleIdentifier: BUNDLE_ID });
    expect(plist.CFBundleURLTypes).toEqual([{ CFBundleURLName: "Devstation link", CFBundleURLSchemes: ["devstation"] }]);
    const res = path.join(appPath, "Contents", "Resources");
    expect(fs.existsSync(path.join(appPath, "Contents", "MacOS", "Devstation"))).toBe(true);
    expect(fs.statSync(path.join(res, ICNS_FILE)).size).toBeGreaterThan(10_000);
    expect(fs.readdirSync(path.join(res, "app")).toSorted()).toEqual(["main.mjs", "package.json"]);
    expect(fs.existsSync(path.join(res, "default_app.asar"))).toBe(false);
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath]);
  });

  it("bundles the lockfile's Electron", () => {
    const fw = readPlist(path.join(appPath, "Contents", "Frameworks", "Electron Framework.framework", "Resources", "Info.plist"));
    expect(fw.CFBundleVersion).toBe(ELECTRON_VERSION);
  });

  it("launches as Devstation and loads the overview from the daemon", async () => {
    if (server === null) throw new Error("no mock server");
    app = await _electron.launch({
      executablePath: path.join(appPath, "Contents", "MacOS", "Devstation"),
      args: [`--user-data-dir=${path.join(tmp, "user-data")}`],
      env: { ...process.env, DEVSTATION_URL: server.url, DEVSTATION_HOME: path.join(tmp, "home") },
      timeout: 60_000,
    });
    const info = await app.evaluate(({ app: a }) => ({ name: a.getName(), packaged: a.isPackaged, electron: process.versions.electron }));
    expect(info).toEqual({ name: "Devstation", packaged: true, electron: ELECTRON_VERSION });
    const page = await app.firstWindow();
    await page.waitForSelector(`[data-worktree="${FLAGGED}"]`, { timeout: 30_000 });
    expect(new URL(page.url()).origin).toBe(server.url);
    expect(new URL(page.url()).pathname).toBe(UI_PATHS.overview);
    await app.close();
    app = null;
  });
});
