/** `createReadPathModule`: the read path track's implementation of the `ReadPathModule` contract. */
import { StorageSnapshotSchema, storageSnapshotKey, type ModuleDeps, type ReadPathModule } from "@devstation/contracts";
import { worktreeActivity } from "./activity.ts";
import { Indexer, type IndexerOptions } from "./indexer.ts";
import type { SessionLocator } from "./locate.ts";
import { createMcpHttpHandler } from "./mcp.ts";
import { Queries } from "./queries.ts";
import { StorageAccountant } from "./storage.ts";
import { getJson } from "./store-json.ts";

export interface ReadPathOptions {
  indexer?: Partial<IndexerOptions>;
  /**
   * Finds session locations in the agents' own logs. None (the default here): locations come from
   * OTel tags only. The daemon passes `logLocator` over the real home (`homeLocator`).
   */
  locator?: SessionLocator | null;
}

export interface ReadPath extends ReadPathModule {
  /** The query layer, for the stdio entry point and tests. */
  readonly queries: Queries;
}

export function createReadPathModule(deps: ModuleDeps, opts: ReadPathOptions = {}): ReadPath {
  const { store, clock, log, config } = deps;
  const indexer = new Indexer({ store, clock, log, locator: opts.locator ?? null }, opts.indexer);
  const queries = new Queries({ store, clock, config, log });
  const storage = new StorageAccountant({ store, clock, config });

  return {
    queries,
    list: (input) => queries.list(input),
    get: (input) => queries.get(input),
    search: (input) => queries.search(input),
    spend: (input) => queries.spend(input),
    insights: (input) => queries.insights(input),

    async indexOnce() {
      const res = await indexer.indexOnce();
      if (res.objects_read > 0) deps.emit({ type: "overview.updated", at: clock.now().toISOString() });
      return res;
    },

    rebuildIndex: () => indexer.rebuild(),

    accountStorage: (o) => storage.account(o),
    storage: () => storage.panel(),

    async activity(worktrees) {
      const out = [];
      for (const wt of worktrees) {
        out.push(
          await worktreeActivity(
            {
              store,
              clock,
              log,
              storage,
              recentSessions: () => indexer.recentSessions(),
              snapshotBytes: async (w) => {
                const snap = await getJson(store, storageSnapshotKey(clock.now()), StorageSnapshotSchema).catch(() => null);
                return snap?.app.by_worktree[w]?.bytes ?? null;
              },
            },
            wt,
          ),
        );
      }
      return out;
    },

    async indexerLag() {
      const cp = await indexer.checkpoint();
      if (cp === null) return { checkpoint_at: null, lag_seconds: null };
      return { checkpoint_at: cp.updated_at, lag_seconds: Math.max(0, (clock.now().getTime() - Date.parse(cp.updated_at)) / 1000) };
    },

    mcpHandler: () => createMcpHttpHandler(queries, () => config.mcp.response_cap_bytes, log),
  };
}
