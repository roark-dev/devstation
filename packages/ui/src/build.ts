/**
 * Builds the web UI into a static directory (default `packages/ui/dist/`) and, separately,
 * the Electron shell into `packages/ui/shell/dist/`. The two are distinct bundles: the web
 * entry never imports the shell, and `electron` is only ever an external of the shell.
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "rolldown";

export const UI_PACKAGE_DIR = path.join(import.meta.dirname, "..");
export const UI_DIST_DIR = path.join(UI_PACKAGE_DIR, "dist");
export const SHELL_DIST_DIR = path.join(UI_PACKAGE_DIR, "shell", "dist");
const WEB_DIR = path.join(import.meta.dirname, "web");

export interface BuiltFile {
  file: string;
  modules: string[];
}

/** Writes index.html, style.css and app.js into `outDir`. Returns the bundled module ids. */
export async function buildWeb(outDir: string = UI_DIST_DIR): Promise<BuiltFile> {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const out = await build({
    input: path.join(WEB_DIR, "main.ts"),
    platform: "browser",
    logLevel: "warn",
    output: { file: path.join(outDir, "app.js"), format: "esm", minify: true },
  });
  for (const f of ["index.html", "style.css"]) fs.copyFileSync(path.join(WEB_DIR, f), path.join(outDir, f));
  const chunk = out.output.find((o) => o.type === "chunk");
  return { file: path.join(outDir, "app.js"), modules: chunk === undefined ? [] : Object.keys(chunk.modules) };
}

/** Bundles the Electron main process to `outDir/main.mjs`, with `electron` left external. */
export async function buildShell(outDir: string = SHELL_DIST_DIR): Promise<BuiltFile> {
  fs.mkdirSync(outDir, { recursive: true });
  const out = await build({
    input: path.join(import.meta.dirname, "shell", "main.ts"),
    platform: "node",
    external: ["electron"],
    logLevel: "warn",
    output: { file: path.join(outDir, "main.mjs"), format: "esm" },
  });
  const chunk = out.output.find((o) => o.type === "chunk");
  return { file: path.join(outDir, "main.mjs"), modules: chunk === undefined ? [] : Object.keys(chunk.modules) };
}
