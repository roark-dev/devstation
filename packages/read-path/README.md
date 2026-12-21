# Track: Read path

Indexer, token normalization, MCP server, storage accounting, worktree activity. Done when **M4** passes as automated tests.

**You own:** `packages/read-path/` only. Contracts, store, fixtures and `DESIGN.md` are read-only. A needed contract
change means stop and report to the lead.

**DESIGN.md sections:** Object store and key layout (incl. Derived index) · MCP server (incl. Token normalization,
Transport) · Daemon, CLI and desktop app → Overview screen (storage panel, worktree activity) · Failure tests
(indexer restart, no double counting) · Acceptance checks M4.

**Build:** `createReadPathModule(deps: ModuleDeps): ReadPathModule` (contract `modules.ts`) and a stdio MCP entry point.
- Normalization: one module, the only place tool field names appear; tests against the recorded fixtures.
  Verified semantics are in `packages/contracts/fixtures/README.md` and the `NormalizedTokenRowSchema` doc comment
  (Codex input includes cached tokens; `tool_token_count` is a total, never summed; Codex has `cache_write_token_count`;
  Claude's `event.name` has no prefix, Codex's does). Codex cost: a price table; unknown model → `cost_source: "unknown"`.
- Indexer: lists current and previous hour under `agent/`, idempotent per raw key (the entries of the session detail
  `index/session/<tool>/<id>.json`; index format 2, see STATUS.md "MCP fixes and insights"), checkpoint
  per `CheckpointSchema`. List from the checkpoint's hour to now, not just the last two hours (DESIGN gap: a daemon down for more than an hour would otherwise miss data). `rebuildIndex()` reproduces the same objects. Raw objects are gzipped OTLP JSON.
- MCP: the tools of `MCP_TOOLS` (four from DESIGN plus `agent_insights`) (input and output schemas are the contract), streamable HTTP at `/mcp` through
  `mcpHandler()`, plus stdio. Use the official MCP TypeScript SDK; read its current docs first. Responses ≤ `mcp.response_cap_bytes`.
- Storage accounting: `StorageSnapshotSchema` under `index/storage/`, panel per `StoragePanelSchema`.
- All store access through `StoreClient`. Load fixtures with `fixtureObjects()` from `@devstation/contracts/fixtures`
  into a `MemoryStore`; `expectedCounts()` gives the manual counts for the `token_spend` check.

**Real bucket check (M4 last item):** run RustFS (`IMAGES.rustfs`) in a throwaway container on a free port with a unique
name, a named volume, and remove it after. Never stop containers you did not start.

**Tests:** `test/*.test.ts` unit (MemoryStore); `test/*.int.test.ts` for the real-bucket check
(`pnpm test:int packages/read-path`). Gates: `pnpm lint`, `pnpm typecheck`.
