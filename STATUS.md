# Devstation build status

Spec: `DESIGN.md` (unchanged). Scope of this build: Phases 0–2 for this repo only. Out of scope: the Scaffold track,
the M7 checks, the eval station.

## Phase state

| Phase | State |
| --- | --- |
| 0. Contracts, fixtures, fixture app, daemon skeleton, track directories | **Done.** M0 checks pass as automated tests |
| 1. Tracks: Ingest, Worktrees, Read path, UI | **Done.** Merged into branch `integration` (track tips 44c87d9, c03724c, 6631454, 72289f4) |
| 2. Integration, `devstation e2e`, database isolation and failure tests | **Done; merged to `main` (fast-forward to `ba8270f`) after lead review.** Replay e2e, all six isolation tests and all three failure tests pass as automated daemon-level tests. **Live `devstation e2e` passed all 7 steps** on 2026-12-18 (lead run, see "Live e2e") |
| Electron shell | **Merged** (`track/electron` into `integration` at `57fdacb`); M6 desktop checks automated against real Electron 45.8.1 |
| Devstation.app + Dock tile | **Installed** on this Mac from `track/dock-app`; see "Devstation.app in the Dock" |

## Public repo (2026-12-18)

- Published at https://github.com/roark-dev/devstation (public, MIT; owner request). Only `main` is pushed.
- Before publishing, `main`'s history was rewritten (`git filter-branch`, one file): the fixture scrub script
  `packages/contracts/scripts/build-fixtures.ts` had held the personal values it replaces. It now takes the hostname
  and home from the OS, replaces any email, and reads private names from the gitignored
  `.capture/scrub-names.json`. Regenerating the fixtures with it gives byte-identical output. All 40 commits were
  scanned afterwards: no personal email, hostname, home path, private server names or secrets; commit identities are
  the GitHub noreply address.
- The old history is kept locally only, as `backup/main-before-public`. **The `integration` and `track/*` branches
  still carry it: never merge or push them.** Bring later work onto `main` by cherry-pick or rebase.

## Live on this Mac (2026-12-18)

- Owner chose "stop it and go live": `docker stop preview-photo-queue-1 skill-connector-postgres-1` (undo:
  `docker start` each). All canonical ports were free before binding (lsof).
- LaunchAgent `dev.devstation.devstationd` written to `~/Library/LaunchAgents/` (via `installLaunchAgent`) and loaded
  with `launchctl bootstrap gui/501 …`; runs nvm Node 24.4.1 on `packages/daemon/src/main.ts` in this checkout.
  Undo: `launchctl bootout gui/$(id -u)/dev.devstation.devstationd && rm ~/Library/LaunchAgents/dev.devstation.devstationd.plist`.
- Daemon answers on 127.0.0.1:4700 and serves the built UI; it brought up `devstation` Compose (collector, RustFS,
  Postgres, ElasticMQ, all healthy).
- `devstation doctor`: docker, collector, store, postgres, queue, retention, OTLP round trip, gh, data location pass.
  Failing only on the owner's steps: `claude_code_settings`, `codex_settings` (`devstation agents setup`),
  `shell_hook` (`eval "$(devstation shell-init zsh)"` in `~/.zshrc`). `devstation` is not on PATH yet.
- Not verified: M2 "daemon running after logout and login" (manual).

## Fixes 2026-12-21 (branch `fix/timeline-doctor-storage`)

Not yet live: the running daemon still runs `main` until the lead merges and restarts it.

1. **Session timeline.** The reported symptom (timeline entries with `attributes: {}` and an empty `snippet`) did not
   reproduce: timeline entries have no such fields (`telemetry_search` matches do); the prompt is in the entry's
   `text`. Checked on the live daemon: a Claude Code and a Codex session started after prompt logging was turned on
   (records from 18:24Z on) show their prompt text in the timeline; earlier records carry `<REDACTED>` in both `prompt`
   and `prompt_text`. Actually missing for DESIGN's "turns, tool calls, durations and tokens": tool spans
   (`claude_code.tool`, `.tool.execution`, `.tool.blocked_on_user`, Codex `exec_command` …) had `tool_name: null`.
   Fix (`normalize.ts` `classify`): spans take `tool_name` from the record; the Claude Code prompt falls back to
   `prompt_text` when `prompt` is absent or `<REDACTED>`. Entry text stays capped at 2 KB, pages at the 50 KB cap.
   Tests: `read-path/test/timeline.test.ts` (fixtures for both tools, synthetic `prompt_text` records, fast-check:
   any prompt is a bounded prefix and every page fits the cap); `ui/test/screens.test.ts` (session page shows the
   escaped prompt, tool tag, duration); `daemon/test/ui-live.int.test.ts` now checks the fixture prompt and the `Bash`
   tag on the session page from a real daemon in Chrome (passed). Not done: no explicit turn grouping (Claude Code
   `prompt.id`, Codex `turn.id`); it would need a contract field.
