/**
 * devstationd as a child process for tests that kill it. Same entry as `bin/devstationd`
 * (`main()`), plus two test seams read from the environment:
 * - DEVSTATION_TEST_KILL_AFTER_STEP=<reap step>: SIGKILL this process right after that reap step
 *   is recorded, so a test can interrupt a reap between worktree removal and database drop.
 * - DEVSTATION_TEST_SETTLE_MS: the indexer's settle window (production default 60 s).
 * - DEVSTATION_TEST_MAX_OBJECTS: objects per indexer pass (production default 2000), so a test can
 *   catch the indexer part-way through.
 * The Compose project and HOME come from DEVSTATION_COMPOSE_PROJECT and HOME, as for ingest.
 */
import { main } from "../../src/main.ts";

const killAfter = process.env.DEVSTATION_TEST_KILL_AFTER_STEP;
const settle = Number(process.env.DEVSTATION_TEST_SETTLE_MS ?? "5000");
const maxObjects = Number(process.env.DEVSTATION_TEST_MAX_OBJECTS ?? "2000");

await main({
  uiDir: null,
  moduleOptions: {
    readPath: { indexer: { settleMs: settle, maxObjectsPerPass: maxObjects } },
    worktrees: {
      hooks: {
        onStep: (_worktree, step, phase) => {
          if (killAfter !== undefined && step === killAfter && phase === "recorded") process.kill(process.pid, "SIGKILL");
        },
      },
    },
  },
});
