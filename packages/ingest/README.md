# Track: Ingest

Collector, store and agent telemetry setup. Done when **M1** and **M3** pass as automated tests.

**You own:** `packages/ingest/` only. Treat `packages/contracts`, `packages/store`,
`packages/fixture-app` and `DESIGN.md` as read-only. If you need a contract change, stop and report it to the lead.

**DESIGN.md sections:** Architecture · Telemetry sources (all) · Collector pipeline · Object store and
key layout → Store · Retention · Daemon (startup steps) · CLI (`up`, `down`, `doctor`, `agents setup`,
`shell-init`) · Acceptance checks M1, M3 · Notes for the implementing agent.

**Build:** `createIngestModule(deps: ModuleDeps): IngestModule` (contract `modules.ts`), plus these exports
for the CLI: `agentsSetup({ home, dryRun })`, `shellInit(shell: "zsh" | "bash")`, and `renderLaunchAgent()` /
`installLaunchAgent({ home })` for `devstationd` at login.

- Compose stack: collector `IMAGES.collector`, RustFS `IMAGES.rustfs`, Postgres `IMAGES.postgres` (contract `versions.ts`).
  Ports come from config. Bind 127.0.0.1 only.
- Collector config rendered from config. Route with OTTL per signal so keys match `collectorS3Prefix()` and
  `examples/key-vectors.json` + `examples/segment-vectors.json`. Emit `endpoint`/`s3_force_path_style`/`disable_ssl`
  only when `store.endpoint` is set. File-backed sending queue.
- Bucket + lifecycle rules via `StoreClient` only (no RustFS admin API). Sweeper fallback if the lifecycle check fails.
- `agents setup`: merge the Claude Code `env` block into `<home>/.claude/settings.json`, the Codex `[otel]` tables into
  `<home>/.codex/config.toml`, and register MCP `http://127.0.0.1:<daemon>/mcp` for both. Preserve every other key.
  Back up before writing. Idempotent. Re-read the live docs first (see `packages/contracts/fixtures/README.md` for what
  was verified on 2026-12-17).

**Hard rules (real laptop):**
- Never write the real `~/.claude/settings.json`, `~/.codex/config.toml`, shell rc files or `~/Library/LaunchAgents`.
  Tests pass a temporary `home`. Never run launchctl against the real agent.
- Never use the real `~/.devstation`: tests set `DEVSTATION_HOME` to a temp dir and use a unique Compose project name.
- Ports 4317, 4318 and 5432 are held by other containers on this machine. Stack tests must pick free ports
  (check before binding) and set them in a test config. Never stop a container or process you did not start.
- Docker runs in colima, which only shares `/tmp/colima` (writable) and `~/Documents/projects` (read-only) with
  containers. Use named volumes for data and inline Compose `configs: content:` (or `docker cp`) for config files.
  This deviates from DESIGN.md's `~/.devstation/data/rustfs` host volume; the owner approved named volumes.
- Spend real tokens only where a check needs a live agent (M3). Pass telemetry settings per command: Claude
  `--settings '{"env":{...}}'`, Codex `-c otel.*=...`. Never edit the user's files to do it.

**Tests:** unit tests in `test/*.test.ts` (`pnpm vitest run packages/ingest`); stack checks in `test/*.int.test.ts`
(`pnpm test:int packages/ingest`). Gates: `pnpm lint`, `pnpm typecheck`.
