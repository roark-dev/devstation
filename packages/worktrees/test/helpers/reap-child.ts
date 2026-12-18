/**
 * Child process for "Interrupted reap": runs one enabled reaper pass and SIGKILLs itself right
 * after the `worktree_removed` step is recorded, before the database drop.
 * argv[2]: JSON { stateDir, config, now, merged: { branch, head }, pgPort }.
 */
import { ConfigSchema } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { createWorktreesModule } from "../../src/module.ts";
import { PgClientAdmin } from "../../src/pg.ts";
import { netProbe } from "../../src/ports.ts";

interface Args {
  stateDir: string;
  config: unknown;
  now: string;
  merged: { branch: string; head: string };
  pgPort: number;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
const config = ConfigSchema.parse(args.config);
const mod = createWorktreesModule(
  {
    config,
    stateDir: args.stateDir,
    store: new MemoryStore(),
    clock: { now: () => new Date(args.now) },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notify: () => undefined,
    emit: () => undefined,
  },
  {
    pg: new PgClientAdmin({ host: "127.0.0.1", port: args.pgPort, user: "devstation", password: "devstation" }),
    probe: netProbe,
    gh: {
      pr: (_root, branch) =>
        Promise.resolve({
          available: true,
          pr: branch === args.merged.branch ? { number: 1, state: "merged", merged_at: args.now, head_sha: args.merged.head } : null,
        }),
    },
    hooks: {
      onStep: (_id, step, phase) => {
        if (step === "worktree_removed" && phase === "recorded") process.kill(process.pid, "SIGKILL");
      },
    },
  },
);
await mod.reap({ dryRun: false });
process.stdout.write("reap finished without being killed\n");
