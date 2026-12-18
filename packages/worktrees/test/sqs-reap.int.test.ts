/**
 * Reaping an SQS worktree on a throwaway ElasticMQ deletes its queues (DLQ included) and nothing
 * else; "no queue state remains" is checked by listing. Database: fake (not the subject here).
 */
import fs from "node:fs";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateQueueCommand, DeleteQueueCommand, ListQueuesCommand } from "@aws-sdk/client-sqs";
import { queueName, queueNamePrefix } from "@devstation/contracts";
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

/** Test cleanup only: every queue on this throwaway broker. */
async function deleteAll(): Promise<void> {
  for (const n of await emq.listNames()) await emq.client.send(new DeleteQueueCommand({ QueueUrl: emq.urlOf(n) }));
}

describe("reaping an SQS worktree", () => {
  it("the broker advertises queue URLs on the test port, never on 9324", async () => {
    await emq.createPhotoQueues("probe-wt-0000");
    const res = await emq.client.send(new ListQueuesCommand({}));
    try {
      expect(res.QueueUrls?.length).toBe(2);
      for (const u of res.QueueUrls ?? []) expect(new URL(u).port).toBe(String(emq.port));
    } finally {
      await deleteAll();
    }
  });

  it("deletes A's queues including the DLQ, and leaves B's queues and an unrelated photo-jobs alone", async () => {
    const s = station({ queue: "sqs", config: { queue: emq.config, reaper: { enabled: true } }, adapters: { sqs: emq.backend() } });
    bases.push(s.base);
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/a");
    const b = await s.mod.create("fixture", "feat/b");
    await emq.createPhotoQueues(a.id);
    await emq.createPhotoQueues(b.id);
    await emq.createPhotoQueues(null); // plain photo-jobs + photo-jobs-dead, not ours
    await emq.send(queueName(a.id, "photo-jobs"), "pending work in A");
    await emq.send(queueName(b.id, "photo-jobs"), "pending work in B");
    await emq.send("photo-jobs", "someone else's");

    s.gh.merged("feat/a", commit(a.path, "a.txt", "a"));
    push(a.path, "feat/a");
    s.deps.clock.advanceHours(1);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.errors).toEqual([]);
    expect(run.reaped).toEqual([a.id]);

    const names = await emq.listNames();
    expect(names.filter((n) => n.startsWith(queueNamePrefix(a.id)))).toEqual([]);
    expect(names).toEqual(["photo-jobs", "photo-jobs-dead", queueName(b.id, "photo-jobs"), queueName(b.id, "photo-jobs-dead")].toSorted());
    expect(await emq.drain(queueName(b.id, "photo-jobs"))).toEqual(["pending work in B"]);
    expect(await emq.drain("photo-jobs")).toEqual(["someone else's"]);
    expect(await s.mod.get(a.id)).toMatchObject({ status: "reaped", queue_namespace: a.id });
    expect((await s.mod.reaperLog(5)).find((l) => l.action === "reaped")).toMatchObject({ worktree: a.id, deleted: { queue_namespace: a.id } });
    // the unrelated queues are not orphans of ours
    expect(run.orphans.queues).toEqual([]);
    await deleteAll();
  });

  it("deleteNamespace removes exactly the namespace's queues, and again is a no-op (property)", async () => {
    const id = fc.stringMatching(/^[a-z0-9]{1,6}(?:-[a-z0-9]{1,4}){0,2}$/);
    await fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 1, maxLength: 4 }), fc.uniqueArray(fc.stringMatching(/^[a-z0-9-]{1,12}$/), { minLength: 1, maxLength: 3 }), fc.uniqueArray(fc.stringMatching(/^[a-zA-Z0-9-]{1,16}$/), { maxLength: 3 }), async (namespaces, locals, plain) => {
        expect(await emq.listNames()).toEqual([]);
        const all = [...namespaces.flatMap((ns) => locals.map((l) => queueName(ns, l))), ...plain];
        try {
          for (const q of all) await emq.client.send(new CreateQueueCommand({ QueueName: q }));
          const [victim] = namespaces;
          if (victim === undefined) return;
          const backend = emq.backend();
          await backend.deleteNamespace(victim);
          await backend.deleteNamespace(victim);
          backend.close();
          expect(await emq.listNames()).toEqual(all.filter((q) => !q.startsWith(queueNamePrefix(victim))).toSorted());
        } finally {
          await deleteAll();
        }
      }),
      { numRuns: 10 },
    );
  });

  it("refuses a namespace that is not a well-formed worktree id", async () => {
    const backend = emq.backend();
    await expect(backend.deleteNamespace("")).rejects.toThrow(/refusing/);
    await expect(backend.deleteNamespace("Bad_ns")).rejects.toThrow(/refusing/);
    backend.close();
  });
});
