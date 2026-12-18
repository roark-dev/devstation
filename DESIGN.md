# Local dev workstation: design doc and spec

Dec 17, 2026 · @ben

Exported from the [Claude doc of the same name](https://claude.ai/artifact/WjXw3zAQfkMw7uqd7H4fs6), which stays the source of truth. The two diagrams are redrawn here as Mermaid.

## Summary

Devstation (working name) is one always-on local service. It collects OTLP telemetry from coding agents and local apps into an S3-compatible bucket, gives every git worktree its own ports and database, and removes stale worktrees along with their data.

The work splits into two workstreams: a standalone workstation repo, and changes to the TypeScript scaffold repo so it meets a one-page contract. The eval station is out of scope and has [its own doc](https://claude.ai/artifact/T4sdc1jhSGgSaDvei5qufD).

The build runs in four phases: contracts, five parallel tracks, integration, then a soak period. One end-to-end script decides when it is done.

| Area | Decision |
| --- | --- |
| Write path | Store raw OTLP exactly as received: logs, traces and metrics. No normalization on ingest. |
| Store | RustFS locally, AWS S3 in production. All access is plain S3 calls with the endpoint in config, so the switch is one line. |
| Layout | Two top-level prefixes: `agent/` for Claude Code and Codex, `app/<worktree>/` for local services. |
| Retention | Agent telemetry is kept long term by a bucket lifecycle rule. App telemetry dies with its worktree. |
| Worktrees | A registry assigns each worktree a block of 10 ports and a database cloned from a template. |
| Cleanup | One reaper removes a worktree, its database, its ports and its app logs. Triggers: merged PR, or 48 hours idle. Only clean, fully pushed worktrees are removed. The rest are flagged. |
| Agent access | An MCP server with four read-only tools: list, get, search, token spend. Each filters by kind, worktree, service and time. |
| Runtime | A daemon started at login. The CLI, the UI and the MCP server are clients of its API. The desktop app is a thin Electron shell around the UI. |

Choices marked “default” in later sections were made to keep the spec complete. They are collected under Open questions.

## Goals and non-goals

Goals:

1. Capture every OTLP record Claude Code and Codex emit, at full granularity, and keep it long enough to study token spend and working habits.
2. Capture OTLP logs and traces from local apps so an agent can debug them through the same MCP tools it would use in production.
3. Keep local storage shaped like production: S3 objects, the same key layout, the same MCP server.
4. Run several worktrees of one repo at once with no port or database collisions.
5. Keep disk use and worktree sprawl bounded without manual cleanup.

Non-goals:

- The eval station for human review of LLM output. This design only reserves a navigation slot and the notification channel for it.
- Dashboards, alerting or a metrics database. Metrics are stored raw; the only chart is token spend.
- Multi-user or remote access. Every listener binds to 127.0.0.1.
- Production rollout of the MCP server. The design keeps it portable; deploying it is separate work.
- Full-text indexing. Search is a bounded scan over a time window.

## Architecture

One daemon owns all state, three infrastructure services sit behind it, and everything else is a client.

```mermaid
flowchart TB
    agents["Coding agents<br/>Claude Code and Codex<br/>logs, traces and metrics"]
    services["Worktree services<br/>API, workers and agent service, per worktree<br/>own port block and database, read from .env.devstation"]
    collector["Collector<br/>OTLP in on port 4318<br/>stamps kind and key prefix<br/>batches every 10 seconds"]
    bucket[("RustFS bucket<br/>S3 API on port 9000<br/>agent/ app/ index/<br/>raw OTLP JSON, gzipped")]
    postgres[("Postgres<br/>port 5432<br/>one template per repo<br/>one database per worktree")]
    daemon["devstationd, the daemon, on port 4700<br/>registry, port blocks, database clone and drop, indexer, reaper<br/>serves the HTTP API, the web UI and the MCP endpoint"]
    cli["CLI<br/>devstation commands"]
    ui["Web UI and desktop app<br/>Electron shell and alerts"]
    mcp["MCP clients<br/>list, get, search, spend"]

    agents -- OTLP --> collector
    services -- OTLP --> collector
    services -- SQL --> postgres
    collector -- put --> bucket
    daemon -- "config, health" --> collector
    daemon -- "index, read, delete" --> bucket
    daemon -- "create, drop" --> postgres
    daemon -. "writes .env.devstation" .-> services
    cli -- "HTTP API" --> daemon
    ui -- "HTTP API" --> daemon
    mcp -- MCP --> daemon
```

Telemetry flows from agents and apps, through the collector, into the bucket. The daemon manages the three infrastructure services, and every client reaches them through it. The dashed line is the daemon writing each worktree’s env file.

| Component | Role | Listens on | Runs as |
| --- | --- | --- | --- |
| OpenTelemetry Collector, contrib build | Receives OTLP from agents and apps, stamps kind and key prefix, writes batches to the bucket | 4318 (OTLP/HTTP), 4317 (gRPC) | Container |
| RustFS | S3-compatible store holding the `devstation-telemetry` bucket | 9000 | Container, data on a host volume |
| Postgres | One server: a template database per repo, one database per worktree | 5432 | Container |
| `devstationd` | Registry, port and database allocation, indexer, reaper, HTTP API, web UI, MCP endpoint | 4700 | Native process started at login |
| `devstation` CLI | Thin client of the daemon API | none | On demand |
| Desktop app | Electron window on the web UI, plus notifications and deep links | none | User app |
| Worktree services | A repo’s API, workers and agent service | A block of 10 ports, from 41000 up | Started by the developer or an agent |

Three rules hold the design together:

- The workstation is repo-agnostic. It knows nothing about TypeScript. A repo plugs in through the contract in this doc.
- Only the collector writes raw telemetry. Only the daemon deletes it. Every reader goes through the S3 API.
- The daemon is the single writer of the registry. The CLI, the UI and the reaper all go through its API.

State lives in three places: the bucket (raw telemetry and derived index objects), Postgres (application data), and `~/.devstation/` (registry, config, audit log).

Ports are defaults, set in `~/.devstation/config.json`. The three infrastructure services run under Docker Compose: image tags are pinned and teardown is one command, at the cost of Docker running from login.

## Telemetry sources

All three sources send OTLP over HTTP to `http://localhost:4318`. The settings below were checked against vendor docs on 17 December 2026. Both tools change often, so setup ships as a command, `devstation agents setup`, written against the live docs at build time.

### Claude Code

Settings go in the `env` block of `~/.claude/settings.json`. Claude Code ignores OpenTelemetry exporter variables in a repository’s `.claude/settings.json` and `.claude/settings.local.json`, so this must be user-level ([monitoring docs](https://code.claude.com/docs/en/monitoring-usage)).

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_TRACES_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318",
    "OTEL_LOG_USER_PROMPTS": "1",
    "OTEL_LOG_TOOL_DETAILS": "1",
    "OTEL_LOG_TOOL_CONTENT": "1"
  }
}
```

- Traces are beta. They need both `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` and `OTEL_TRACES_EXPORTER`.
- The three `OTEL_LOG_*` flags add prompt text, tool arguments and tool output, all off by default. `OTEL_LOG_RAW_API_BODIES` stays off (default); it adds the full conversation to every request record.
- Do not set `OTEL_RESOURCE_ATTRIBUTES` here. The shell hook below sets it per worktree.
- Token data is on `claude_code.api_request` events: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `cost_usd`, `model`. The session key is `session.id`; `prompt.id` groups the events of one prompt.
- `service.name` is `claude-code` for terminal sessions and `claude-code-desktop` for the desktop app’s Code tab.
- To verify: submit a prompt and look for a `claude_code.user_prompt` event. If nothing arrives, run `claude --debug-file <path>` and look for `[3P telemetry]` errors.

### Codex

Settings go in `~/.codex/config.toml`. Codex ignores `otel` keys in a project-level `.codex/config.toml` ([config reference](https://learn.chatgpt.com/docs/config-file/config-reference)).

```toml
[otel]
environment = "local"
log_user_prompt = true

[otel.exporter.otlp-http]
endpoint = "http://localhost:4318/v1/logs"
protocol = "binary"

[otel.trace_exporter.otlp-http]
endpoint = "http://localhost:4318/v1/traces"
protocol = "binary"

[otel.metrics_exporter.otlp-http]
endpoint = "http://localhost:4318/v1/metrics"
protocol = "binary"
```

- Each signal has its own exporter table and its own full endpoint path. The table selects the exporter; a string such as `trace_exporter = "otlp-http"` alongside it is rejected ([Opik guide](https://www.comet.com/docs/opik/integrations/openai-codex.md)).
- Use `otlp-http`. A gRPC export problem that fills traces with HTTP/2 transport spans is [reported](https://github.com/openai/codex/discussions/17687).
- Token counts arrive through the logs exporter, on `codex.sse_event` records of kind `response.completed`: `input_token_count`, `output_token_count`, `cached_token_count`, `reasoning_token_count`, `tool_token_count` ([Coralogix reference](https://coralogix.com/docs/integrations/ai-observability/codex-cli/index.md)). The session key is `conversation.id`. No cost attribute is documented, so cost is computed on read.
- `service.name` is reported as `codex-cli`, `codex_cli_rs`, `codex_exec` or `codex_tui`, depending on version and entry point. Match on the `codex` prefix.
- Setting `metrics_exporter` replaces Codex’s default metrics destination.
- A [report](https://github.com/openai/codex/issues/21382) says the IDE extension and desktop app did not export with CLI config. Check each entry point.

### Worktree tag on agent sessions

Neither tool can take telemetry settings from a repository, so the worktree tag comes from the shell.

- `devstation shell-init` installs a zsh and bash hook. Inside a registered worktree it exports `OTEL_RESOURCE_ATTRIBUTES=devstation.worktree=<id>,devstation.repo=<repo>`, and nothing else. It never exports an endpoint.
- Claude Code copies `OTEL_RESOURCE_ATTRIBUTES` keys onto every event and into the resource block. Codex is [documented by AWS](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-codex.html) as taking identity attributes from the same variable; confirm with a captured record.
- Values cannot contain spaces or commas, which is one reason worktree ids are slugs.
- Sessions started outside a hooked shell, such as desktop apps and IDE extensions, arrive untagged. They are stored under `agent/` with an empty worktree field.

### Local apps

Apps take their OTLP settings from the `.env.devstation` file in their worktree, never from the parent process. Two documented Claude Code behaviours drive this:

- Claude Code does not pass `OTEL_*` variables to commands it runs through Bash. An app started by an agent must load the env file itself.
- With tracing on, Claude Code sets `TRACEPARENT` on the Bash commands it runs. A script or test runner that honors it joins the agent’s trace, which links an agent session to the app traces it caused.

## Collector pipeline

The collector classifies, computes a key prefix, and writes. It does not parse, sample, redact or normalize.

1. Receive OTLP on 4318 and 4317.
2. Classify each resource and stamp `devstation.kind`. A resource is `agent` when `service.name` starts with `claude-code` or `codex`; everything else is `app`. The pattern list is config, so another coding agent is one more pattern.
3. Compute `devstation.s3_prefix` from kind, tool or worktree, service, and signal.
4. Batch for 10 seconds (default), then write with the `awss3` exporter as gzipped OTLP JSON.

Exporter settings, using keys from the [awss3 exporter docs](https://pkg.go.dev/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/awss3exporter) at v0.167.0:

```yaml
exporters:
  awss3:
    s3uploader:
      region: us-east-1
      s3_bucket: devstation-telemetry
      s3_prefix: unrouted
      s3_partition_format: "%Y/%m/%d/%H"
      s3_partition_timezone: UTC
      endpoint: http://rustfs:9000
      s3_force_path_style: true
      disable_ssl: true
      compression: gzip
      unique_key_func_name: uuidv7
      access_key: ${env:AWS_ACCESS_KEY_ID}
      secret_key: ${env:AWS_SECRET_ACCESS_KEY}
    marshaler: otlp_json
    resource_attrs_to_s3:
      s3_prefix: devstation.s3_prefix
```

`resource_attrs_to_s3` sends each resource to the prefix held in its `devstation.s3_prefix` attribute. The exporter splits uploads so one object never mixes prefixes.

One transform processor per signal sets the prefix, because the signal name is a literal in the path. A sketch for logs, to be validated against the pinned collector version:

```yaml
processors:
  transform/route_logs:
    log_statements:
      - context: resource
        statements:
          - set(attributes["devstation.kind"], "app")
          - set(attributes["devstation.kind"], "agent") where IsMatch(attributes["service.name"], "^(claude-code|codex)")
          - set(attributes["devstation.tool"], "claude-code") where IsMatch(attributes["service.name"], "^claude-code")
          - set(attributes["devstation.tool"], "codex") where IsMatch(attributes["service.name"], "^codex")
          - set(attributes["devstation.worktree"], "_unassigned") where attributes["devstation.kind"] == "app" and attributes["devstation.worktree"] == nil
          - set(attributes["devstation.s3_prefix"], Concat(["agent", attributes["devstation.tool"], "logs"], "/")) where attributes["devstation.kind"] == "agent"
          - set(attributes["devstation.s3_prefix"], Concat(["app", attributes["devstation.worktree"], attributes["service.name"], "logs"], "/")) where attributes["devstation.kind"] == "app"
```

Operational notes:

- The daemon renders the collector config from `~/.devstation/config.json`. It emits `endpoint`, `s3_force_path_style` and `disable_ssl` only when an S3 endpoint is configured, so pointing at AWS S3 means removing one value.
- The 10 second batch window trades freshness for object count. An agent debugging an app sees a request in the store within about 10 seconds.
- The exporter’s sending queue is enabled with file-backed storage, so a store restart does not lose telemetry.
- Service names and worktree ids are lowercased and reduced to `[a-z0-9._-]` before they enter a key.
- The exporter is alpha stability. Pin the collector version, and let the acceptance tests assert the key layout.

## Object store and key layout

One bucket, three top-level prefixes, and one access rule: nothing touches the store except through plain S3 calls.

```text
devstation-telemetry/
  agent/<tool>/<signal>/<YYYY>/<MM>/<DD>/<HH>/<file>.json.gz
  app/<worktree>/<service>/<signal>/<YYYY>/<MM>/<DD>/<HH>/<file>.json.gz
  index/...
```

| Segment | Values | Notes |
| --- | --- | --- |
| `tool` | `claude-code`, `codex` | Normalized from `service.name` |
| `worktree` | Worktree id from the registry, or `_unassigned` | In production this segment is the environment name |
| `service` | The app’s `service.name` | For example `api`, `worker`, `agent` |
| `signal` | `logs`, `traces`, `metrics` |  |
| Time | UTC hour | The hour the collector wrote the batch, not the event time |

What the layout buys:

- Filtering agent sessions from app activity is a top-level prefix list.
- Deleting a worktree’s app telemetry is deleting one prefix.
- Agent telemetry sits under no worktree, so reaping a worktree never touches it. The worktree a session ran in is an attribute inside the record.
- Listing by time is a prefix walk.

### Store

RustFS runs as a single node with its data on `~/.devstation/data/rustfs`. It is the closest drop-in for S3 on one machine, is Apache licensed, and ships a web console. It reached a stable release only in September 2026. That risk is acceptable here: the data is replaceable and the design uses five API operations.

The portability rule is what makes the choice reversible:

- Client code takes endpoint, bucket, region and credentials from config. With no endpoint set, the AWS SDK’s default resolution applies.
- Operations used: put, get, list by prefix, delete, and bucket lifecycle configuration. Bucket creation and lifecycle rules also go through the S3 API.
- No RustFS admin API or CLI appears in application code. SeaweedFS or Garage can replace it with a config change.

### Derived index

Raw batches are not addressable by session, so the daemon maintains small derived objects under `index/` (default).

| Object | Key | Holds |
| --- | --- | --- |
| Session summary | `index/agent/<YYYY>/<MM>/<DD>/<tool>/<session_id>.json` | Tool, worktree, repo, start, last seen, prompt and tool-call counts, error count, token totals per model, cost, and the raw object keys that contain the session |
| Daily spend rollup | `index/spend/<YYYY>/<MM>/<DD>.json` | Normalized token rows grouped by tool, model, session and worktree |
| Checkpoint | `index/_checkpoint.json` | Last processed position per prefix |

- A session summary is keyed by the session’s start date and rewritten as the session grows.
- The indexer runs in the daemon every 30 seconds. It lists the current and previous hour under `agent/`, reads objects it has not seen, and updates summaries and the rollup.
- The index is disposable. `devstation index rebuild` recreates it from raw objects. A missing index means slower answers, never wrong ones.
- App telemetry needs no index. The canonical log line is the index: one wide record per request or job, carrying the trace id. Listing app activity scans canonical lines in a time window; fetching a trace scans the same hours for one trace id.
- Production holds only `app/`, so production exercises only the index-free path.

## Retention

Agent telemetry expires on a timer. App telemetry dies with its worktree, with a time cap as a backstop.

| Prefix | Rule | Mechanism |
| --- | --- | --- |
| `agent/` | Expire after 365 days (default) | Bucket lifecycle rule |
| `index/` | Expire after 365 days (default) | Bucket lifecycle rule |
| `app/<worktree>/` | Deleted when the worktree is reaped | Reaper deletes the prefix |
| `app/` | Expire after 14 days (default) | Bucket lifecycle rule, a backstop for long-lived worktrees such as the main checkout |

- Lifecycle rules are applied through the S3 lifecycle API at daemon startup. The same call configures a production bucket.
- RustFS documents expiration rules by prefix. A background scanner applies them, so deletion is not immediate ([RustFS lifecycle docs](https://docs.rustfs.com/administration/data/lifecycle-management)).
- Fallback: if the lifecycle acceptance check fails on RustFS, the daemon runs a daily sweeper that applies the same rule table. Keys are date-partitioned, so the sweeper deletes whole day prefixes past the cutoff.
- The daemon reports bucket size per top-level prefix in `devstation status` and warns above 20 GB (default).

Outside the bucket: worktree databases are dropped by the reaper, template databases are replaced on rebuild, registry tombstones are kept 30 days, and the reaper audit log is kept indefinitely.

## Worktree registry, ports and env file

The registry is one file, `~/.devstation/registry.json`. Ports, databases, log tags and cleanup all read from it.

```json
{
  "id": "acme-feat-billing-3f2a",
  "repo": "acme",
  "repo_root": "/Users/me/code/acme",
  "path": "/Users/me/code/acme-worktrees/feat-billing",
  "branch": "feat/billing",
  "is_primary": false,
  "port_base": 41020,
  "database": "wt_acme_feat_billing_3f2a",
  "created_at": "2026-12-17T19:30:00Z",
  "last_activity_at": "2026-12-17T21:02:11Z",
  "status": "active",
  "pr": { "number": 412, "state": "open" }
}
```

- `id` is `<repo>-<branch slug>-<4 hex of the path hash>`, lowercase, `[a-z0-9-]`, at most 48 characters. It is safe as an S3 key segment, as an OTel attribute value and, with hyphens turned to underscores, as a Postgres database name.
- `status` is `active`, `flagged`, `reaping` or `reaped`. A `reaping` entry also records which reap steps have completed.
- The daemon is the only writer. Writes are atomic: write a temp file, then rename.

| Command | What it does |
| --- | --- |
| `devstation repo add [path]` | Registers a repo from its manifest, registers its primary checkout, builds its template database |
| `devstation worktree create <branch>` | Runs `git worktree add`, allocates a port block, clones the database, writes the env file, registers the worktree, runs the repo’s `setup` command |
| `devstation worktree adopt [path]` | Registers an existing worktree and gives it ports, a database and an env file |
| `devstation worktree list` | Shows status, ports, database, last activity and flags |
| `devstation worktree rm <id>` | Runs the reap sequence by hand, with the same guardrails |

Agents and IDEs create worktrees on their own. Every 5 minutes the daemon runs `git worktree list --porcelain` for each registered repo, adopts worktrees it does not know, and marks missing ones.

### Ports

- Each worktree gets 10 consecutive ports. Block n owns 41000 + 10n through 41009 + 10n, which gives 100 blocks below 42000.
- The repo manifest names its services in order. For the scaffold: `api` at offset 0, `worker` at 1, `agent` at 2. Offsets 3 to 9 are free for later services, such as a front-end dev server.
- Before assigning a block, the daemon checks that all 10 ports are free. A busy block is skipped.
- The machine-level ports (4317, 4318, 4700, 5432, 9000) sit outside the range.

### Env file

`.env.devstation` sits at the worktree root, is gitignored, and is rewritten by the daemon whenever the registry entry changes.

```bash
DEVSTATION_WORKTREE=acme-feat-billing-3f2a
DEVSTATION_REPO=acme
PORT_API=41020
PORT_WORKER=41021
PORT_AGENT=41022
DATABASE_URL=postgres://devstation:devstation@localhost:5432/wt_acme_feat_billing_3f2a
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_RESOURCE_ATTRIBUTES=devstation.worktree=acme-feat-billing-3f2a,devstation.repo=acme
```

- Port variables are `PORT_<SERVICE>`, from the manifest’s service names.
- Each process sets its own `OTEL_SERVICE_NAME`.
- The file is the only channel. Apps learn ports and databases no other way, which is what lets an agent start a service correctly with no extra context.

## Database per worktree

One Postgres server holds one template database per repo and one database per worktree, cloned from the template.

1. Build. `devstation repo add` creates `tpl_<repo>_build`, runs the repo’s `migrate` then `seed` commands against it from the primary checkout, renames it to `tpl_<repo>`, and marks it as a template that accepts no connections.
2. Clone. Creating a worktree runs `CREATE DATABASE wt_<id> TEMPLATE tpl_<repo>`. This is a file-level copy that takes seconds, not a full migrate and seed.
3. Diverge. Each branch runs its own migrations against its own database. No other worktree sees them.
4. Drop. The reaper runs `DROP DATABASE wt_<id> WITH (FORCE)`.

Rules:

- Nothing may hold a connection to the template, because Postgres will not clone a database that has sessions. Building under a temporary name and refusing connections on the finished template guarantees it.
- Rebuild trigger: the daemon hashes the migration and seed paths named in the manifest, as they stand on the default branch. When the hash changes it rebuilds the template. Existing worktree databases are left alone and move forward with their own `migrate`.
- The primary checkout gets its own database like any worktree. It never uses the template directly.
- `devstation db reset <id>` drops and re-clones one worktree’s database. `--from-scratch` runs `migrate` and `seed` on an empty database instead, for a branch older than the template.
- One local role, `devstation`, owns every database.
- Every clone is accounted for. The reaper drops a worktree’s database with the worktree, and the hourly orphan sweep removes any `wt_` database the registry does not know.

### Queue isolation

The requirement does not depend on the queue backend: a job enqueued in one worktree is never run by a worker in another, and reaping a worktree removes its queue state.

- How the scaffold implements its queue is not yet known. The first task of the Worktrees track is to read the scaffold and choose the isolation method that fits.
- A queue stored in Postgres is isolated by the per-worktree database and dropped with it.
- A queue in Redis or another broker needs a per-worktree namespace: allocated by the registry, written to the env file, and deleted by the reaper.

## Reaper

One routine removes a stale worktree and everything that hangs off it. It runs hourly in the daemon and by hand as `devstation reap`.

### Facts gathered per worktree

| Fact | How it is determined |
| --- | --- |
| Merged | The branch’s pull request is merged, from `gh pr view <branch> --json state,mergedAt,headRefOid` |
| Clean | `git status --porcelain` is empty. Untracked files count as dirty |
| Pushed | Every local commit exists on the remote. After a merge, the local head must equal or precede the merged PR head |
| Idle | No change to non-ignored files, and no telemetry tagged with the worktree from apps or agents, for 48 hours |
| Quiet | Nothing listens on the worktree’s ports and no agent telemetry arrived in the last 15 minutes (default) |

### Decision

| Worktree state | Clean and pushed | Dirty or unpushed |
| --- | --- | --- |
| PR merged | Reap once quiet | Flag |
| No merged PR, idle 48 hours or more | Reap | Flag |
| No merged PR, active within 48 hours | Keep | Keep |
| Primary checkout | Never reaped | Never reaped |

### Reap sequence

1. Re-check every fact. On any change, stop and flag.
2. Mark the registry entry `reaping` and record each completed step on it. An interrupted reap resumes from the last recorded step on the next run.
3. Run `git worktree remove <path>` without `--force`. A failure sets the entry back to `flagged` and stops the sequence, so nothing else is deleted.
4. Delete the local branch if the PR merged. Keep it after an idle reap.
5. Drop the worktree’s database, then confirm it is absent from `pg_database`. If the queue lives outside Postgres, delete the worktree’s queue namespace too.
6. Delete the `app/<worktree>/` prefix.
7. Free the port block and mark the registry entry `reaped`.
8. Append to `~/.devstation/reaper.log`: worktree, branch, head SHA, reason, and what was deleted.

### Orphan sweep

The registry is the source of truth, and anything it does not account for is a leak. After each reaper run, a sweep compares the registry with what exists:

- Databases named `wt_*` with no active registry entry. These are template clones left behind, for example by a crash halfway through a reap.
- Leftover `tpl_<repo>_build` databases from an interrupted template build.
- Port blocks still assigned to entries marked `reaped`.
- `app/<worktree>/` prefixes whose worktree is not registered.

Orphaned databases and port blocks are reported at once and removed after an hour (default). The grace period keeps the sweep from racing a worktree that is still being created. Unregistered prefixes are only reported; the 14-day cap removes them. In report-only mode the sweep removes nothing.

### Guardrails

- A worktree with uncommitted, untracked or unpushed work is never reaped. It is flagged, and flagged worktrees appear in the CLI, the UI and a notification.
- `agent/` is never touched. Sessions that ran in a reaped worktree remain, still tagged with its id.
- A reaped worktree comes back with `devstation worktree create <branch>`, from the remote branch and the template.
- Gitignored files are deleted with the worktree. Anything worth keeping must not live only in a worktree’s ignored files.
- `devstation reap --dry-run` prints the decision for every worktree and deletes nothing.
- The reaper ships in report-only mode (default). It logs and notifies what it would reap. Turn on `reaper.enabled` after a few days of reports look right.
- Merged detection needs an authenticated `gh`. Without it, only the idle rule applies.
- A clean, pushed worktree left on Friday evening is gone by Monday morning. Nothing is lost, and restoring it is one command.

## MCP server

Four read-only tools over the bucket. The same package serves local and production; only the store config differs.

| Tool | Purpose | Key parameters |
| --- | --- | --- |
| `telemetry_list` | List agent sessions or app requests | `kind`, `worktree`, `service` or `tool`, `from`, `to`, `status`, `limit`, `cursor` |
| `telemetry_get` | Return one session or one trace | `kind`, `id`, `view` (`summary`, `timeline`, `raw`), `cursor` |
| `telemetry_search` | Find records by text or attribute | `kind`, `query`, `attributes`, `worktree`, `service`, `from`, `to`, `limit` |
| `token_spend` | Summarize agent token use | `group_by` (`session`, `tool`, `model`, `worktree`, `day`), `from`, `to` |

Behaviour:

- `kind` is `agent` or `app`, and filters stack: agent sessions, in this worktree, over the last two days.
- The unit depends on kind. For `agent` it is a session: `session.id` in Claude Code, `conversation.id` in Codex. For `app` it is a request or job, identified by trace id and represented by its canonical log line.
- Time defaults to the last 24 hours. `telemetry_search` accepts a window of at most 7 days per call, because it is a scan.
- Responses are bounded to protect the caller’s context. `telemetry_get` defaults to `summary`. `timeline` returns ordered turns, tool calls, durations and tokens. `raw` pages through original records. No call returns more than about 50 KB (default) without a cursor.
- Every result carries the object keys it came from.
- The server has no write or delete tool.

How each tool reads the store:

- `telemetry_list`, agent: lists session summaries under `index/agent/` for the date range. App: scans canonical log lines under `app/<worktree>/<service>/logs/` for the window.
- `telemetry_get`, agent: reads the summary, then the raw objects it points to. App: scans the trace’s hour and its neighbours for the trace id, across logs and traces.
- `telemetry_search`: a bounded scan of raw objects in scope.
- `token_spend`: reads the daily rollups.

### Token normalization

This is the only place tool-specific field names are handled.

| Normalized field | Claude Code, `claude_code.api_request` | Codex, `codex.sse_event` of kind `response.completed` |
| --- | --- | --- |
| `session_id` | `session.id` | `conversation.id` |
| `input_tokens` | `input_tokens` | `input_token_count` |
| `output_tokens` | `output_tokens` | `output_token_count` |
| `cache_read_tokens` | `cache_read_tokens` | `cached_token_count` |
| `cache_write_tokens` | `cache_creation_tokens` | Not reported |
| `reasoning_tokens` | Not reported | `reasoning_token_count` |
| `tool_tokens` | Not reported | `tool_token_count` |
| `cost_usd` | `cost_usd` | Computed from a price table |

- Claude Code’s `input_tokens` excludes cache reads and writes. Check whether Codex’s `input_token_count` includes cached tokens before comparing or summing the two.
- The mapping lives in one module with fixture tests built from captured records of each tool. A field rename then fails a test instead of skewing totals.

### Transport and deployment

- Locally, the daemon serves MCP over streamable HTTP at `http://localhost:4700/mcp`. `devstation agents setup` registers it with Claude Code and Codex at user level.
- The package also has a stdio entry point.
- Configuration is endpoint (optional), bucket, region and credentials. With the endpoint unset it talks to AWS S3.

## Daemon, CLI and desktop app

One daemon exposes one HTTP API on `127.0.0.1:4700`. The CLI, the web UI, the desktop app and the MCP endpoint are all clients of it.

### Daemon

- `devstationd` is TypeScript on Node. It starts at login and restarts on crash, through a launchd LaunchAgent. macOS is the assumed platform.
- On start it brings up the Compose stack, waits for health, ensures the bucket and lifecycle rules exist, renders the collector config, and loads the registry.
- Background jobs: indexer and health checks every 30 seconds; storage accounting, worktree reconciliation and template hash check every 5 minutes; reaper and orphan sweep hourly.
- It serves the REST API under `/api`, the web UI at `/`, MCP at `/mcp`, and a server-sent event stream at `/api/events`.
- If the collector or the store is down, it raises a notification. Telemetry sent during an outage is lost once the agents’ own retry buffers fill.

### CLI

`devstation` is a thin client with these commands: `up`, `down`, `status`, `doctor`, `agents setup`, `shell-init`, `repo add`, `worktree create`, `worktree adopt`, `worktree list`, `worktree rm`, `reap`, `db reset`, `index rebuild`, `open`.

- `doctor` checks that Docker is running, each service is healthy, a test OTLP record lands in the bucket within 20 seconds, the Claude Code and Codex settings are present, the shell hook is installed, and `gh` is authenticated.
- Every read command takes `--json`, so agents can use the CLI as well as MCP.

### Web UI

| Screen | Shows |
| --- | --- |
| Overview | The home screen: storage by segment, the worktree stack, and pipeline health. Detailed below |
| Worktree | One worktree in depth: services, ports, database, recent requests and errors, the agent sessions that ran in it, and keep and reap actions |
| Sessions | Agent sessions with tool, worktree, duration, tokens and cost. The detail view is the timeline |
| App logs | Requests and jobs by worktree and service. The detail view is the trace with its log lines |
| Spend | Tokens and cost by day, tool, model and worktree |
| System | Config, pinned versions, reaper log and audit trail |

A seventh navigation slot, Review, is reserved for the eval station. Every item has a stable URL, such as `/sessions/<id>` or `/worktrees/<id>`, so an agent can hand over a link.

### Overview screen

The overview is the home screen and answers one question: is anything going wrong? Its three panels are served by `GET /api/overview`, and `devstation status` prints the same data.

Storage panel:

- Total size of the telemetry bucket, split into agent logs, app logs from local builds, and the index.
- Agent logs break down by tool. App logs break down by worktree, largest first, with `_unassigned` as its own row.
- A 30-day trend line per segment.
- Each worktree’s database size sits beside its log size.
- A storage accounting job produces the numbers. Every 5 minutes it lists the hour partitions that can still change. Once a day it does a full listing to account for deletions. Daily snapshots are kept under `index/storage/`, so the trend survives restarts.

Worktree stack panel, one row per worktree, flagged first, then most recently active:

| Column | Source |
| --- | --- |
| Worktree, branch, PR state | Registry and `gh` |
| Status | Active, idle, flagged or reaping, with the time left before an idle worktree is reaped |
| Services | One indicator per service: whether its port is listening, checked every 30 seconds |
| Last log | Time of the newest app record from the worktree |
| Requests and errors, last hour | Canonical log lines |
| Agent | Whether an agent session is active in the worktree, and which tool |
| Storage | App log size and database size |

A row raises a warning when:

- A service is listening but has sent no telemetry for 5 minutes. The app is up and its OpenTelemetry wiring is not.
- Errors appeared in the last hour.
- A port in its block is held by a process outside the worktree.
- Its env file is missing or differs from the registry.
- Its database is missing.

Pipeline health panel:

| Signal | Source | Warns when |
| --- | --- | --- |
| Collector, store, Postgres | Health checks every 30 seconds | A check fails |
| Last record received | Newest object per source: Claude Code, Codex, each app | Never. It is shown as an age, since idle is normal |
| Export failures and queue depth | The collector’s own metrics | An export fails or the queue grows |
| Unassigned telemetry | Size of `app/_unassigned/` | It grows, which means an app is running without a worktree tag |
| Indexer lag | Age of the checkpoint | Over 5 minutes |
| Reaper | Last run time and result | The last run failed or is over 2 hours old |
| Orphans | Databases, prefixes or port blocks with no registry entry | Any exist |
| Disk | Free space on the data volume | Under 10 GB (default) |

A warning on any panel also raises a desktop notification that links to the row.

### Desktop app

- An Electron shell of about a hundred lines: one window that loads `http://localhost:4700`, a dock icon, native notifications fed by the event stream, and a `devstation://` link handler that opens the matching URL.
- It holds no logic and no state. Closing the window does not stop collection.
- It is built locally and unsigned, for one user on one machine.

## Repo contract

A repo plugs into the workstation by meeting six requirements. The workstation asks nothing else of it.

1. Manifest. A `devstation.json` at the repo root names the repo, its services in port order, its commands, and the paths that feed the template hash. Command values below are placeholders for the scaffold’s real ones.

   ```json
   {
     "name": "acme",
     "default_branch": "main",
     "services": ["api", "worker", "agent"],
     "commands": {
       "setup": "<install dependencies>",
       "migrate": "<apply migrations>",
       "seed": "<load seed data>"
     },
     "template_inputs": ["<migrations dir>", "<seed files>"]
   }
   ```
2. Env file. Every service reads its port, `DATABASE_URL` and OTLP settings from `.env.devstation`, loaded by the service’s own config code. No port or database name is hardcoded, and the file is in `.gitignore`.
3. Telemetry. Every service exports OTLP logs and traces to `OTEL_EXPORTER_OTLP_ENDPOINT`, sets its own `service.name`, and passes the resource attributes from the env file through unchanged.
4. Canonical log line. Every request and every job emits exactly one wide log record when it finishes.
5. Commands. `migrate` and `seed` take the database from `DATABASE_URL`, are idempotent, and need no running service.
6. Binding. Services listen on `127.0.0.1` at their assigned port.

In production the deploy platform sets the same variable names. The production collector fills the `<worktree>` key segment from `deployment.environment.name` instead of `devstation.worktree`, which is a one-line difference in its routing rule.

## Scaffold workstream

The TypeScript scaffold repo gets four changes, and every app built from it inherits them.

### Config and env contract

- A config module loads `.env.devstation` when present, then the process environment. In local mode it fails fast, with a clear message, when a required `PORT_*` or `DATABASE_URL` is missing.
- Add `devstation.json` and the `.gitignore` entry.
- The dev command starts the API, the workers and the agent service on their assigned ports.

### OpenTelemetry wiring

- One shared telemetry module initializes the Node SDK with OTLP/HTTP exporters for traces and logs. Each entry point imports it first.
- Auto-instrumentation covers inbound HTTP, outbound HTTP and the Postgres driver.
- Trace context crosses the queue: the API injects it into each job payload, and the worker continues the same trace.
- The agent service records each model call as a span with OpenTelemetry GenAI attributes, including `gen_ai.request.model`, `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`. App-side model spend is then queryable like agent spend.
- Scripts and the test runner read `TRACEPARENT` from the environment and parent their root span under it. A test run started by Claude Code then appears inside that agent turn’s trace.
- Every process flushes telemetry on shutdown, so short-lived commands keep their last batch.

### Canonical log line

One log record per request or job, emitted on completion, on every path including errors and timeouts.

| Field | Meaning |
| --- | --- |
| `event.name` | Always `canonical` |
| Trace and span id | Set by the SDK from the active span |
| `service.name`, `devstation.worktree`, `devstation.repo` | From the resource |
| `unit.kind` | `http`, `job` or `agent_run` |
| `unit.name` | Route template or job name |
| HTTP method and status | For HTTP units, under current OpenTelemetry semantic convention names |
| `outcome` | `ok` or `error` |
| `duration_ms` | Wall time of the unit |
| `error.type`, `error.message` | Present when the outcome is `error` |
| `db.query_count`, `db.duration_ms` | Totals for the unit |
| `llm.calls`, `llm.input_tokens`, `llm.output_tokens` | For units that call a model |
| `user.id`, `tenant.id` | When known |
| `git.sha` | Build identity |

- A per-request context object collects fields as the request runs. Middleware emits the record once, in a finally block.
- Other logs remain free-form. The canonical line is what `telemetry_list` reads, so its field names are a contract.

### Database hooks

`migrate` and `seed` scripts that meet rule 5 of the contract.

### Tests

- Unit: the canonical line is emitted exactly once on success, on a handled error and on a thrown error.
- Integration: two worktrees run at once with no port or database collision, and each worktree’s requests appear under its own prefix.

## Development plan

Contracts are frozen first by one agent. Five tracks then build in parallel without depending on each other’s code, and one end-to-end script decides when the station is done.

```mermaid
flowchart TB
    p0["Phase 0: contracts, one agent<br/>key layout, env file format, registry schema,<br/>API and MCP schemas, recorded fixtures, daemon skeleton"]
    g1{{"Gate: contracts frozen,<br/>fixtures checked in"}}
    subgraph p1["Phase 1: five agents in parallel"]
        direction LR
        t1["Ingest<br/>collector, store, agent telemetry setup"]
        t2["Worktrees<br/>registry, ports, databases, reaper"]
        t3["Read path<br/>indexer, MCP server, storage accounting"]
        t4["UI<br/>web UI and Electron shell, on mock data"]
        t5["Scaffold<br/>OTel wiring, canonical line, other repo"]
    end
    g2{{"Gate: track checks pass"}}
    p2["Phase 2: integration, one agent<br/>wires modules, swaps mocks for live data,<br/>runs the e2e script"]
    g3{{"Gate: e2e script passes"}}
    p3["Phase 3: soak<br/>a few days of real use,<br/>reaper in report mode"]

    p0 --> g1 --> p1 --> g2 --> p2 --> g3 --> p3
```

Hexagons are gates: nothing after one starts until its condition holds.

### Phase 0: contracts and fixtures

One agent, working alone. Its outputs are what let the tracks run without talking to each other.

- A contracts package: key layout, env file format, manifest schema, registry schema, daemon HTTP API, MCP tool schemas, index object schemas and canonical log line fields. Each is a machine-checkable schema with examples.
- Fixtures: real OTLP recorded from one Claude Code session, one Codex session and one app request, captured with a throwaway collector that writes to files.
- A fixture app: a minimal service that meets the repo contract.
- A daemon skeleton: process, config loading, job scheduler and one stubbed interface per module.
- A repo layout with one directory per track.

### Phase 1: five parallel tracks

| Track | Builds | Tests against | Done when |
| --- | --- | --- | --- |
| Ingest | Compose stack, collector routing, bucket and lifecycle setup, `agents setup`, shell hook | Its own stack, synthetic OTLP and replayed fixtures | M1 and M3 pass |
| Worktrees | Registry, port allocator, env file writer, template and clone, reaper, orphan sweep | Postgres, git and the fixture app, with a stub for store deletes | M2 and M5 pass |
| Read path | Indexer, token normalization, MCP server, storage accounting | Fixtures loaded into a bucket | M4 passes |
| UI | Web UI and Electron shell | The API contract, served from mock data built from fixtures | M6 passes on mock data |
| Scaffold | Env contract, OpenTelemetry wiring, canonical log line, database hooks | Any OTLP sink, plus the contract schemas | The first two M7 checks pass |

Rules that keep the tracks independent:

- One agent per track, each in its own git worktree and branch. A track owns one directory and edits nothing outside it.
- The contracts package is read-only after Phase 0. A track that needs a contract change stops and raises it, and one lead applies it for everyone.
- Tracks meet only through contracts and fixtures. No track waits for another track’s code.
- Every track ships its checks as automated tests that run on their own.

### Phase 2: integration

One agent wires the modules into the daemon, swaps mock data for the live pipeline, and runs the end-to-end script until it passes. The remaining M7 checks run here.

### Phase 3: soak

A few days of real use with the reaper in report-only mode. Turn the reaper on once its reports match what you would have done by hand.

### End-to-end script

`devstation e2e` is the single test that says the station works. It runs these steps and asserts each result:

1. Create two worktrees of the fixture app. Each gets its own port block and database.
2. Start both apps and call one endpoint on each.
3. Run one short headless session of Claude Code and one of Codex inside the first worktree. With `--replay` the script replays fixtures instead, for runs that should spend no tokens.
4. Ask the MCP server. Each request is listed under its own worktree only. Both agent sessions are listed with tool, worktree tag and token totals.
5. Read the overview. Storage shows non-zero agent and app sizes, and both worktrees show listening ports and a recent log time.
6. Reap the second worktree with `devstation worktree rm`. Its ports are free, its database is absent from Postgres, its `app/` prefix is empty, and its registry entry is `reaped`.
7. Confirm the first worktree is untouched and every agent record is still present.

### Database isolation tests

- Conflicting migrations. Two worktrees alter the same table: one renames a column, the other drops it. Both migrations succeed, each app sees only its own schema, and the template is unchanged.
- Template rebuild. A new migration lands on the default branch. The template rebuilds, a fresh worktree gets the new schema, and the two existing worktrees carry on unchanged.
- Clone cleanup. After a reap, no database exists for that worktree.
- Interrupted reap. Kill the daemon between worktree removal and database drop. The next run finishes the job from the recorded step.
- Orphan sweep. A `wt_` database created by hand, with no registry entry, is reported at once and dropped after the grace period.
- Stale build. A leftover `tpl_<repo>_build` database from a crashed template build is removed.

### Failure tests

- Stop the store during a send. No records are lost after it restarts.
- Stop the collector. The overview shows it within 60 seconds and a notification fires.
- Restart the daemon during indexing. The indexer resumes from its checkpoint, and token totals show no double counting.

## Acceptance checks by milestone

Each milestone is the done criterion for part of the development plan: M0 for Phase 0, M1 to M6 for the workstation tracks, and M7 for the scaffold track and integration. Checks run as automated tests wherever they can.

### M0. Contract and skeleton

The workstation repo starts with the manifest schema, the env file format and the key layout as written files, plus a small fixture app that meets the contract.

- [ ] The schema validates the example manifest
- [ ] The fixture app boots from a hand-written env file

### M1. Store and collector

- [ ] `devstation up` followed by `devstation doctor` passes
- [ ] A test log with `service.name=api` and `devstation.worktree=wt1` lands under `app/wt1/api/logs/<hour>/` within 20 seconds
- [ ] A test record with `service.name=claude-code` lands under `agent/claude-code/logs/`
- [ ] A record with no worktree attribute lands under `app/_unassigned/`
- [ ] Lifecycle rules read back through the S3 API, and a 1-day rule on a test prefix removes an aged object. If not, the sweeper fallback is on
- [ ] Restarting the store during a send loses no records

### M2. Daemon, registry, ports, databases

- [ ] `devstation repo add` on the fixture app builds its template database
- [ ] Two `worktree create` calls yield two port blocks and two databases, and both fixture apps run at once
- [ ] A migration applied in one worktree is absent from the other
- [ ] Two worktrees apply conflicting migrations to the same table, one renaming a column and one dropping it. Both succeed and the template is unchanged
- [ ] A worktree made with plain `git worktree add` is adopted within 5 minutes
- [ ] Changing a migration on the default branch rebuilds the template. A new worktree gets the new schema and existing ones are untouched
- [ ] The daemon is running after a logout and login

### M3. Agent telemetry

- [ ] After `devstation agents setup`, one Claude Code prompt produces `claude_code.user_prompt` and `claude_code.api_request` records and at least one span in the bucket
- [ ] One Codex prompt produces `codex.*` log records, including a `codex.sse_event` with token counts
- [ ] A session started inside a registered worktree carries `devstation.worktree`
- [ ] Captured records from both tools are saved as test fixtures

### M4. Index and MCP server

- [ ] `telemetry_list` with kind `agent` returns the M3 sessions with token totals
- [ ] `telemetry_list` with kind `app` and a worktree returns only that worktree’s requests
- [ ] `telemetry_get` returns a session timeline in order, under the size cap, with a cursor for the rest
- [ ] `telemetry_search` finds a known error string from the last hour
- [ ] `token_spend` grouped by tool matches a manual count over the fixtures
- [ ] `devstation index rebuild` reproduces the same index objects
- [ ] The MCP server runs against a real S3 bucket with only the endpoint setting changed

### M5. Reaper

- [ ] A dry run gives the right decision for each case: merged and clean, merged and dirty, idle and pushed, idle and unpushed, active, primary
- [ ] A merged, clean worktree is removed with its database, ports and `app/` prefix, and its agent sessions remain
- [ ] After a reap, the worktree’s database is absent from Postgres and no queue state for it remains
- [ ] A reap killed after worktree removal is finished by the next run
- [ ] A `wt_` database with no registry entry is reported, then dropped after the grace period
- [ ] A dirty worktree is flagged and untouched
- [ ] Every reap writes an audit entry

### M6. UI and desktop shell

- [ ] Each of the six screens loads from live data
- [ ] The overview’s agent and app storage figures match a direct sum of object sizes under each prefix
- [ ] The worktree stack lists every registered worktree with its listening ports and last log time
- [ ] Stopping the collector shows on the overview within 60 seconds
- [ ] A flagged worktree raises a desktop notification that opens the worktree’s page
- [ ] Closing the desktop app does not interrupt collection

### M7. Scaffold wiring

- [ ] A new app from the scaffold meets the contract without edits
- [ ] One API request that enqueues a job yields one trace across API and worker, and two canonical lines
- [ ] An agent finds a failing request with `telemetry_search` and fetches its trace with `telemetry_get`
- [ ] A test run started from Claude Code appears under that turn’s trace
- [ ] With two worktrees running, a job enqueued in one is never run by a worker in the other

## Open questions

### For the owner to decide

1. Queue backend. How the scaffold implements its queue is not yet known. The isolation requirement is fixed either way; the method is chosen after reading the scaffold.
2. Platform. macOS is assumed, for launchd and the dock icon. Linux would use a systemd user unit.
3. Raw API bodies. `OTEL_LOG_RAW_API_BODIES` is off here. Turning it on stores the full conversation with every request and multiplies storage.
4. Postgres version. Which major version to pin, to match production?
5. Front end. Does the scaffold run a front-end dev server that needs a port slot?

### Defaults to confirm

| Setting | Default |
| --- | --- |
| Agent and index retention | 365 days |
| App telemetry time cap | 14 days |
| Quiet window before a merged worktree is reaped | 15 minutes |
| Reaper mode at first install | Report only |
| Orphan grace period | 1 hour |
| Collector batch window | 10 seconds |
| Indexer interval | 30 seconds |
| Bucket size warning | 20 GB |
| Free disk warning | 10 GB |
| Worktree port range | 41000 to 41999, in blocks of 10 |
| Daemon port | 4700 |
| MCP response cap | 50 KB |
| Index storage | Derived objects under `index/` in the same bucket |
| Name | Devstation |

### To verify during the build

- Codex honors `OTEL_RESOURCE_ATTRIBUTES`, so the worktree tag reaches its records.
- Whether Codex’s `input_token_count` includes cached tokens.
- Whether the Codex IDE extension and desktop app export with user-level config.
- RustFS applies expiration rules set through the S3 lifecycle API.
- The OTTL routing statements run on the pinned collector version.
- The current MCP transport and the registration steps for Claude Code and Codex.

## Notes for the implementing agent

- Read the live docs before writing any telemetry config. Claude Code and Codex change flags, event names and attribute names between releases. Treat every flag and field name here as a starting point dated 17 December 2026.
- Capture before you map. Save real records from each tool as fixtures, then write the token normalization module against them.
- Pin the collector, RustFS and Postgres image versions, and record them in the repo.
- Never reach the store except through the S3 API. If a task seems to need a RustFS-specific call, stop and raise it.
- The reaper deletes things. Build `--dry-run` and the audit log before the delete path, and ship report-only as the default.
- Do not write telemetry settings into a repository’s `.claude/` or `.codex/` config. Both tools ignore them there.
- Work inside your track and treat the contracts package as read-only. A milestone’s checks are its definition of done.
- For anything under “For the owner to decide” that blocks progress, stop and ask. Otherwise use the listed default and note it.

One coverage gap: the Codex `otel` keys and event fields here come from current integration guides that agree with each other. The official Codex config reference was read only in part, so check Codex’s Advanced Config page before finalizing.

### Sources

Read directly:

- [Claude Code monitoring docs](https://code.claude.com/docs/en/monitoring-usage)
- [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference), first part only
- [OpenTelemetry Collector awss3 exporter, v0.167.0](https://pkg.go.dev/github.com/open-telemetry/opentelemetry-collector-contrib/exporter/awss3exporter)
- [RustFS lifecycle management](https://docs.rustfs.com/administration/data/lifecycle-management)

Consulted through search excerpts:

- [Coralogix Codex CLI integration](https://coralogix.com/docs/integrations/ai-observability/codex-cli/index.md)
- [Opik Codex integration](https://www.comet.com/docs/opik/integrations/openai-codex.md)
- [Logfire Codex integration](https://pydantic.dev/docs/logfire/integrations/codex/)
- [Grafana Cloud Codex integration](https://grafana.com/docs/grafana-cloud/observe-and-act/monitor-infrastructure/integrations/integration-reference/integration-openai-codex/)
- [Last9 Codex integration](https://last9.io/docs/integrations/codex/)
- [Amazon CloudWatch: OpenTelemetry for Codex](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-codex.html)
- [Codex discussion 17687, gRPC export](https://github.com/openai/codex/discussions/17687)
- [Codex issue 21382, IDE extension and app export](https://github.com/openai/codex/issues/21382)
