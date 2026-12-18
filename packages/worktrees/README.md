# Track: Worktrees

Registry, port allocator, env file writer, template and clone databases, reaper, orphan sweep.
Done when **M2** and **M5** pass as automated tests (plus the database isolation tests you can run without the daemon).

**You own:** `packages/worktrees/` only. Contracts, store, fixture app and `DESIGN.md` are read-only. A needed contract
change means stop and report to the lead.

**DESIGN.md sections:** Worktree registry, ports and env file · Database per worktree (incl. Queue isolation) · Reaper ·
Repo contract · Development plan → Database isolation tests · Acceptance checks M2, M5.

**Build:** `createWorktreesModule(deps: ModuleDeps): WorktreesModule` (contract `modules.ts`).
- Registry: `registry.json` in `deps.stateDir`, schema `RegistrySchema`, atomic writes (temp + rename), single writer.
- Ids, database names, port blocks, env file: use the contract functions (`worktreeId`, `worktreeDatabase`,
  `templateDatabase`, `blockBase`, `renderEnvFile`, `databaseUrl`). Check all 10 ports of a block are free before assigning.
- Template build: `tpl_<repo>_build` → migrate + seed from the primary checkout → rename → `ALTER DATABASE … IS_TEMPLATE true
  ALLOW_CONNECTIONS false`. Clone with `CREATE DATABASE wt_<id> TEMPLATE tpl_<repo>`. Hash `template_inputs` on the default branch.
- Reaper: facts → `ReapDecision` → sequence with `REAP_STEPS` recorded on the entry, resumable. Audit to `reaper.log`
  (`ReaperLogEntrySchema`). Ships report-only (`config.reaper.enabled=false`).
- Store deletes go through `deps.store.deletePrefix(appWorktreePrefix(id))`; test with `MemoryStore`.
- `gh` for merged detection behind an interface; tests use a fake.

**Order (required):** build `reap --dry-run` and the audit log **before** any delete path.

**Queue isolation:** the fixture app keeps its queue in Postgres (isolated by database). When you reach the scaffold's
queue, **stop and report to the lead**: the owner must give the scaffold repo path, and the backend choice is the owner's.

**Hard rules (real laptop):**
- Anything that deletes (reaper, orphan sweep, `git worktree remove`, `DROP DATABASE`) runs only against git repos and
  databases your tests created, in temp dirs, on a throwaway Postgres container you start on a free port with a unique
  name. Never touch an existing database server: port 5432 belongs to another project's container.
- Never use the real `~/.devstation` (`DEVSTATION_HOME` = temp dir). Never stop a process you did not start.
- The fixture app (`packages/fixture-app`) has no dependencies: copy its files into a temp git repo to use it as a repo.
  It needs `psql` on PATH (present: Homebrew postgresql@17).
- "The daemon is running after a logout and login" (M2) cannot be automated here; report it as manual.

**Tests:** `test/*.test.ts` unit; `test/*.int.test.ts` with Postgres and git (`pnpm test:int packages/worktrees`).
Gates: `pnpm lint`, `pnpm typecheck`.
