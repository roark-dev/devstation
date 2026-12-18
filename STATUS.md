# Devstation build status

Spec: `DESIGN.md` (unchanged). Scope of this build: Phases 0–2 for this repo only. Out of scope: the Scaffold track,
the M7 checks, the eval station.

## Phase state

| Phase | State |
| --- | --- |
| 0. Contracts, fixtures, fixture app, daemon skeleton, track directories | **Done.** M0 checks pass as automated tests. Contracts approved and frozen by the owner 2026-12-17 |
| 1. Tracks: Ingest, Worktrees, Read path, UI | In progress. One subagent per track; worktrees at `../workstation-tracks/<track>` on branches `track/<track>` |
| 2. Integration, `devstation e2e`, database isolation and failure tests | Not started |

## Repo layout

| Path | What | Owner |
| --- | --- | --- |
| `packages/contracts` | Zod schemas + helpers (key layout, ids/ports, manifest, env file, config, registry, reaper, index objects, canonical line, OTLP shapes, MCP tools, daemon API, module interfaces, StoreClient), generated JSON Schemas in `schemas/`, examples in `examples/`, recorded fixtures in `fixtures/` | Lead, read-only for tracks |
| `packages/store` | `S3Store` (AWS SDK, endpoint from config) and `MemoryStore` | Lead, read-only for tracks |
| `packages/fixture-app` | Zero-dependency service meeting the repo contract (api + worker, Postgres queue, OTLP/JSON export, canonical lines) | Lead |
| `packages/daemon` | `devstationd` skeleton (config, scheduler, HTTP API from the route table, SSE, audit log, stub modules) and the `devstation` CLI | Lead, Phase 2 |
| `packages/ingest`, `packages/worktrees`, `packages/read-path`, `packages/ui` | Phase 1 tracks; each has a `README.md` brief | Track agents |

Gates: `pnpm lint` (oxlint + eslint strict type-checked), `pnpm typecheck` (tsc), `pnpm test` (unit), `pnpm test:int`
(integration, Docker/Postgres/git), `pnpm schemas` regenerates JSON Schemas (a test fails if stale).
Runtime: Node 24.4 runs `.ts` directly (type stripping), so there is no build step for Node packages.

## Verified

| Check | How |
| --- | --- |
| M0 "The schema validates the example manifest" | `packages/contracts/test/contracts.test.ts` (DESIGN.md example and fixture-app manifest) |
| M0 "The fixture app boots from a hand-written env file" | `packages/fixture-app/test/boot.test.ts` (`test/hand-written.env`; also fail-fast, canonical lines, TRACEPARENT) |
| Env file render matches the DESIGN.md example byte for byte (after the header line) | contracts test |
| Fixtures are real captures (Claude Code 2.1.352, Codex 0.178.0, fixture app), scrubbed of personal values | `packages/contracts/fixtures/README.md` |
| Codex honors `OTEL_RESOURCE_ATTRIBUTES` (DESIGN "To verify" 1) | captured resource carries `devstation.worktree` |
| Codex `input_token_count` includes cached tokens (DESIGN "To verify" 2) | captured: input 15444, cached 15340 |
| Telemetry settings checked against live docs on 2026-12-17 | code.claude.com monitoring-usage + settings; developers.openai.com codex config-advanced + config-reference |

Last gate run (Phase 0 commit): typecheck clean, oxlint clean, eslint clean, 61 unit tests pass.

## Pending / not verified

- Everything in M1–M6 and the e2e, isolation and failure tests (Phases 1–2).
- DESIGN "To verify": Codex IDE extension and desktop app export with user-level config (needs a manual check);
  RustFS lifecycle via S3 API (Ingest); OTTL routing on collector 0.167.0 (Ingest); MCP registration steps (Ingest).
- M2 "daemon running after logout and login" cannot be automated on this machine; it will be reported as manual.

## Defaults chosen (DESIGN.md "Defaults to confirm" all taken as listed)

- All listed defaults: 365-day agent/index retention, 14-day app cap, 15-min quiet window, report-only reaper,
  1-hour orphan grace, 10-s batch, 30-s indexer, 20 GB bucket warning, 10 GB disk warning, ports 41000–41999 in blocks
  of 10, daemon 4700, 50 KB MCP cap, index under `index/`, name Devstation.
