/**
 * A crash between `queue_deleted` and the next step, on a throwaway ElasticMQ: the next run (a
 * restarted module over the same state) resumes cleanly, deletes nothing extra and logs once.
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DeleteQueueCommand } from "@aws-sdk/client-sqs";
import { REAP_STEPS, queueName, queueNamePrefix, type ReapStep } from "@devstation/contracts";
import { startElasticMq, type ElasticMq } from "./helpers/elasticmq.ts";
import { commit, push } from "./helpers/repo.ts";
import { station } from "./helpers/setup.ts";

let emq: ElasticMq;
const bases: string[] = [];

beforeAll(async () => {
  emq = await startElasticMq();
}, 120_000);

afterAll(async () => {
  await emq.stop();
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
});

class Crash extends Error {}

describe("crash around queue_deleted", () => {
  it.each(["done", "recorded"] as const)("crash right after queue_deleted is %s: the next run finishes the reap", async (phase) => {
    const s = station({ queue: "sqs", config: { queue: emq.config, reaper: { enabled: true } }, adapters: { sqs: emq.backend() } });
    bases.push(s.base);
    try {
      await s.mod.addRepo(s.repo.root);
      const a = await s.mod.create("fixture", "feat/a");
      const b = await s.mod.create("fixture", "feat/b");
      await emq.createPhotoQueues(a.id);
      await emq.createPhotoQueues(b.id);
      await emq.createPhotoQueues(null);
      await s.deps.store.put(`app/${a.id}/api/logs/2026/12/17/12/x.json`, "{}");
      s.gh.merged("feat/a", commit(a.path, "a.txt", "a"));
      push(a.path, "feat/a");
      s.deps.clock.advanceHours(1);

      const crashing = s.restart({
        sqs: emq.backend(),
        hooks: {
          onStep: (_id: string, step: ReapStep, ph: "done" | "recorded") => {
            if (step === "queue_deleted" && ph === phase) throw new Crash(`crash after queue_deleted ${ph}`);
          },
        },
      });
      await crashing.reap({ dryRun: false });
      const mid = await s.mod.get(a.id);
      expect(mid.status).toBe("reaping");
      const doneBefore = REAP_STEPS.slice(0, REAP_STEPS.indexOf("queue_deleted") + (phase === "recorded" ? 1 : 0));
      expect(mid.reap?.steps_done).toEqual(doneBefore);
      // the queues are already gone either way; the app prefix is not
      expect((await emq.listNames()).filter((n) => n.startsWith(queueNamePrefix(a.id)))).toEqual([]);
      expect(await s.deps.store.list(`app/${a.id}/`)).toHaveLength(1);

      const run = await s.restart({ sqs: emq.backend() }).reap({ dryRun: false });
      expect(run.errors).toEqual([]);
      expect(run.resumed).toEqual([a.id]);
      expect(await s.mod.get(a.id)).toMatchObject({ status: "reaped", port_base: null, reap: { steps_done: [...REAP_STEPS] } });
      expect(await s.deps.store.list(`app/${a.id}/`)).toEqual([]);
      expect(await emq.listNames()).toEqual(["photo-jobs", "photo-jobs-dead", queueName(b.id, "photo-jobs"), queueName(b.id, "photo-jobs-dead")].toSorted());
      const log = await s.mod.reaperLog(50);
      expect(log.filter((l) => l.worktree === a.id && (l.action === "reaped" || l.action === "resumed"))).toHaveLength(1);
      expect(log.find((l) => l.action === "resumed")?.deleted.queue_namespace).toBe(a.id);
    } finally {
      for (const n of await emq.listNames()) await emq.client.send(new DeleteQueueCommand({ QueueUrl: emq.urlOf(n) }));
    }
  });
});
