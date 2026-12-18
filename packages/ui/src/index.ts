/**
 * UI track entry point (Node side). The daemon serves `UI_DIST_DIR` at `/` with the SPA
 * fallback; build it with `pnpm --filter @devstation/ui build`. The mock daemon is for
 * development and tests only.
 */
import path from "node:path";

export const TRACK = "ui";

/** Built web UI (index.html, app.js, style.css). */
export const UI_DIST_DIR = path.join(import.meta.dirname, "..", "dist");

export { startMockServer, isPortFree, type MockServer, type MockServerOptions } from "./mock/server.ts";
export { createMock, type Mock } from "./mock/data.ts";
export { parseDeepLink, parseUiPath, uiPathOf, type UiRoute } from "./routes.ts";