2. **`doctor` queue check passed against another project's container.** Cause: the check only sent `ListQueues` to
   `queue.endpoint`; `preview-photo-queue-1` (another project) answers on 9324 while `devstation-elasticmq-1` has been
   exited since 2026-12-19. The overview had no queue check at all (only the collector's sending-queue depth).
   Fix: every published stack port (collector 4317/4318, RustFS endpoint + console, Postgres, ElasticMQ) must be
   published by this Compose project's own service, per `docker ps` (`parsePublishedPorts`). Another container: the
   check fails naming it (`… is held by container preview-photo-queue-1 (Compose project preview, service
   photo-queue), not devstation's elasticmq`), fix `stop it (docker stop …), then devstation up; or set
   queue.endpoint in config.json to another port`. A non-Docker process: fails with an `lsof` hint. Docker
   unreachable: ownership is not judged (the probes and the `docker` check decide). `up` names the holder in its
   port conflict. Contract: `ServiceCheck.name` gains `queue`; `health()` includes it when the queue is local, so the
   pipeline panel, the `check_failed:queue` warning/notification and the UI banner ("Queue (ElasticMQ)") show it.
   Tests: `ingest/test/ports.test.ts` (parser + property), `ingest/test/module.test.ts` "port ownership" (fakes:
   foreign ElasticMQ, foreign Jaeger on 4318, non-Docker 5432, Docker unreachable, `up` conflict),
   `daemon/test/overview.test.ts`, `ui/test/screens.test.ts`, and `ingest/test/stack.int.test.ts` (throwaway stack,
   its ElasticMQ stopped, a dummy listener on its port: doctor fails, passed). Live: once restarted, `doctor` and the
   overview will report the queue as down until `preview-photo-queue-1` is stopped and `devstation up` is run (owner
   decision; nothing was stopped).
3. **Stale storage, `job … failed` with `error: ""`.** Cause (from `~/.devstation/devstationd.log`): the daemon
   restarted at 2026-12-19T15:08Z while Docker (colima) was not running ("stack did not come up … Cannot connect to
   the Docker daemon"); RustFS was unreachable, so indexer and storage-accounting failed every tick (also the daily
   `storage-accounting-full` and `retention-sweep`). The empty error: the AWS SDK rethrows Node's `AggregateError`
   (message `""`, `code: ECONNREFUSED`) when `localhost` resolves to ::1 and 127.0.0.1 and both refuse; reproduced
   against a closed port. After the 18:19Z restart Docker came back at about 18:21Z, the stack's containers restarted
   on their own (`restart: unless-stopped`), and the jobs have succeeded since: no failure logged after
   18:21:04Z, `/api/storage` `taken_at` 18:24:35Z, indexer lag 16 s. Root cause is environmental, not our code.
   Fix: `contracts` `errorMessage`/`errorFields` (never empty: inner errors, code, AWS HTTP status, non-Error
   rejections, cause chain); the scheduler logs `{error, error_name, error_cause}`, e.g. `ECONNREFUSED: connect
   ECONNREFUSED ::1:9000; connect ECONNREFUSED 127.0.0.1:9000` / `AggregateError`; daemon start and stack-up logs and
   the ingest health details use the same text. The storage panel warns `storage_stale` when the snapshot is older
   than 2 × `jobs.storage_accounting_minutes` (10 min by default); the UI shows storage warnings already.
   Tests: `contracts/test/errors.test.ts` (+ property), `daemon/test/daemon.test.ts` scheduler, `read-path/test/
   overview.test.ts` (+ property). Not changed: the daemon tries `stack up` once at start and never retries; here the
   restart policy covered it, except `devstation-elasticmq-1`, which cannot start while 9324 is taken (bug 2).

Gates on this branch: `pnpm lint` 0, `pnpm typecheck` 0, `pnpm test` 0 (39 files, 354 tests), schemas `--check` 0.
Int: `ingest/test/stack.int.test.ts` 8/8 (first run: "restarting the store during a send" failed once with an
AWS SDK XML parse error from a `list` while RustFS was restarting; `waitFor` does not catch it; pre-existing, passed
on re-run), `daemon/test/ui-live.int.test.ts` 1/1, `daemon/test/cli.int.test.ts` + `failure.int.test.ts` 10/10.
Also fixed a flaky unit assertion (`down` without `-v` matched a random temp dir containing `-v`).

## MCP fixes and insights (2026-12-21, branch `feat/mcp-insights`)

Not live: the running daemon still runs `main`. **Going live needs an index rebuild**: the index format moves from 1 to 2
(`INDEX_FORMAT_VERSION`). After the new daemon starts it sees the v1 checkpoint, logs once "the index is in an older
format; run `devstation index rebuild`", and indexes nothing; MCP/API reads of v1 objects fail with that message
(409). Run `devstation index rebuild` (POST `/api/index/rebuild`) once: it reads every raw object, rewrites the
summaries, rollups and checkpoint, writes the new details and trace map, and deletes stale `index/agent/` and
`index/session/` objects. It never touches raw `agent/` or `app/` objects and is safe to repeat; nothing was run live.

Index v2 (contracts `index-objects.ts`; examples `session-summary.json`, `session-detail.json`, `checkpoint.json`;
schemas `session-detail.schema.json`, `trace-map.schema.json`):
- `index/session/<tool>/<id>.json` **session detail**: one entry per raw object holding the session's records
  `{k, t, n, min, max}` (key, trace id or null, record count, event-time range), per-hour mergeable aggregates (tokens
  by model and by model×worktree, cost source, query sources, prompts/commands, tool calls, errors by kind, retries,
  max_tokens stops, compactions, subagents, cache writes 5m/1h, cache outcomes and miss causes, ttft/api/turn_ttft
  histograms, summed api/tool/blocked-on-user/interaction/receive-wait time, per-tool calls/failures/rejections/time),
  and per-turn stats (Claude `prompt.id`, Codex `turn.id`). Idempotence is per entry (key, trace).
- `index/agent/<day>/<tool>/<id>.json` **summary**: a projection of the detail (counts, errors by kind, totals,
  by_model, `entry_count`, `raw_key_count`); `raw_keys` is gone from it.
- `index/_traces.json` **trace map**: `<tool>/<trace_id>` → session (first session seen in raw-key order wins) or, while
  unknown, the raw keys holding the trace's records. Records without a session id join the session of their trace,
  whichever arrives first; entries expire 48 h (of key time) after their hour, deterministically in rebuild and
  incremental passes. Written only on passes that read objects. Size: about 150 B per trace (82 entries for the
  fixtures); expect tens to low hundreds of KB on this Mac.

Bugs (tests in `read-path/test/insights.test.ts` unless noted):
1. **token_spend ignored `to`, widened `from` to midnight.** Fixed: whole UTC days inside the window come from the
   rollups; the partial days at either end come from the details of the sessions in those days' rollups, hour
   buckets wholly inside taken as indexed and the cut hours re-folded from raw. `from`/`to` are echoed exactly,
   inclusive. Tests: a window before the first request is empty; property: totals equal the raw rows for any window
   and every `group_by`.
2. **47 KB summary, 95 % raw_keys.** Fixed: `telemetry_get` summary returns `SessionView`: counts, totals, by_model,
   `insights`, `turns` (count + costliest 10), first 20 raw keys + `raw_keys_total` + `raw_keys_truncated`; full keys
   via the raw view. Degrades (keys, turns, then lists) to fit the cap. 600-object session < 8 KB (test).
3. **Codex spans with the session's trace id but no session id were not attached.** Fixed by the trace map (above).
   Tests: orphans before and after the attributed span, other traces stay out; one object per pass = rebuild;
   property: any batching = rebuild (details, summaries, rollups, trace map).
4. **Paging re-read every object per page.** Fixed: position cursor (event time, raw key, record index) over the
   detail's entries; a page loads only entries whose time range can hold it (gathered 16 → 64 → 300 records while the
   page has room), plus a 64-object LRU of decoded objects. Exactly-once: property over caps 3–30 KB, timeline and raw.
   App trace views keep offset cursors.
5. **error_count missed kinds.** Fixed: `errors` = api_error, api_retries_exhausted, internal_error, tool_failure,
   tool_rejected (`tool_decision` reject/rejected/deny/denied/abort); `error_count` is their sum (summary, list, view).
6. **telemetry_search had no cursor.** Added `cursor` (pins the window; position = key + record index) and
   `next_cursor`, `scan_capped` (stopped at 2,000 objects; the cursor continues the scan), `window_capped`, `from`,
   `to`. Tests: property paging = one big page; scan cap continuation.
7. **Silently ignored inputs.** `from` > `to` is rejected (`` `from` is after `to` ``) on list, search, spend,
   insights; `tool` on kind `app` is rejected; `service` on kind `agent` now filters by `service.name`.
8. **telemetry_list window vs lifetime.** Items keep lifetime fields and gain `window: {from, to, prompt_count,
   tool_call_count, error_count, totals}`. Property: window totals equal raw rows in the window, ≤ lifetime, and sum
   to token_spend.
9. **list kind=app returned 0.** Not a bug: the `app/e2e-astra/bookbuilder-*` objects (checked live, read-only) are
   Mastra spans plus "Error in agent stream" logs with no canonical lines (`devstation.unit.*`); app listing is
   canonical-lines only by DESIGN. Not changed.
10. **prompt_count included `/compact`; nested Codex tool calls double counted.** Fixed: `user_prompt` with
    `command_name` counts as `command_count`. Codex `tool_result` with `call_id` starting `exec-` (code-mode nested
    call, seen in Codex 0.178 and 0.179) is not counted in `tool_call_count`/turn tool calls; per-tool stats keep it.
    A heuristic: if Codex changes the id scheme, nested calls count twice again.

Insights (session view `insights`, and the new tool `agent_insights`):
- A cost split main (`repl_main_thread`, no source, Codex) / subagent (`agent:*`) / side (others), top 8 sources,
  subagents by type. B turns: per-turn tokens/cost/duration/tool calls/errors, costliest 10 in the view, p50/p90/max
  turn cost in `agent_insights`. Codex token rows carry no turn id, so Codex cost sits in turn `(none)`. C cache: hit
  rate (read / (input + read + write)), read/write, 5m vs 1h writes, outcomes, miss causes. D latency: ttft, api and
  Codex turn_ttft p50/p90/p99/mean/max (1.1-ratio histograms, exact n/sum/max), summed time in model / tools / blocked
  on user / interaction / Codex receive-wait (parallel work overlaps), slowest 8 tools. E quality: errors by kind,
  tool failure rate, top 10 tools by failures/rejections, retries exhausted (attempts, ms), max_tokens stops,
  compactions (auto/manual, pre/post tokens, duration).
- `agent_insights` (MCP tool and POST `/api/telemetry/insights`): `group_by` session | tool | day | worktree (default
  tool), window (default last 7 days), filters tool/worktree/session, `limit`/`cursor`; `overall` + rows (tokens,
  cost main/subagent/side, cache hit rate, ttft p50/p90, failure rate, rejections, compactions). Property: overall
  and rows equal token_spend for the window under every grouping.
- UI session page: an Insights panel (cost split, cache hit rate, ttft p50/p90, time in model/tools/waiting, tool
  failure rate, errors by kind, compactions, costliest turns). Test: `ui/test/screens.test.ts`.

Before/after (synthetic, in memory, same script on `main` and this branch; numbers printed by the script):
- Claude session of 1,500 objects (4,800 records): summary 51,178 → 7,103 bytes; timeline 32 pages read 48,000 raw
  objects (1.7 s) → 1,500 (0.13 s); raw 57 pages 85,500 → 1,500 objects (3.1 s → 0.16 s). Pages stay ≤ 51,200 bytes.
- Codex conversation with 2,000 orphan spans: raw view 2 → 2,002 records.
- Replay of the scratch dump of real records (2,307 objects, in memory, read-only copy): Codex session `01a299da…`
  timeline 42 → 2,496 records (the ~2,450 orphans of its traces).
Live MCP cost of paging on RustFS (333 calls, 22.8 min) was not re-measured: the live daemon runs `main`.

Defaults and deviations:
- 5 MCP tools (DESIGN lists 4): `agent_insights` added rather than overloading token_spend.
- `mcp.response_cap_bytes` minimum is now 8,192 (was any positive): a compact summary with insights must fit twice
  (structured + text) in one MCP result. A config below 8 KB now fails validation.
- Windows are inclusive at both ends; event time is the record time, or the start of its key's hour when absent.
- A single raw record larger than a page's cap is shrunk, and skipped if it still does not fit (existing behaviour).
- If raw `agent/` objects expire (retention) before the index, the cut hours of a window and the timeline lose them.

