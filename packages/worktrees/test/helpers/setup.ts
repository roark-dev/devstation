/** A registered fixture repo in a temp dir, wired to fakes (unit) or a real Postgres (integration). */
import path from "node:path";
import type { DevstationConfigInput, WorktreesModule } from "@devstation/contracts";
import type { WorktreesAdapters } from "../../src/context.ts";
import { createWorktreesModule } from "../../src/module.ts";
import { FakeGh, FakePg, FakeSqs, TestClock, quietProbe, testDeps, tmpDir, type TestDeps } from "./fakes.ts";
import { makeFixtureRepo, type TestRepo } from "./repo.ts";

export interface Station {
  base: string;
  repo: TestRepo;
  deps: TestDeps;
  gh: FakeGh;
  adapters: Partial<WorktreesAdapters>;
  mod: WorktreesModule;
  /** A second module instance over the same state dir, as after a daemon restart. */
  restart(extra?: Partial<WorktreesAdapters>): WorktreesModule;
}

export function station(opts: { config?: DevstationConfigInput; adapters?: Partial<WorktreesAdapters>; name?: string; queue?: "postgres" | "sqs" } = {}): Station {
  const base = tmpDir("station");
  const repo = makeFixtureRepo(base, opts.name, opts.queue);
  const deps = testDeps(path.join(base, "state"), opts.config ?? {}, new TestClock(new Date().toISOString()));
  const gh = new FakeGh();
  const adapters: Partial<WorktreesAdapters> = {
    gh,
    pg: new FakePg(),
    probe: quietProbe(),
    runCommand: () => Promise.resolve(),
    // never the default endpoint (localhost:9324 belongs to another project)
    sqs: new FakeSqs(),
    ...opts.adapters,
  };
  return {
    base,
    repo,
    deps,
    gh,
    adapters,
    mod: createWorktreesModule(deps, adapters),
    restart: (extra = {}) => createWorktreesModule(deps, { ...adapters, hooks: {}, ...extra }),
  };
}
