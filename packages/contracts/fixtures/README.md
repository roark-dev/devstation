# Recorded fixtures

Real OTLP captured on 2026-12-17 with a throwaway collector
(`otel/opentelemetry-collector-contrib:0.167.0`, `file` exporter, OTLP/HTTP receiver on a
temporary port). Each `.jsonl` line is one export request exactly as the collector received it,
in OTLP/JSON. `scripts/build-fixtures.ts` rewrote identifying values only (email, account and
org ids, `user.id`, host name, local paths, two private MCP server names). Structure, event
names, attribute keys, ids, timestamps and token counts are untouched.

All three sources carry `OTEL_RESOURCE_ATTRIBUTES=devstation.worktree=fixture-main-e205,devstation.repo=fixture`,
as the shell hook would set it.

| Source | How it was produced | Contents |
| --- | --- | --- |
| `otlp/claude-code/` | Claude Code 2.1.352, `claude -p` with `--settings '{"env":{...}}'` (telemetry, beta traces, prompt/tool logging on), `--setting-sources project`, `--model claude-haiku-5-5`, one Bash tool call | 1 session: `user_prompt`, 2 × `api_request`, `tool_decision`, `tool_result`, `assistant_response`, startup events; spans `claude_code.interaction`, `llm_request` ×2, `tool`, `tool.blocked_on_user`, `tool.execution`; metrics |
| `otlp/codex/` | Codex CLI 0.178.0, `codex exec --ephemeral -s read-only` with `-c otel.*` overrides (otlp-http, binary, all three signals) | 1 conversation: `codex.conversation_starts`, `codex.user_prompt`, 2 × `codex.sse_event` kind `response.completed` with token counts, tool events, many internal spans; metrics |
| `otlp/app/` | The fixture app's `api` service (`packages/fixture-app`), OTLP/HTTP JSON | `GET /hello` (ok) and `GET /fail` (500): one server span and one canonical log line each |

`expected.json` holds manual counts (jq over the raw files, raw field names) for tests such as
M4 "token_spend grouped by tool matches a manual count over the fixtures".

## Observations from the capture (verified, 2026-12-17)

Claude Code:
- `service.name` = `claude-code`. The `OTEL_RESOURCE_ATTRIBUTES` keys appear on the resource
  and on every event's attributes.
- The event name is the attribute `event.name` **without** prefix (`api_request`), while the log
  body holds the prefixed name (`claude_code.api_request`). The OTLP `eventName` field is unset.
- `api_request` attributes: `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`,
  `cache_creation_tokens` (+ `_5m` / `_1h` split), `cost_usd`, `cost_usd_micros`, `session.id`,
  `prompt.id`. Integers arrive as `intValue` strings.
- `claude -p` honors an inherited `TRACEPARENT`: the captured spans are children of the
  capturing session's trace, so the root `claude_code.interaction` has a parent span id that is
  not in the fixture. Readers must tolerate missing parents.

Codex:
- `service.name` = `codex_exec` for `codex exec`. `OTEL_RESOURCE_ATTRIBUTES` **is honored**:
  `devstation.worktree` and `devstation.repo` are on the resource (DESIGN.md "To verify" item 1).
- The event name is the attribute `event.name` **with** prefix (`codex.sse_event`); the kind is
  `event.kind` (`response.completed`).
- Token attributes on `response.completed`: `input_token_count`, `output_token_count`,
  `cached_token_count`, `cache_write_token_count` (new: DESIGN.md says not reported),
  `reasoning_token_count`, `tool_token_count`.
- `input_token_count` **includes** cached tokens (second call: input 15444, cached 15340), unlike
  Claude Code's `input_tokens` (DESIGN.md "To verify" item 2).
- `tool_token_count` equals input + output in both calls (15343+39=15382, 15444+5=15449): it is a
  total, not tool-definition tokens. Do not add it to totals.
- No cost attribute. The session key is `conversation.id`.
- Codex also continued the inherited `TRACEPARENT` (log line "TRACEPARENT detected; continuing trace").