Gates on this branch: `pnpm lint` 0 (one pre-existing oxlint warning in `daemon/test/settings-ui.int.test.ts`),
`pnpm typecheck` 0, `pnpm test` 0 (42 files, 423 tests; `main` had 41 files, 402 tests), `pnpm schemas --check` 0.
Int: `read-path/test/m4-real-bucket.int.test.ts` 4/4 (throwaway RustFS; stdio now lists 5 tools, calls
`agent_insights` and a summary under the cap), `ui/test/ui.int.test.ts` + `daemon/test/settings-ui.int.test.ts`
16/16, `daemon/test/ui-live.int.test.ts` 1/1 (isolated e2e station).

## Settings (2026-12-21, branch `feat/settings`)

Not yet live: the running daemon still runs `main` until the lead merges, rebuilds the web UI
(`pnpm --filter @devstation/ui build`) and restarts it. The Electron shell code did not change, so
`Devstation.app` needs no reinstall (it loads the daemon's page, which carries the new screen).

**Done**

1. **Popups off by default.** Both popups came from one source: the daemon's `notification` events on
   `/api/events`, shown as in-app toasts by `ui/src/web/main.ts` and as macOS banners by the Electron
   shell (`ui/src/shell/core.ts`). New config `notifications.enabled` (default **false**); the daemon's
   `deps.notify` (used by ingest, the reaper and the overview watch) emits the event only when it is on,
   and logs `notification not sent …` otherwise. Warnings are computed as before, so the overview banner
   and the pipeline/storage/worktree panels still show them.
2. **System → Settings.** Nav label, UI path `/settings` (`UI_PATHS.settings`; `UI_PATHS.system` removed,
   `LEGACY_UI_PATHS` maps `/system` → `/settings`). The daemon answers `GET /system` with a 301 to
   `/settings` (query kept); the UI parses `/system` as Settings and rewrites the address bar;
   `devstation://system` opens `/settings`. Warning links that pointed at `/system` point at `/settings`.
   "Pinned versions" is removed from the screen (`/api/system` still returns `images`). Kept: version,
   state directory, reaper log, audit trail, and the full config read-only in a collapsed block
   (credentials redacted).
3. **Settings forms** (`contracts/src/settings.ts` lists the editable fields): Retention (`agent_days`,
   `index_days`, `app_days`, `tombstone_days`), Warnings (five), MCP (`response_cap_bytes`,
   `max_search_window_days`), Notifications, Ports and endpoints (`ports.daemon`, `otlp_http`,
   `otlp_grpc`, `postgres`, `store_console`, `store.endpoint` (empty = AWS S3), `queue.endpoint`). Each
   field shows its default, a "changed" mark when the saved value differs, a per-field "Reset to default"
   (fills the default in the form; Save applies it), "applies at once" / "needs a restart", and the
   running value when a saved restart setting is pending. Images are not config (pinned in code,
   `IMAGES`), so they are not editable. Credentials are neither shown nor editable: `/api/config` and
   now `/api/system` redact `secret`/`password`/`access_key` values.
4. **API** (contracts `api.ts`): `GET /api/config` (saved, running, defaults, overrides, pending restart
   settings, whether supervised), `POST /api/config/preview`, `PATCH /api/config`
   (`{set: {<path>: value}, confirm_retention_decrease}`), `POST /api/daemon/restart`. `RouteDef` gains
   `PATCH` and `guarded`; `ApiError.code` gains `forbidden`. A patch is validated with `ConfigSchema` (zod 4)
   plus port rules (no two settings on one port, none inside the worktree range) and, for a changed port,
   `isPortFree` (ingest `docker.ts`); refusals are 400 with `details.fields` (one message per path), shown
   next to the fields. Persistence: `config.json` holds only values that differ from the defaults (a
   value set back to its default drops out), written temp file + rename, the previous file copied first
   to `config.json.bak`. Every PATCH and restart is in `audit.log` (`detail.changes` from → to, backup
   path, whether a retention decrease was confirmed; refused requests with `detail.refused`).
   Note: the first save rewrites a full config.json (as `devstation e2e` stations write) to overrides
   only; the effective config is the same and the old file is in the backup.
5. **Live vs restart.**
   | Group | How it applies |
   | --- | --- |
   | Retention | Live. Written into the running config; ingest `applyRetention()` re-renders the lifecycle rules from it and puts them on the bucket (result in the response: applied / read back / error); the sweeper renders rules per run, so it uses the new days. `tombstone_days` is stored only: nothing prunes reaped registry entries yet (pre-existing gap). |
   | Warnings | Live: the overview and storage panel read `config.warnings` per call. |
   | MCP | Live: queries read `config.mcp` per call; the HTTP MCP handler now reads the cap per request (`stdio` MCP processes read config at their own start). |
   | Notifications | Live (the notify gate reads it per call). |
   | Ports and endpoints | Saved, not applied: the response says `restart_required` and the screen shows a "Restart needed" panel. On start the daemon re-renders and brings up the stack with the new ports. Worktree env files and agent settings that name an old port are not rewritten. |
   Mechanism: every module holds the same `deps.config` object; live settings are written into it in
   place, so modules must read it at call time (the two places that captured values, ingest's rules and
   the MCP cap, now do).
6. **Restart.** The daemon exits only when it is devstationd under its LaunchAgent: parent is launchd
   (ppid 1) and `XPC_SERVICE_NAME` equals `dev.devstation.devstationd` (checked read-only on the live
   daemon: both hold). The plist has `KeepAlive true` (and `ThrottleInterval 10`), so launchd starts it
   again. Then `POST /api/daemon/restart` answers first and exits 0 after 200 ms via the normal
   SIGTERM path; the page polls `/api/health` for a new pid and reloads. Otherwise the daemon keeps
   running and returns what to do (stop it and start it the same way); the screen shows that text
   instead of the button.
7. **Shortening retention.** If `agent_days`, `index_days` or `app_days` gets shorter, Save first calls the
   preview: a listing of each shortened prefix, the objects the new rule expires (the sweeper's test: the
   key's day is past the rule), as objects/bytes per rule and per area (the key path before its date,
   e.g. `agent/claude-code/logs`). The screen shows it with "Delete and save" / "Cancel". `PATCH`
   without `confirm_retention_decrease: true` is 409 and writes nothing. Deletion itself is still the
   store's lifecycle scanner or the next daily sweep, not immediate.
8. **Write guard.** Per-daemon token: 32 random bytes generated at start, never written to disk. The
   daemon injects it into the UI page as `<meta name="devstation-token">` (only when the `Host` header
   is its own 127.0.0.1/localhost:port, so a DNS-rebinding page gets none; `cache-control: no-store`).
   The UI sends it as `x-devstation-token` on writes. Guarded routes (preview, PATCH, restart) need an
   `Origin` equal to the daemon's own origin, its own `Host`, and the token (constant-time compare);
   else 403 `forbidden`. Also, any mutating route now refuses a request whose `Origin` is another origin
   (a web page posting blind with `text/plain` previously reached e.g. `POST /api/reap`); the CLI sends
   no `Origin` and is unaffected. Cross-origin reads were and are blocked by the browser (no CORS).

**Defaults and deviations**

- `notifications.enabled` defaults to **false** (owner request). **Deviation from DESIGN.md** ("A warning
  on any panel also raises a desktop notification"; the shell's "native notifications fed by the event
  stream"): notifications are opt-in in Settings.
- **Deviation:** DESIGN's "System" screen ("Config, pinned versions, reaper log and audit trail") is now
  **Settings**, and **pinned versions are no longer shown**.
- Retention decreases need confirmation only for the three bucket rules; `tombstone_days` deletes no
  telemetry.
- Backup: one `config.json.bak` (the previous file), not a history; `audit.log` holds every change.
- The preview judges age by the key's date (as the sweeper does); RustFS/S3 lifecycle judge object age,
  so for objects written late (collector queue replay) the store may delete them later than shown.

**Verified (automated)**

- `contracts/test/settings.test.ts` (fast-check: overrides ∘ defaults = effective config and no override
  equals its default; any valid partial patch applies exactly; any invalid value is refused on its
  field), `ingest/test/retention.test.ts` (preview per rule/area; property: preview = what the sweeper
  then deletes), `ingest/test/module.test.ts` (applyRetention re-puts rules, sweeper uses the new days;
  store refusal reported), `ingest/test/launchagent.test.ts` (launchd detection),
  `read-path/test/m4.test.ts` (MCP cap changed live).
- `daemon/test/settings.test.ts`: persistence across a daemon restart on a temp state dir (overrides only,
  backup, no temp files, audit entry); invalid values → 400 field errors and an untouched file;
  fast-check persist → load round-trip and "an invalid value never changes the file"; preview +
  409 without confirmation + save with it; live lifecycle re-apply and sweep; warnings/MCP/notifications
  live; ports saved for restart and a taken port refused; restart supervised vs not; guard (foreign
  Origin, no Origin, no/wrong token, foreign Host, any cross-origin write; localhost accepted);
  `/system` 301; notifications off → no events while the overview keeps its warnings, on → events.
- `ui/test/routes.test.ts`, `screens.test.ts`, `mock.test.ts` (Settings render, typed patch from the
  form, preview/confirm and field-error flows on the mock).
- `daemon/test/settings-ui.int.test.ts` (new): real daemon + built UI in headless Chrome: `/system` lands
  on Settings, save/mark/reset, field errors, preview → cancel → confirm with lifecycle re-applied, port
  change shows the restart panel, and a page on another local origin cannot restart or change settings.
- Updated: `failure.int.test.ts` and `notify.int.test.ts` turn notifications on (they test them);
  `ui-live.int.test.ts` and `ui/test/ui.int.test.ts` load `/settings` instead of `/system`.

Gates on this branch (exit codes captured directly):

| Gate | Exit | Result |
| --- | --- | --- |
| `pnpm lint` (oxlint && eslint) | 0 | clean |
| `pnpm typecheck` | 0 | |
| `pnpm test` | 0 | 41 files, 402 tests (was 39 / 354); run twice |
| `pnpm schemas --check` | 0 | `config.schema.json`, `api.json` regenerated |
| int `daemon/test/settings-ui.int.test.ts` (new) | 0 | 6/6 |
| int `ui/test/ui.int.test.ts` | 0 | 10/10 |
| int `daemon/test/notify.int.test.ts` | 0 | 1/1 |
| int `daemon/test/failure.int.test.ts` | 0 | 3/3 |
| int `daemon/test/ui-live.int.test.ts` | 0 | 1/1 |

One property test of mine (`contracts/test/settings.test.ts`) failed once on a generator bug (a random
port equal to an unpatched default port); the generator now avoids default ports, and the file passed
five reruns plus two full runs.

**Not verified / pending**

- The restart under the real LaunchAgent was not exercised (would restart the live daemon); the exit path
  is unit-tested with a fake supervisor and the launchd detection was checked read-only on the live
  process.
- The macOS banner itself (as before): the switch stops the events the shell turns into banners; the
  shell was not run.
- A daemon port change: the page cannot follow to the new port by itself (it says so); the Dock app reads
  `ports.daemon` from config.json at launch, so relaunch it after such a change.

## Session location (2026-12-21, branch `feat/session-location`)

Not live: the running daemon still runs `main`. **Going live needs an index rebuild**: `INDEX_FORMAT_VERSION` 2 → 3
and spend rollups `schema_version` 1 → 2. The new daemon logs once "the index is in an older format; run `devstation
index rebuild`" and indexes nothing until then; reads of old objects answer 409 with that message. `devstation index
rebuild` (POST `/api/index/rebuild`) is safe to repeat (property-tested); nothing was run live.

**How it works**
- `read-path/src/locate.ts` `logLocator`: finds the session's own log and reads the folder it **started** in.
  Claude Code: `<home>/.claude/projects/*/<session id>.jsonl` (top level only; subagent transcripts under
  `<session id>/subagents/` carry the parent's id and are not read), first entry with `cwd`, its `gitBranch`.
  Codex: `<home>/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` and `archived_sessions/`, the `session_meta`
  record's `payload.cwd` and `payload.git.branch`. Lookup by file name (Codex: the uuid at the end; the root
  thread's id equals the OTel `conversation.id`). Formats were checked read-only on this Mac's files.
- From the folder: `repo` = folder name of the main checkout (`git rev-parse --git-common-dir`; `x/.git` → `x`,
  bare `x.git` → `x`), so all worktrees of a repo group together. `worktree` = the Devstation worktree id when a
  registry entry (`registry.json`, reaped entries included) contains the folder, else the folder name of the
  worktree's top level (`--show-toplevel`), else the folder's own name when git cannot tell (not a checkout, or
  deleted). A deleted Devstation worktree still resolves by its registry path (id, and repo from `repo_root`).
  `branch` = the log's branch (`HEAD`/empty = none), else the folder's current branch. Git runs once per folder
  (cached), without the daemon's `GIT_*` variables, 10 s timeout.
- **Precedence** (`index-core.ts` `effectiveLocation`): worktree and repo each come from the session's OTel tag
  (`devstation.worktree`/`devstation.repo`) when present, else from the log; branch only from the log.
  `location_source` = `otel` when any tag is present, else `claude-code-log` / `codex-log`, else null.
- **Index**: the detail keeps the tags (`otel_worktree`, `otel_repo`, renamed from `worktree`/`repo`) and the log
  result (`location`: repo/worktree/branch/source, names only, no paths: the index can live in a remote bucket).
  Summaries carry the effective `worktree`, `repo`, `branch`, `location_source`. Spend rollup rows carry the
  session's effective `worktree` and new `repo` and are keyed (tool, model, session); a pass relabels a
  session's rows on every loaded day when its location changes. `by_model_worktree` is gone from the hour
  aggregates.
- **When it looks**: on a pass that applies new records to a session that has no `location` yet, and on rebuild.
  No new records → no lookup (test counts them). A miss relists the log folders at most once a minute
  (`relistMs`), so a log that appears later is found with the session's next records. Once found, a location is
  never looked up again; rebuild keeps a stored location (its log may be gone, e.g. Claude Code's ~30-day
  cleanup) and only looks up sessions without one. A session whose log never appears stays null (until it gets
  new records, or a rebuild).
- **Wiring**: `createReadPathModule(deps, { locator })` (default none: OTel only); the daemon's `realModules`
  passes `homeLocator(os.homedir(), stateDir)` unless `moduleOptions.readPath.locator` is given (tests pass a
  temp home or null). Read failures and git failures give null, never an error.

**Tools and UI**
- `telemetry_list`: `repo` filter (agent only; an error for kind app); `worktree` now filters the session's
  effective worktree; items gain `branch`, `location_source`. `telemetry_get` summary gains the same two.
- `token_spend`: `group_by` `repo`, `repo` filter; `worktree` grouping/filter is now per session (effective
  location) rather than per record tag. `agent_insights`: `group_by` `repo`, `repo` filter.
- UI: sessions table columns Repo / Worktree / Branch, a repo filter (`/sessions?repo=<name>`, chips from the
  window's repos); the session page shows Repo, Worktree, Branch and "Location from".

**Verified (automated)**: `read-path/test/locate.test.ts` (temp home, throwaway git repo with two worktrees,
synthetic Claude/Codex logs: main checkout, worktree, Devstation id, subfolder, non-git folder, deleted folder,
deleted Devstation worktree, archived Codex session, upper-case id, late log after `relistMs`, missing roots,
unreadable log). `read-path/test/location.test.ts` (fast-check: the OTel tag always wins and the log fills gaps;
incremental = rebuild for any batching and pass size; repo and worktree groupings add up to token_spend totals,
agent_insights agrees per key, a filter keeps exactly its row; examples: lookups only on new records, a late log
moves the rollups, a rebuild keeps a location whose log is gone and is idempotent, an OTel-tagged session still
gets branch/repo from its log). UI: `routes.test.ts` (round-trip with `repo`), `screens.test.ts` (columns,
filter, session page). Contract examples and JSON schemas updated.

**Dry run on this Mac** (read-only, script outside the repo, session ids from the live daemon's list route,
counts only): 15 sessions in the live index (0 OTel-tagged); Claude Code 10 of 14 resolved (9 with repo and
branch), Codex 1 of 1; 3 distinct repos, 4 distinct worktrees; 167 ms. The 4 unresolved Claude sessions have no
top-level transcript under `~/.claude/projects` (not investigated further).

**Defaults / deviations**
- Worktree id for non-Devstation folders: the folder name of the worktree's top level; two worktrees of one repo
  with the same folder name in different parents would merge (accepted).
- `telemetry_search`'s `worktree` filter is unchanged (per record OTel tag); it does not use the session location.
- A session that changes folder keeps the folder it started in; a session resumed in another folder keeps its first.
- Sessions without a log stay null; there is no repo fallback from Codex's `git.repository_url`.

## Codex turns, Coding Sessions dashboard, agent storage and purge (2026-12-21, branch `feat/session-location`)

Same branch and same rebuild as "Session location" (the index format is 3 for both; one rebuild covers them).

**1. Codex per-turn stats from the turn span.** Codex 0.179's token events (`codex.sse_event`) carry only
`conversation.id`; the `session_task.turn` span carries `turn.id`, `model`, `codex.turn.token_usage.{input_tokens,
cached_input_tokens, non_cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens,
total_tokens}`, `codex.turn.reasoning_effort` and start/end, but no `conversation.id` (checked read-only on the
scratch dump: one such span; its tokens equal the sum of that turn's two `sse_event` rows exactly, `input_tokens`
includes cached). It joins its session through the trace map (a `run_turn`/`codex.sampling` span on the same trace
names the session). The turn stat gains `span_totals` (the span's usage, normalized like a Codex row: input
excludes cached, cost from `CODEX_PRICES` as for rows, `requests` 0) and `effort`. Session totals, rollups and
token_spend still come only from the token rows. Shown per turn (`turnTokens`): a turn with a span shows its
span usage (`tokens_from: "turn_span"`, `requests` = rows carrying the turn id, 0 for Codex today); `(none)` gives
up what the spans claimed beyond their own rows (per field, never below 0), so the turn rows add up to the
session totals. `TurnRow` gains `tokens_from` and `effort`; agent_insights' per-turn cost percentiles use the same
numbers. Older Codex without the span: unchanged (`(none)`). UI: the session page's turns table gains Effort and
Tokens in/out. Tests `read-path/test/codex-turns.test.ts`: example (tokens, effort, duration, `(none)` empty,
totals = token_spend), no-span fallback, fast-check (any turns with/without spans, any pass size: turn rows sum
to the session totals, cost within 1e-6, session totals = token_spend, insights turn count).
Not done (owner's choice): no time-bucketing of other events into turns, no prompt linking by trace id.

**2. "Sessions" → "Coding Sessions"** (nav label and screen heading; the route `/sessions` is unchanged). Tests:
`ui/test/routes.test.ts` (nav labels), `ui/test/screens.test.ts` (heading).

**3–6 and layout: Coding Sessions is a stats dashboard.** One `agent_insights` call (POST /api/telemetry/insights,
`group_by: "tool"`, the screen's `WINDOWS.sessionsDays` window and repo filter, new opt-in `row_insights: true`
puts each row's full `Insights` on it) feeds every panel, so the screen shows the MCP's numbers. Panels, top to
bottom: cache hit rate; tokens by main agent / subagents / side calls; tools; skills. The sessions table moved to
the bottom inside a `<details>` "Show sessions (N)", collapsed by default; a background refresh keeps it open
once opened (`data-keep-open`). Session pages and links are unchanged.
- **3. Cache hit rate**: overall and per agent (Claude Code, Codex when it has data), with read and write tokens
  under each. Definition as insights: cache_read ÷ (input + cache_read + cache_write) tokens.
- **4. Main / subagent / side**: input, output, cache read, cache write and cost per category from `cost_split`,
  per agent. Subagent rows by type come from new `subagents.tokens_by_type` (the `agent:*` query sources grouped
  by their last segment, at most 10, costliest first). Codex has no query sources, so all of its tokens are main.
- **5. Tools**: new `Insights.tools` (at most 25, by total time): calls, failures, failure rate (the UI shows
  success = 1 − failure rate), rejections, total/p50/p90 time, mean `tool_input_size_bytes` and
  `tool_result_size_bytes` over the calls that carry them. Codex tools are included (Codex sends no sizes:
  "–"). MCP tools: Claude `tool_parameters` (JSON, only with OTEL_LOG_TOOL_DETAILS=1) `mcp_server_name` +
  `mcp_tool_name` → `mcp__<server>__<tool>`; Codex's non-empty `mcp_server` → `mcp__<server>__<tool_name>`;
  otherwise the reported name (`mcp_tool` for older Claude records). Checked against the monitoring docs at
  code.claude.com and the stored records read-only. **Unverified:** no stored record has an MCP tool with
  `tool_parameters` yet (the 4 `mcp_tool` results in the scratch dump predate the flag; a live search since
  18:23Z found none), so MCP naming is tested on synthetic records only.
- **6. Skills**: new `SessionAgg.skills` / `Insights.skills`, same stats, keyed by the Skill tool's
  `tool_parameters.skill_name` (`(unknown)` when the call has no details). The Skill call also counts as a
  `Skill` tool row. Empty state "No skill use recorded yet.". **Unverified against a real Skill call**: the store
  holds none; built and tested from synthetic records following the documented shape. Codex: its telemetry has
  skill-loading spans (`skills.*`, `load_skill_prompts`) but no record says which skill a turn used, so Codex
  skills are not shown.
- Contracts: `ToolStat` gains `sized_in`, `input_bytes`, `sized_out`, `result_bytes`; `SessionAgg.skills`;
  `ToolRow`; `Insights.tools`, `Insights.skills`, `subagents.tokens_by_type`; `AgentInsightsInput.row_insights`;
  `InsightsRow.insights?`. Stored details change shape, still format 3 (unreleased; the same rebuild).
- Cap: the new lists are emptied by `leanInsights` like the other lists, on the overall block first and then on
  each row, when a page would not fit. Property test: telemetry_get and agent_insights with `row_insights` stay
  under the smallest cap.
- Tests: `read-path/test/tools-skills.test.ts` (tools by total time with failure rate, p50/p90 and sizes; MCP
  naming for Claude and Codex; skills incl. `(unknown)` and a rejected skill; subagent tokens by type; fast-check:
  tool rows count every result once, skill rows every Skill call, responses under the cap);
  `read-path/test/insights.test.ts` (tokens_by_type); `ui/test/screens.test.ts` (dashboard: hit rates equal
  agent_insights, panel order, collapsed sessions table, exact rendering of a given hit rate, subagent type and
  skill row); `ui/test/ui.int.test.ts` (Chrome: dashboard first, rows hidden until the toggle is clicked);
  `daemon/test/ui-live.int.test.ts` (dashboard selector, session row attached).
- The in-process e2e station (`daemon/src/station.ts`) now gives the read path `homeLocator(<temp home>, <temp
  state>)`, so `devstation e2e` and the live UI test never read the real agent logs.

**7. Agent telemetry storage and a one-off purge (Coding Sessions).**
- *Storage stat*: from the existing storage accounting (`StorageAccountant`, GET /api/storage); no second
  accounting path. The daily snapshot's `agent.by_tool` entries gain optional `by_signal` and `oldest_hour`
  (optional, so older snapshots still parse; schema_version stays 1). `StoragePanel.agent` gains per tool
  `by_signal` (logs/traces/metrics: bytes, objects), `oldest_day` and `growth_bytes_per_day`, plus overall
  `oldest_day` and `growth_bytes_per_day`. Oldest = earliest hour partition in the key, i.e. when the collector
  wrote it, not the record's event time. Growth = net bytes change per day between the first and the latest
  daily snapshot in the 30-day trend (null with fewer than two snapshot days; retention and purges make it
  smaller or negative). Snapshots written before this change carry no signal split: that shows as no signal
  rows until the next accounting run (the 5-minute job writes the day's snapshot).
- *Purge*: "Delete agent telemetry older than [X] days" (all agents or one tool). Preview first
  (`POST /api/telemetry/purge/preview`: per area `agent/<tool>/<signal>` objects and bytes, total, `keep_from`),
  then an explicit "Delete N objects (size)" confirm (`POST /api/telemetry/purge`). Deletion is by key date
  with the retention sweeper's test (`expiredKeys`, `packages/ingest/src/retention.ts`): an object goes when its
  key's day ended at least X days ago, so the boundary day is kept whole. `agentPurgePlan` / `purgeAgent` live
  next to the sweeper and share its area helper with the Settings retention preview; the UI reuses the same
  area table. Config is not touched.
- *Guard and audit*: both routes are `guarded` like the Settings writes (same-origin `Origin` + `Host` and the
  page token, 403 otherwise, including no Origin). X < 1 or not an integer is a 400 (schema `int().min(1)`;
  the page's input also has min=1). The audit log records `agentPurge` with `older_than_days`, `tool`,
  `keep_from`, `objects`, `bytes`, then `sessions_written`/`rollups_written`; counts are recorded before the
  rebuild so a failed rebuild still logs what was deleted. Purges are serialized.
- *Index consistency: full rebuild.* After deleting, the daemon runs the existing index rebuild (exclusive
  with indexer passes), which recomputes every session detail, summary, rollup and the trace map from the raw
  objects left and deletes stale index objects, then runs a full storage accounting so the figures drop at
  once. A session whose objects were all purged disappears (summary, detail, rollups). A partly purged session
  (it spans the cutoff) is kept and recomputed from its surviving records only: its totals, turns, start time
  and token_spend shrink to what is left; its repo/worktree location carries over. Caveat: a rebuild also
  drops index entries for sessions whose raw objects were already removed by retention; with the defaults
  (agent 365 days = index 365 days) there are none, but with `agent_days` < `index_days` a purge also drops
  that older index-only history.
- *CLI*: `devstation telemetry purge --older-than <days> [--tool claude-code|codex] [--dry-run | --yes]`. Dry
  run unless `--yes` (and `--dry-run` wins). It runs locally against the store from config, because the guarded
  route only accepts the web UI; it refuses `--yes` when the daemon is down (exit 4, nothing deleted), deletes,
  appends a `cli` `agentPurge` audit entry with counts and bytes, then calls `POST /api/index/rebuild`. Not
  done from the CLI: the storage figures catch up at the next full accounting (daily, or a daemon restart),
  because the daemon's incremental job keeps its cached sizes for old hours.
- Tests (MemoryStore / throwaway stores only): `ingest/test/purge.test.ts` (example with per-area preview,
  index/app/undated objects kept, per tool; X < 1 refused; fast-check: after purge(X) no in-scope agent
  object older than X days remains, every newer and every out-of-scope object survives, preview = deleted);
  `daemon/test/purge.test.ts` (guard: other origin, no Origin, no or wrong token, foreign Host → 403 and nothing
  deleted; X < 1 → 400; preview then purge deletes exactly the previewed objects, a partly purged session's
  token_spend halves, storage equals raw bytes, audit entry with counts and bytes; a fully purged session leaves
  the index; per tool); `daemon/test/daemon.test.ts` (CLI dry run by default, `--yes`, `--dry-run` wins, bad
  input exit 2, daemon down exit 4, audit line, rebuild call); `read-path/test/overview.test.ts` (per-signal
  sums, oldest day, growth 500 B/day); `ui/test/mock.test.ts`, `ui/test/screens.test.ts` (storage figures
  equal the panel, preview/confirm rendering, empty preview has no delete button, input validation, notice);
  `ui/test/ui.int.test.ts` (Chrome: figures equal direct sums, min=1 blocks submit, preview deletes nothing,
  confirm deletes exactly the previewed count, figures follow). The UI mock now holds 45-day-old Codex objects.

## Coding Sessions filters and top-line storage (2026-12-21, branch `feat/sessions-filters`)

Owner asked: repo selector as a dropdown multiselect; a Claude Code / Codex dropdown at the top instead of
per-agent segments in every panel; one top-line storage number instead of the per-tool table, unfiltered.

- **Agent dropdown** (`?tool=claude-code|codex`, absent = all agents) under the heading. It filters the whole
  screen: the dashboard renders agent_insights' `overall.insights` for the selection (one cache hit rate; main /
  subagents by type / side; tools; skills), no per-tool segments. The screen's call no longer uses `group_by` /
  `row_insights` (the MCP option stays). With Codex selected the skills panel says Codex telemetry does not
  identify skill use. Across both agents a tool name both report (e.g. an MCP tool) is one row with calls,
  failures, rejections and time added; sizes stay means over the calls that report them (Claude's).
- **Repo multiselect**: `<details class="dropdown">` with one checkbox per repo plus "All" (clears); summary
  "Repos: All" / the name / "N repos". URL `?repo=a&repo=b` (sorted, deduplicated). Options are every repo seen in
  the window whatever the filters, plus any selected repo not seen (so it can be unticked). Changes navigate in
  place (no loading placeholder), so the dropdown stays open while ticking; a click elsewhere closes it. Repo
  links in the session table and on the session page still open the one-repo filter.
- **Contract**: `repo` on `telemetry_list`, `token_spend` and `agent_insights` is now `RepoFilterSchema` =
  `string | string[]` (array non-empty), matching any listed repo; a plain string behaves exactly as before.
  `repoMatches()` in contracts is the one matcher (read path and UI mock). Schemas regenerated; examples added.
  HTTP routes reuse the schemas, so they accept lists too. Index format unchanged (no rebuild).
- **Storage**: one figure, `StoragePanel.agent.bytes`, with "As of …"; it ignores the filters. The purge form,
  preview (areas table) and confirm are unchanged. `/api/storage` unchanged.
- Subtitle names the selection ("Agent activity in the last 7 days · Codex · 2 repos."). The collapsed sessions
  table stays at the bottom and follows both filters. Refreshes keep the filters (they live in the URL), open
  disclosures and the purge state.
- UI mock: the Codex session is in a second repo (`scaffold`) and has Codex-shaped insights (`exec_command`, no
  subagents or skills); the mock's insights honour `tool` and repo lists.
- Tests: contracts (string / list / empty list per tool; fast-check `repoMatches`); `read-path/test/location.test.ts`
  (fast-check: a repo set gives the union of each repo's list items, insights sessions and totals, spend totals
  add up, a one-item list equals the string); `read-path/test/tools-skills.test.ts` (example: Claude's and Codex's
  `mcp__docs__search` merge into one overall row; fast-check: `tool` filter's overall = that tool's row insights,
  all-agents tool rows = per-name sums); `ui/test/routes.test.ts` (round trip with repo sets and tool);
  `ui/test/screens.test.ts` (selectors, subtitle, one set of figures per selection, storage figure unfiltered);
  `ui/test/ui.int.test.ts` (Chrome: dropdown and checkboxes change URL and screen in place, All clears, Back
  restores, repo link; purge refresh keeps the filters and the open sessions table).

## Lead review of Phase 2 (2026-12-18)

Gates run by the lead on `integration` after merging `track/electron` (head `ba8270f`):
- `pnpm install --frozen-lockfile` 0; `pnpm lint` 0; `pnpm typecheck` 0; `pnpm schemas --check` 0.
- `pnpm test`: 35 files, **324 passed**.
- `pnpm test:int`: 17 files passed, 1 skipped (gated live M3); **76 tests passed, 5 skipped**; one file
  (`failure.int.test.ts`) failed in `beforeAll`: its stack did not come up within 180 s while the whole suite ran
  in parallel on a busy colima (~10 other projects' containers running). Re-run alone: **3/3 passed**. Recorded as a
  load timeout, not a product failure; watch for recurrence.
- **Bug found and fixed** (`ace4f90`, `ba8270f`): the UI mock's `rebaseTimes` shifted ISO dates by
  `round(shift / 1 day)` while times moved by the exact shift, so after 16:20 UTC every day the spend rollup's date
  landed on tomorrow and `/spend` showed nothing (`ui.int.test.ts` failed deterministically). Dates now move by the
  calendar-day change of `EXAMPLE_NOW`; fast-check property test added.

## Repo layout

| Path | What |
| --- | --- |
| `packages/contracts` | Zod schemas + helpers, generated JSON Schemas in `schemas/`, examples in `examples/`, recorded fixtures in `fixtures/` |
| `packages/store` | `S3Store` (AWS SDK, endpoint from config) and `MemoryStore` |
| `packages/fixture-app` | Zero-dependency service meeting the repo contract |
| `packages/ingest` | Compose stack (collector, RustFS, Postgres, ElasticMQ), collector routing, retention, `agents setup`, shell hook, LaunchAgent plist, doctor |
| `packages/worktrees` | Registry, ports, env file, template/clone databases, SQS namespaces, reaper, orphan sweep |
| `packages/read-path` | Indexer, token normalization, MCP server (HTTP + stdio), storage accounting, activity |
| `packages/ui` | Web UI (static SPA, `UI_DIST_DIR`), mock daemon for UI tests, Electron shell core |
| `packages/daemon` | `devstationd` (`src/main.ts`) wiring the three modules; overview/worktree composition (`src/overview.ts`); CLI (`src/cli.ts`, entry `src/cli-main.ts`); `devstation e2e` (`src/e2e.ts`); isolated test station (`src/station.ts`) |

Gates: `pnpm lint` (oxlint + eslint strict type-checked), `pnpm typecheck` (tsc), `pnpm test` (unit), `pnpm test:int`
(integration: Docker/colima, Postgres, git, installed Chrome), `node packages/contracts/scripts/gen-schemas.ts --check`.
Runtime: Node 24.4 runs `.ts` directly. The web UI is the only build: `pnpm --filter @devstation/ui build` writes
`packages/ui/dist/` (gitignored); devstationd serves it at `/` (a placeholder page if it is missing).

## How the daemon is wired

- `startDaemon` builds `createIngestModule`, `createWorktreesModule`, `createReadPathModule` from one `ModuleDeps`
  (config, state dir, `S3Store`, clock, log, notify/emit → the SSE `EventBus`). `devstationd` brings the stack up at
  start (single-flight, shared with `POST /api/stack/up`), then starts the jobs.
- Jobs: indexer, health (caches checks, emits `health` + `overview.updated` on change), storage accounting (incremental
  + daily full), worktree reconcile, template check, reaper (records last run/ok for the overview), retention sweep, and
  `overview-watch` (every health interval: composes the overview, tracks export-failure / queue / `_unassigned` growth,
  feeds telemetry times to `worktrees.touch` for idle detection, raises a notification per new warning).
- `overview` and `worktreeGet` are composed in `src/overview.ts` (pure, unit + property tested). An input that cannot
  be read (e.g. store down) becomes an `unavailable:<input>` pipeline warning instead of a 500. `storage` gets
  `database_bytes` from live worktree status. Worktree mutations emit `worktree.updated`.
- `/mcp` is the read path's handler; `/api/events` is SSE; the UI is served from `@devstation/ui`'s `UI_DIST_DIR`.
- CLI: every command goes through the daemon API except three that are local by nature: `shell-init` (runs at every
  shell start), `agents setup` (edits the user's own files under `$HOME`), `e2e` (starts its own isolated station).
  Added `worktree keep <id> [--hours N | --clear]`.

## Verified (automated, passing)

| Check | Test |
| --- | --- |
| M0 both checks | `packages/contracts/test/contracts.test.ts`, `packages/fixture-app/test/boot.test.ts` |
| M1 all six | `packages/ingest/test/stack.int.test.ts` (up+doctor, routing within 20 s, agent prefix, `_unassigned`, lifecycle read-back + sweeper, store restart); `lifecycle.int.test.ts`; daemon level: `packages/daemon/test/cli.int.test.ts` "up, then … doctor passes", `failure.int.test.ts` store restart |
| M2 except logout/login | `packages/worktrees/test/m2.int.test.ts`; daemon level: `isolation.int.test.ts`, `cli.int.test.ts` (adopt, db reset, keep), `e2e.int.test.ts` step 1–2 |
| M3 | Captured live in Phase 0/1 (fixtures); `packages/ingest/test/agents.int.test.ts` is gated by `DEVSTATION_LIVE_AGENTS=1` and was not re-run in Phase 2 |
| M4 all seven | `packages/read-path/test/m4.test.ts`, `indexer.test.ts`, `m4-real-bucket.int.test.ts` |
| M5 all seven | `packages/worktrees/test/m5.int.test.ts`, `dry-run.test.ts`; daemon level: `isolation.int.test.ts` (interrupted reap with a killed devstationd, orphan sweep, stale build, clone cleanup) |
| M6 four of six | `packages/daemon/test/ui-live.int.test.ts` (Chrome against a real daemon: every screen loads from live data; storage figures equal per-prefix sums; stack lists ports and last log time; stopped collector shows within 60 s); `notify.int.test.ts` + `packages/ui/test/ui.int.test.ts` (flag → notification with the worktree link → shell opens the page, recording host) |
| `devstation e2e --replay`, all seven steps | `packages/daemon/test/e2e.int.test.ts` (runs `bin/devstation e2e --replay` as a child process) |
| Six database isolation tests | `packages/daemon/test/isolation.int.test.ts` (child-process devstationd, CLI + API only) |
| Three failure tests | `packages/daemon/test/failure.int.test.ts` |
| Overview composition, notifications dedupe, CLI local commands, replay rebasing | `packages/daemon/test/overview.test.ts`, `daemon.test.ts`, `e2e.test.ts` (fast-check) |

## Live e2e

**Passed, all 7 steps** (lead run from `main` at `ba8270f`, 2026-12-18 08:39 PST, 22 s; station torn down after;
codex 14170 in / 5 out, claude-code 2 in / 4 out uncached). History of the two Phase 2 attempts that preceded it:
1. Run 1 never started: `cli.ts` ran `main` under top-level await and `e2e.ts → station.ts → cli.ts` deadlocked on it
   (no agent ran, no tokens). Fixed: the entry moved to `src/cli-main.ts`; `e2e.int.test.ts` now runs the real bin.
2. Run 2 passed steps 1–3 (both tools ran in the first worktree in 5.9 s) and failed step 4: "codex session has no
   token totals". Cause: the step checked totals as soon as both sessions were listed, but the tools export in batches
   and the token-bearing records arrive later. Reproduced without tokens (replay with token exports 8 s late: both
   sessions first listed with 0/0). Fixed: step 4 waits for both sessions' totals; the replay now always delivers
   token exports late, so `e2e.int.test.ts` covers this ordering.
Both fixes are confirmed by the passing lead run above.

## Manual / not automatable here

- M2 "daemon running after a logout and login" (LaunchAgent; launchctl is never run by tests).
- M6 "closing the desktop app does not interrupt collection" and the native notification banner: the Electron
  shell is not downloaded/run; its core is tested with a recording host.
- M3 live checks (token-spending, gated).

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
9. **`ports.store` / `ports.queue` removed** (contract change). The store and queue ports come only from
   `store.endpoint` / `queue.endpoint`; a local endpoint makes the stack publish on that endpoint's port. `ports` is
   strict, so a stale `ports.store` is a config error, not silently ignored.
10. **`collector.agent_service_patterns` is `[{pattern, tool}]`** (contract change): a pattern can only map to a known
    tool (`claude-code`, `codex`), so every agent key parses. First match wins. Default `^claude-code`, `^codex`.
11. **ElasticMQ in the stack** (`IMAGES.elasticmq` 1.6.15): `127.0.0.1:<queue port>`, named volume
    `elasticmq-data` with queue/message persistence, `user: "0:0"` (the image's user cannot write a fresh named
    volume), wget `ListQueues` health check; `doctor` has a `queue` check.
12. **Orphan sweep** ignores app prefixes that are not worktree-id shaped (`_doctor`, `_unassigned`, `_invalid`).
13. **Examples fixed:** `spend-rollup.json` Codex cost 0.131472 (computed, from code); `overview.json` flagged
    worktree ports 41020/41021 (clashed with another example worktree).
14. **Disk free** in the overview is the host filesystem holding the state dir (`statfs`), not the colima VM disk
    where the named volumes live.
15. **Notifications:** the daemon notifies each new overview warning once (key: code + link), except those a module
    already notifies (collector/store down: ingest; new flag and new orphans: reaper).
16. **`devstation e2e` runs in its own isolated station** (temp state + HOME, free ports, own Compose project,
    1-s collector batch, 2-s jobs, 5-s indexer settle), never against the user's running station, so it cannot touch
    real data or the canonical ports.
17. **Spec gap (closed 2026-12-22 by `devstation install`):** DESIGN's CLI list has no command to install the LaunchAgent. `@devstation/ingest`
    `installLaunchAgent` writes the plist; loading it (`launchctl bootstrap`) is an owner step.
18. **Notifications off by default** (`notifications.enabled`, Settings; owner request): DESIGN says every
    warning raises a desktop notification. Warnings stay on the overview. See "Settings".
19. **System screen renamed Settings, pinned versions not shown** (owner request); `/system` redirects.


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
| `agents setup`, `shell-init`, LaunchAgent on the real HOME | LaunchAgent: **owner OK** (2026-12-18) to install at go-live. `agents setup` and the `~/.zshrc` line: **the owner runs them**; Claude does not edit `~/.claude/settings.json`, `~/.codex/config.toml` or rc files |
| Freeing canonical ports | **Owner OK** (2026-12-18) to free 4317/4318/5432/9324. 4317/4318 freed themselves (Jaeger exited). 5432: stop `skill-connector-postgres-1` at go-live (undo: `docker start skill-connector-postgres-1`). 9324 is now held by `preview-photo-queue-1` (bookbuilder `preview` worktree, started 2026-12-18 07:58 PST), not the container the OK covered: asked the owner |
| Electron install and `devstation://` registration | **Owner OK** (2026-12-18). Undo recipe in the Electron section |
| Before going live | Free 4317/4318 (Jaeger), 5432 (skill-connector-postgres), 9324 (bookbuilder photo-queue) or point config at other ports/endpoints; `pnpm --filter @devstation/ui build`; `devstation agents setup` + `eval "$(devstation shell-init zsh)"` in `~/.zshrc`; write the plist with `installLaunchAgent({ home })` and `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`; Electron download only if you want the desktop shell; one live `devstation e2e` |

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
browser on a `devstation://` link; the dock icon (the stock Electron icon and name show under `pnpm … shell`; the
installed `Devstation.app` has its own, see "Devstation.app in the Dock").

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

## Devstation.app in the Dock (2026-12-18, branch `track/dock-app`)

Installed at `~/Applications/Devstation.app`, with a Dock tile, and it is the `devstation://` handler. It connects to
the live daemon (`DEVSTATION_URL`, else `~/.devstation/config.json`, else 127.0.0.1:4700) and never starts or stops it.

**Rebuild and reinstall after code changes** (quit Devstation first; the script refuses while it runs):

```sh
pnpm --filter @devstation/ui run install-app
```

It bundles the shell, builds the icon, assembles the app in a temp dir, replaces `~/Applications/Devstation.app`
(only if that path holds a `dev.devstation.app` bundle), registers it with Launch Services (`lsregister -f`) and
launches it once, which re-registers `devstation://` to it. The Dock tile points at the path, so it survives.
`pnpm --filter @devstation/ui run package [-- --out DIR]` only builds the app (default `packages/ui/shell/dist/`).
Needs the Electron binary in this checkout (`pnpm --filter @devstation/ui exec install-electron`).

Decisions and versions:
- **Hand-assembled bundle, no new dependency** (`packages/ui/src/app-bundle.ts`, script `scripts/package-app.ts`):
  `ditto` the installed, checksum-verified Electron.app, rename the executable to `Devstation`, put `main.mjs` and a
  `package.json` (`productName: Devstation`) in `Contents/Resources/app/`, drop `default_app.asar` and its
  `ElectronAsarIntegrity` entry, rewrite Info.plist via `plutil`, re-sign ad hoc (`codesign --force --deep -s -`, as
  the stock Electron is ad-hoc signed) and `codesign --verify --deep --strict`. Chosen over `@electron/packager`
  because it needs no new dependency tree or release-age pin, downloads nothing, and the bundled Electron is by
  construction the lockfile's. Helper apps keep their stock `Electron Helper*` names (Electron finds them by its
  product name; verified: renderer and GPU helpers start and the page loads).
- **Electron 45.8.1** (unchanged, lockfile). App version 0.1.0 (from `packages/ui/package.json`).
- Info.plist: `CFBundleName`/`CFBundleDisplayName`/`CFBundleExecutable` `Devstation`, `CFBundleIdentifier`
  `dev.devstation.app`, `CFBundleIconFile` `Devstation.icns`, `CFBundleURLTypes` declaring `devstation`.
- Icon: original SVG `packages/ui/assets/icon.svg` → Quick Look (`qlmanage -t -s 1024`) → `sips` → `iconutil`.
  The `.icns` is generated at build time, not committed. App data lives in `~/Library/Application Support/Devstation`.

Verified:
- Unit `packages/ui/test/app-bundle.test.ts` (Info.plist rewrite incl. a fast-check property that all other keys are
  kept, scheme equals the shell's `DEEP_LINK_SCHEME`, manifest, iconset names/sizes).
- Int `packages/ui/test/app-bundle.int.test.ts` (`pnpm test:int packages/ui/test/app-bundle.int.test.ts`): assembles
  into a temp dir, checks plist/files/signature and Electron framework version = the `electron` package's, launches it
  via Playwright `_electron` against the mock daemon (`getName()` Devstation, `isPackaged`, overview loads), then
  `lsregister -u` and deletes the temp bundle. Passed.
- Installed app: `open -a ~/Applications/Devstation.app` → process
  `~/Applications/Devstation.app/Contents/MacOS/Devstation`, System Events name `Devstation`, one window,
  TCP connections to 127.0.0.1:4700. Playwright against the installed executable (private `--user-data-dir`, no
  `DEVSTATION_URL`): Electron 45.8.1, URL `http://127.0.0.1:4700/`, title `Overview · Devstation`, live storage and
  pipeline health shown, no page errors.
- Launch Services: `NSWorkspace URLForApplicationToOpenURL(devstation://overview)` →
  `~/Applications/Devstation.app`, the only candidate.
- Dock: `defaults read com.apple.dock persistent-apps` contains `file://$HOME/Applications/Devstation.app/`
  (35 → 36 tiles, added once). Dock prefs were backed up first with `defaults export com.apple.dock`.

Not verified: a real click on the Dock tile (needs a human; `open -a` stands in for it); a screenshot via
`screencapture` (no Screen Recording permission here; Playwright's page screenshot was used instead); the
notification banner under the new bundle id; how the tile looks at Dock size (the icns was only checked as a
1024 px render).

Caveat: the dev shell (`pnpm --filter @devstation/ui shell`) and `electron.int.test.ts` run bare Electron, which calls
`setAsDefaultProtocolClient` and re-points `devstation://` at `com.github.Electron`. Launch Devstation from the Dock
once afterwards to take it back.

Undo:

```sh
osascript -e 'quit app "Devstation"'
# Dock tile (removes only this tile, keeps every other change)
defaults export com.apple.dock - | python3 -c '
import os, plistlib, sys
d = plistlib.loads(sys.stdin.buffer.read())
url = "file://" + os.path.expanduser("~/Applications/Devstation.app/")
d["persistent-apps"] = [t for t in d["persistent-apps"] if t.get("tile-data", {}).get("file-data", {}).get("_CFURLString") != url]
sys.stdout.buffer.write(plistlib.dumps(d))' > /tmp/dock.plist && defaults import com.apple.dock /tmp/dock.plist && killall Dock
# App and its protocol handler: unregister, then delete. No other app declares devstation://, so links then open nothing.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u ~/Applications/Devstation.app
rm -rf ~/Applications/Devstation.app ~/Library/Application\ Support/Devstation
```

The Dock tile removal was dry-run (finds exactly that one tile); the app/handler undo was not executed.

## How to resume

Read this file, then `packages/*/README.md`. Branch `integration` holds Phase 2; the lead reviews and merges it.
Contracts change only via the lead: regenerate schemas (`pnpm schemas`) and examples, update tests. Captures live in
gitignored `.capture/`; rebuild fixtures with `node packages/contracts/scripts/build-fixtures.ts .capture`.
Daemon-level int tests start an isolated station each (`src/station.ts`): ~10–30 s with cached images.

## Coding Sessions window selector and cache panel (2026-12-21)
- Window selector at the top (Last 24 hours / 7 / 30 / 90 days / year), `?days=N`; default last 30 days (was a fixed 7). It sets the window for the dashboard and the session list; Unknown `days` values fall back to the default.
- Cache hit rate panel shows the rate only (no agent label, no read/write token line); the agent dropdown already says which agent.
- Verified: unit, route property test (days round-trips), Chrome int test (select, URL, Back restores the window). Unchanged: index format, MCP contracts.
- The "Agent activity in the last N days" subtitle is removed; the selectors say the window, agent and repos.

## `devstation install` and Coding Sessions auto-refresh (2026-12-22)

**Why.** After a reboot the daemon's LaunchAgent started, but the Docker VM (colima) did not, so the collector
was down and Claude/Codex telemetry was dropped until someone ran `colima start`. Nothing installed the login
items either: the LaunchAgent was an owner step (spec gap 17).

- `devstation install [--dry-run]` (runs locally, no daemon needed):
  1. Docker at login: `brew services info colima --json`; when colima is installed but not registered, runs
     `brew services start colima`. Already registered: nothing. No brew / no colima formula: skipped, with a note
     to make whatever Docker is in use start at login.
  2. devstationd at login: writes `~/Library/LaunchAgents/dev.devstation.devstationd.plist` and reloads it
     (`launchctl bootout` + `bootstrap`). When the plist on disk already matches and `launchctl print` finds the
     agent loaded, it does nothing (a reload restarts devstationd).
  `--dry-run` only reads (`brew services info`, no file written, no launchctl). Code: `packages/ingest/src/login.ts`
  (`colimaLoginState`, `colimaLoginAction`, `ensureColimaAtLogin`), `installLaunchAgent({ dryRun })` and
  `launchAgentPath` in `launchagent.ts`, the `install` case in `packages/daemon/src/cli.ts`.
- On this Mac the owner ran `brew services start colima` themselves (2026-12-22, 20:05Z); `brew services info`
  reports `registered: true`, file `~/Library/LaunchAgents/sh.brew.colima.plist` (`colima start -f`, RunAtLoad).
  Because colima was already running when it was registered, launchd's `colima start -f` exits at once ("already
  running") and is restarted every 10 s until the next login, when it owns the VM. Harmless; log lines only.
- Coding Sessions reloads itself every 60 s (`SESSIONS_REFRESH_MS`) while the page is visible, and at once when
  the page becomes visible again with data a minute old. The overview's 15 s poll now also pauses while hidden.
  Policy: `refreshDue(screen, visible, sinceLoadMs)` in `packages/ui/src/screens.ts`. A background reload keeps
  the page on failure, open disclosures (repo dropdown, sessions list) and the purge form. Measured cost of a
  warm reload on the live daemon (30-day window: list + insights + storage): 0.15 to 0.19 s.
- Tests: `ingest/test/login.test.ts` (brew states, fast-check: only `unregistered` runs a command, and only
  `brew services start colima`), `launchagent.test.ts` (unchanged plist left alone; dry run writes nothing),
  `daemon/test/daemon.test.ts` (CLI install: dry run, install, rerun is a no-op, failed bootstrap exits 1;
  all against a temp HOME and a recording runner, never real brew or launchctl), `ui/test/screens.test.ts`
  (fast-check over screens × visibility × age).
- Not covered: a doctor check for "Docker starts at login" (`brew services` under a temp HOME reads the temp
  LaunchAgents dir, so the int test's "doctor passes" would need a stub; left out).
