import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import path from "node:path";
import { APP_NAME, BUNDLE_ID, ICNS_FILE, ICONSET, URL_SCHEME, appInfoPlist, appManifest, type PlistDict } from "../src/app-bundle.ts";
import { DEEP_LINK_SCHEME } from "../src/routes.ts";

const OVERRIDDEN = new Set([
  "CFBundleName",
  "CFBundleDisplayName",
  "CFBundleExecutable",
  "CFBundleIdentifier",
  "CFBundleIconFile",
  "CFBundleShortVersionString",
  "CFBundleVersion",
  "CFBundleURLTypes",
  "ElectronAsarIntegrity",
]);

// The keys of the stock Electron 45.8.1 Info.plist that the bundle rewrites or drops.
const STOCK: PlistDict = {
  CFBundleDisplayName: "Electron",
  CFBundleExecutable: "Electron",
  CFBundleIconFile: "electron.icns",
  CFBundleIdentifier: "com.github.Electron",
  CFBundleName: "Electron",
  CFBundlePackageType: "APPL",
  CFBundleShortVersionString: "45.8.1",
  CFBundleVersion: "45.8.1",
  ElectronAsarIntegrity: { "Resources/default_app.asar": { algorithm: "SHA256", hash: "e6e1" } },
  LSMinimumSystemVersion: "13.0",
  NSHighResolutionCapable: true,
  NSPrincipalClass: "AtomApplication",
};

describe("Devstation.app Info.plist", () => {
  it("names the app Devstation with its own bundle id, executable and icon", () => {
    const p = appInfoPlist(STOCK, "0.1.0");
    expect(p).toMatchObject({
      CFBundleName: "Devstation",
      CFBundleDisplayName: "Devstation",
      CFBundleExecutable: "Devstation",
      CFBundleIdentifier: "dev.devstation.app",
      CFBundleIconFile: "Devstation.icns",
      CFBundleShortVersionString: "0.1.0",
      CFBundleVersion: "0.1.0",
    });
    expect([APP_NAME, BUNDLE_ID, ICNS_FILE]).toEqual(["Devstation", "dev.devstation.app", "Devstation.icns"]);
  });

  it("declares exactly the devstation:// scheme the shell's deep links use", () => {
    expect(URL_SCHEME).toBe("devstation");
    expect(`${URL_SCHEME}:`).toBe(DEEP_LINK_SCHEME);
    expect(appInfoPlist(STOCK, "0.1.0").CFBundleURLTypes).toEqual([{ CFBundleURLName: "Devstation link", CFBundleURLSchemes: ["devstation"] }]);
  });

  it("drops the integrity entry for default_app.asar, which the bundle does not ship", () => {
    expect(appInfoPlist(STOCK, "0.1.0")).not.toHaveProperty("ElectronAsarIntegrity");
  });

  it("keeps every other key of Electron's plist unchanged and does not mutate it", async () => {
    const value = fc.oneof(fc.string(), fc.integer(), fc.boolean());
    const base = fc.dictionary(
      fc.string({ minLength: 1 }).filter((k) => !OVERRIDDEN.has(k) && k !== "__proto__"),
      value,
    );
    await fc.assert(
      fc.property(base, fc.string(), (extra, version) => {
        const input: PlistDict = { ...STOCK, ...extra };
        const before = structuredClone(input);
        const out = appInfoPlist(input, version);
        expect(input).toEqual(before);
        for (const [k, v] of Object.entries(input)) if (!OVERRIDDEN.has(k)) expect(out[k]).toEqual(v);
        expect(Object.keys(out).filter((k) => !(k in input) && !OVERRIDDEN.has(k))).toEqual([]);
      }),
    );
  });
});

describe("Devstation.app manifest and icon set", () => {
  it("runs the bundled shell as an app named Devstation", () => {
    expect(appManifest("0.1.0", "/x/shell/dist/main.mjs")).toEqual({
      name: "devstation",
      productName: "Devstation",
      version: "0.1.0",
      main: "main.mjs",
      private: true,
    });
    expect(appManifest("1.2.3", path.join("a", "b.mjs")).main).toBe("b.mjs");
  });

  it("lists the ten images iconutil expects, each scale times its point size", () => {
    expect(ICONSET.map((i) => i.name)).toEqual([
      "icon_16x16.png",
      "icon_16x16@2x.png",
      "icon_32x32.png",
      "icon_32x32@2x.png",
      "icon_128x128.png",
      "icon_128x128@2x.png",
      "icon_256x256.png",
      "icon_256x256@2x.png",
      "icon_512x512.png",
      "icon_512x512@2x.png",
    ]);
    for (const i of ICONSET) {
      const m = /^icon_(\d+)x\1(@2x)?\.png$/.exec(i.name);
      expect(m).not.toBeNull();
      expect(i.px).toBe(Number(m?.[1]) * (m?.[2] === undefined ? 1 : 2));
    }
  });
});
