/**
 * Stub modules. Every method throws NotImplementedError (HTTP 501) until Phase 2 replaces the
 * stub with the track's real module. Pure render functions return a marker string.
 */
import {
  NotImplementedError,
  type IngestModule,
  type Modules,
  type ReadPathModule,
  type WorktreesModule,
} from "@devstation/contracts";

function reject(what: string): Promise<never> {
  return Promise.reject(new NotImplementedError(what));
}

export function stubIngest(): IngestModule {
  return {
    up: () => reject("ingest.up"),
    down: () => reject("ingest.down"),
    status: () => reject("ingest.status"),
    health: () => reject("ingest.health"),
    doctor: () => reject("ingest.doctor"),
    renderCollectorConfig: () => "# not implemented: ingest.renderCollectorConfig\n",
    renderCompose: () => "# not implemented: ingest.renderCompose\n",
    collectorStats: () => reject("ingest.collectorStats"),
    sweepRetention: () => reject("ingest.sweepRetention"),
    applyRetention: () => reject("ingest.applyRetention"),
  };
}

export function stubWorktrees(): WorktreesModule {
  return {
    listRepos: () => reject("worktrees.listRepos"),
    addRepo: () => reject("worktrees.addRepo"),
    list: () => reject("worktrees.list"),
    get: () => reject("worktrees.get"),
    create: () => reject("worktrees.create"),
    adopt: () => reject("worktrees.adopt"),
    remove: () => reject("worktrees.remove"),
    keep: () => reject("worktrees.keep"),
    resetDb: () => reject("worktrees.resetDb"),
    reap: () => reject("worktrees.reap"),
    reaperLog: () => reject("worktrees.reaperLog"),
    reconcile: () => reject("worktrees.reconcile"),
    templateCheck: () => reject("worktrees.templateCheck"),
    orphans: () => reject("worktrees.orphans"),
    liveStatus: () => reject("worktrees.liveStatus"),
    touch: () => reject("worktrees.touch"),
  };
}

export function stubReadPath(): ReadPathModule {
  return {
    list: () => reject("read_path.list"),
    get: () => reject("read_path.get"),
    search: () => reject("read_path.search"),
    spend: () => reject("read_path.spend"),
    insights: () => reject("read_path.insights"),
    indexOnce: () => reject("read_path.indexOnce"),
    rebuildIndex: () => reject("read_path.rebuildIndex"),
    accountStorage: () => reject("read_path.accountStorage"),
    storage: () => reject("read_path.storage"),
    activity: () => reject("read_path.activity"),
    indexerLag: () => reject("read_path.indexerLag"),
    mcpHandler: () => (_req, res) => {
      res.writeHead(501, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_implemented", message: "not implemented: read_path.mcpHandler" } }));
    },
  };
}

export function stubModules(): Modules {
  return { ingest: stubIngest(), worktrees: stubWorktrees(), readPath: stubReadPath() };
}
