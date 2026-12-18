# Devstation

A local dev workstation for running many git worktrees of the same app side by side, with AI coding agents
(Claude Code, Codex) working in them. Devstation gives each worktree its own port block, database and queue
namespace, collects OpenTelemetry from the apps and the agents into one local store, and shows it all in a web
UI, a desktop app and an MCP server the agents can query.

- **Design:** [DESIGN.md](DESIGN.md), the spec this was built from.
- **Status:** [STATUS.md](STATUS.md), what is done and verified, defaults, deviations and open items.

## Requirements

macOS, Node 24+, pnpm 12, Docker (tested with colima), `gh` authenticated.

## Quick start

```sh
pnpm install
pnpm --filter @devstation/ui build
pnpm check                                  # lint, typecheck, unit tests
packages/daemon/bin/devstation e2e --replay # end-to-end in an isolated station, no tokens spent
```

`packages/daemon/bin/devstationd` runs the daemon (it brings the Docker stack up on start);
`packages/daemon/bin/devstation` is the CLI (`doctor`, `worktree`, `reap`, `agents setup`, `shell-init`, ...).

## License

[MIT](LICENSE)