- Canonical ports kept as defaults at the owner's request: 4317, 4318, 4700, 5432, 9000 (+9001 RustFS console).
- Pinned images: collector `otel/opentelemetry-collector-contrib:0.167.0`, RustFS `rustfs/rustfs:1.0.7` (latest
  stable), Postgres `postgres:18.7` (major 18 confirmed by owner).
- Worktree id path hash: first 4 hex of FNV-1a-32 of the absolute path (DESIGN does not name a hash; FNV keeps the
  contract package browser-safe).
- Repo names: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, max 24 chars; service names same shape, max 31; a manifest has 1–10 services.
- Manifest `commands.setup` is optional; `migrate` and `seed` are required.
- Env file: one header comment line, then the variables in DESIGN order; no quoting or expansion. Optional
  `DEVSTATION_QUEUE_NAMESPACE` only when a broker queue is chosen.
- Registry file: `{schema_version: 1, repos: [...], worktrees: [...]}`. Entries add optional fields with defaults
  (`flags`, `keep_until`, `missing_since`, `queue_namespace`, `reap` progress, `reaped_at`); `port_base` is null once freed.
- Reap steps recorded in order: `worktree_removed`, `branch_deleted`, `database_dropped`, `queue_deleted`,
  `app_prefix_deleted`, `ports_freed`. Audit: `reaper.log` (reaper) and `audit.log` (every mutating API call), JSON lines.
- Normalized tokens: `input_tokens` excludes cache (Claude meaning; Codex = input − cached); Codex
  `cache_write_token_count` maps to `cache_write_tokens`; `tool_tokens` is informational, never summed into totals.
  Codex cost from a price table; unknown model → `cost_source: "unknown"`, cost 0.
- Spend rollups are keyed by event day (UTC); raw keys by collector write hour, as DESIGN says.
- Daemon API: telemetry queries are `POST /api/telemetry/{list,get,search,spend}` with the MCP tool input as the body,
  so the UI, CLI and MCP share one schema. Errors use one `ApiError` shape; 501 for unimplemented.
- `DEVSTATION_HOME` overrides `~/.devstation`; every test uses a temp dir.
- Canonical line identification: attribute `event.name = "canonical"`.

## Deviations and spec issues found

1. **Ports in use.** 4317/4318 are held by the `agent-tracing-jaeger-1` container (your Claude Code telemetry goes there
   today, via `~/.claude/settings.json`), 5432 by `skill-connector-postgres-1`. Track tests use free ephemeral ports.
   Going live on the canonical ports needs those freed first: owner decision.
2. **Colima mounts.** Docker (colima) shares only `/tmp/colima` (rw) and `~/Documents/projects` (ro). DESIGN's
   `~/.devstation/data/rustfs` host volume can't be written. Plan: Docker named volumes for RustFS, Postgres and the
   collector queue, and inline Compose configs. Alternative: add a writable colima mount (changes your colima config).
3. **Codex token fields differ from DESIGN's table:** `cache_write_token_count` is reported; `tool_token_count` equals
   input + output (a total); `input_token_count` includes cached tokens.
4. **Claude Code event naming:** `event.name` attribute is unprefixed (`api_request`); the log body is
   `claude_code.api_request`. Codex's `event.name` is prefixed (`codex.sse_event`).
5. **Fixture app OTLP encoding:** it sends OTLP/HTTP JSON (zero dependencies), while its env file says
   `http/protobuf`. The collector accepts both; the scaffold will use protobuf.
6. **Indexer window gap (spec):** "lists the current and previous hour" misses data if the daemon is down for more than
   an hour. The read path should list from the checkpoint's hour to now.
7. **Unowned check:** M2 "daemon running after logout and login" belongs to no track's Builds column; the LaunchAgent
   is assigned to Ingest, and the check is manual.
8. **Captured traces inherit `TRACEPARENT`.** `claude -p` and `codex exec` started from inside a Claude Code session
   join that session's trace, so fixture root spans have parents that are not in the fixture.

## Owner decisions

