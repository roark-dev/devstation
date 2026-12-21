# Track: UI

Web UI and Electron shell, on mock data. Done when **M6** passes on mock data as automated tests.

**You own:** `packages/ui/` only. Contracts, fixtures and `DESIGN.md` are read-only. A needed contract change means stop
and report to the lead.

**DESIGN.md sections:** Daemon, CLI and desktop app → Web UI, Overview screen, Desktop app · Acceptance checks M6.

**Build:**
- A static single-page app built to `packages/ui/dist/` (the daemon serves it at `/` and falls back to `index.html` for
  client routes). Six screens: Overview, Worktree, Sessions, App logs, Spend, Settings (was System; `/system` still opens it), plus a reserved Review nav slot.
  Stable URLs from `UI_PATHS` (contract `api.ts`). Talk to the API only through `ROUTES` and `/api/events`; parse every
  response with its contract schema.
- A mock API server for development and tests that serves `ROUTES` from data built from
  `@devstation/contracts/fixtures` (`fixtureObjects`, `expectedCounts`) and `packages/contracts/examples/*.json`
  (e.g. `overview.json`), including an SSE stream that can emit a `notification` and a collector-down `health` event.
- Electron shell (about 100 lines): one window on `http://127.0.0.1:<daemon port>`, dock icon, native notifications from
  `/api/events`, `devstation://<ui path>` deep links. No logic, no state; closing the window does not stop the daemon.
  Built locally, unsigned. Keep Electron out of the web bundle.

**M6 on mock data:** each screen loads; the overview's agent/app storage figures equal a direct sum of the mock object
sizes per prefix; the worktree stack lists every worktree with ports and last log time; a collector-down event shows
within 60 s; a flagged worktree's notification opens its page (test the shell's handler logic with Electron mocked if a
real window cannot run headless); closing the app does not affect the daemon. Say plainly which checks are automated in a
real browser and which are logic-level.

**Hard rules:** never bind a port without checking it is free; use port 0 in tests. Do not install anything globally.

**Tests:** `test/*.test.ts`; browser tests may live in `test/*.int.test.ts` (`pnpm test:int packages/ui`).
Gates: `pnpm lint`, `pnpm typecheck`.

## Using it

| Task | Command |
| --- | --- |
| Build the web UI into `dist/` (what the daemon serves) | `pnpm --filter @devstation/ui build` |
| Mock daemon + UI on a free port (`--port N` checks N first) | `pnpm --filter @devstation/ui mock` |
| Flip a health check / raise the flagged notification | `curl -X POST <url>/__mock/health -d '{"name":"collector","ok":false}'`, `curl -X POST <url>/__mock/notify-flagged` |
| Bundle the Electron shell to `shell/dist/main.mjs` | `pnpm --filter @devstation/ui build:shell` |
| Download the Electron binary once (~120 MB zip, checksum-verified; Electron 45 has no postinstall, so no build-script approval) | `pnpm --filter @devstation/ui exec install-electron` |
| Run the shell (against the mock: `DEVSTATION_URL=<mock url>` in front) | `pnpm --filter @devstation/ui shell` |
| Build `Devstation.app` (macOS; default `shell/dist/`) | `pnpm --filter @devstation/ui run package` |
| Rebuild, reinstall to `~/Applications` and launch (quit it first) | `pnpm --filter @devstation/ui run install-app` |
| Undo the `devstation://` registration with macOS (every shell launch registers it) | see STATUS.md, Electron |

The shell finds the daemon at `DEVSTATION_URL`, else `ports.daemon` in `$DEVSTATION_HOME/config.json`, else
`http://127.0.0.1:4700`.

Layout: `src/routes.ts` (UI paths, deep links), `src/api.ts` (typed client over `ROUTES`), `src/events.ts` (SSE),
`src/screens.ts` (loaders and actions), `src/views.ts` (pure renderers), `src/web/` (browser entry, HTML, CSS),
`src/mock/` (mock daemon), `src/shell/` (Electron: `core.ts` logic with Electron injected, `main.ts` adapter),
`src/build.ts` (rolldown). Real-browser checks are in `test/ui.int.test.ts` and drive the installed Google Chrome.
Real-Electron checks are in `test/electron.int.test.ts`: the bundled shell under the installed Electron, driven by
Playwright's `_electron` launcher (a window shows on screen while it runs; notifications are recorded, not shown).