| Question | Status |
| --- | --- |
| Postgres major version | **18** (owner OK 2026-12-17); pinned `postgres:18.7` |
| Free 4317/4318 (Jaeger) and 5432 before going live on canonical ports | Owner aware; tests use free ports; settle before going live in Phase 2 |
| Colima: named volumes vs a writable mount for `~/.devstation/data` | **Named volumes** (owner OK 2026-12-17). Data lives in the colima VM; `colima delete` wipes it; `doctor` should say where it lives |
| Queue backend for the scaffold | **SQS, ElasticMQ locally**, as bookbuilder does (owner: bookbuilder is the reference; its ADR 0007). Isolation: one shared ElasticMQ in the stack (`IMAGES.elasticmq`, port 9324); a manifest with `queue: "sqs"` gets namespace = worktree id; queues are `<id>_<name>`; env file adds `DEVSTATION_QUEUE_NAMESPACE` + `DEVSTATION_QUEUE_ENDPOINT`; the reaper deletes queues by prefix `<id>_`; orphan queues are reported only. Port 9324 is held today by bookbuilder's own `photo-queue` container. Adopting it in bookbuilder (read the env vars, create namespaced queues at startup) is scaffold work, out of scope here |
| Raw API bodies | Off (DESIGN default) |
| Platform | macOS (this machine) |
| Front-end port slot | Scaffold question; out of scope here |
| Commits in the primary checkout | Allowed by owner. `.git/claude-allow-primary` opts this repo out of the global `block-primary-checkout-git` hook (opt-out added to the hook, with a test) |
| `agents setup`, `shell-init`, LaunchAgent on the real HOME | Not done; built and tested against a temp HOME until you say go |

## Electron (desktop shell, M6)

Decisions:
- **Electron 45.8.1** (`packages/ui` devDependency, already in the lockfile). Published 2026-12-17 04:34 UTC, so it
  passes pnpm's `minimumReleaseAge`; 45.8.2 (2026-12-18) was too new. No `minimumReleaseAgeExclude`, no `allowBuilds`.
- **Binary via the package's own `install-electron` bin**, not a postinstall: Electron 45 ships no install script
  (nothing for pnpm to approve); `require("electron")` also downloads it lazily if missing. One-time:
  `pnpm --filter @devstation/ui exec install-electron` (zip cached in `~/Library/Caches/electron`, checked against the
  package's `checksums.json`; unpacked into `node_modules`, ~260 MB). Each fresh `node_modules` needs it again.

Verified by `packages/ui/test/electron.int.test.ts` (real Electron, Playwright `_electron`, mock daemon on port 0):
- The window loads the overview from the daemon (no page errors).
- `devstation://` links: macOS `open-url` and a second launch (single-instance lock) open the matching page.
- A flagged worktree's notification, clicked after the window was closed, opens a window on that worktree's page.
- Closing the window keeps the app running; the dock `activate` reopens the overview.
- Quitting: every Electron process (main and helpers) exits, the shell's event streams close, the daemon keeps
  serving `/api/health` and streaming `/api/events`.
- The app is the default `devstation://` handler afterwards (`app.isDefaultProtocolClient`).

Not verified: the macOS notification banner itself (tests record the shell's real `Notification` objects and fire
their `click`; an unsigned Electron's banner and permission prompt were not checked); a real click from Finder or a
browser on a `devstation://` link; the dock icon (the stock Electron icon and name show).

Protocol registration: every shell launch, tests included, calls `setAsDefaultProtocolClient("devstation")` (owner
approved). On macOS that maps `devstation://` to bundle id `com.github.electron`, i.e. the unpackaged `Electron.app`
in this checkout's `node_modules`. While the shell runs, links reach it; when it is not running, macOS opens bare
Electron (its default app), not the shell. To undo:

```sh
printf '%s\n' 'const { app } = require("electron");' \
  'app.whenReady().then(() => { console.log(app.removeAsDefaultProtocolClient("devstation")); app.quit(); });' > /tmp/unregister.cjs
pnpm --filter @devstation/ui exec electron --user-data-dir=/tmp/unregister-ud /tmp/unregister.cjs   # prints true
```

Electron then sets the scheme's handler to "None" (checked: `NSWorkspace URLForApplicationToOpenURL` returns nil).

A run without `--user-data-dir` keeps Chromium state in `~/Library/Application Support/Electron` (the app is unnamed);
the tests pass a private temp dir. Note `pnpm … shell -- --flag` forwards the `--`, after which Chromium ignores
switches.

## How to resume

Read this file, then `packages/*/README.md`. Contracts are frozen after owner OK; change them only via the lead,
regenerate schemas (`pnpm schemas`) and tell every track. Captures live in gitignored `.capture/`; rebuild fixtures with
`node packages/contracts/scripts/build-fixtures.ts .capture`.
