/**
 * Orphan namespace queues on a throwaway ElasticMQ are reported in `orphans().queues` and never
 * deleted, even in enabled mode long after the grace period.
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CreateQueueCommand } from "@aws-sdk/client-sqs";
import { queueName } from "@devstation/contracts";
import { startElasticMq, type ElasticMq } from "./helpers/elasticmq.ts";
import { station, type Station } from "./helpers/setup.ts";

let emq: ElasticMq;
let s: Station;

beforeAll(async () => {
  emq = await startElasticMq();
  s = station({ queue: "sqs", config: { queue: emq.config, reaper: { enabled: true, orphan_grace_minutes: 60 } }, adapters: { sqs: emq.backend() } });
  await s.mod.addRepo(s.repo.root);
}, 120_000);

afterAll(async () => {
  await emq.stop();
  fs.rmSync(s.base, { recursive: true, force: true });
});

describe("orphan SQS queues", () => {
  it("are reported, never deleted; live namespaces and non-namespaced queues are ignored", async () => {
    const live = await s.mod.create("fixture", "feat/live");
    await emq.createPhotoQueues(live.id);
    await emq.createPhotoQueues("ghost-wt-abcd"); // a worktree the registry does not know
    await emq.createPhotoQueues(null); // plain photo-jobs: no `_`
    await emq.client.send(new CreateQueueCommand({ QueueName: "Other_App-queue" })); // prefix is not a worktree id
    const expected = [
      { name: queueName("ghost-wt-abcd", "photo-jobs"), namespace: "ghost-wt-abcd" },
      { name: queueName("ghost-wt-abcd", "photo-jobs-dead"), namespace: "ghost-wt-abcd" },
    ];
    const before = await emq.listNames();

    expect((await s.mod.orphans()).queues).toEqual(expected);
    const r1 = await s.mod.reap({ dryRun: false });
    expect(r1.orphans.queues).toEqual(expected);
    s.deps.clock.advanceHours(3);
    const r2 = await s.mod.reap({ dryRun: false });
    expect(r2.orphans.queues).toEqual(expected);
    expect(await emq.listNames()).toEqual(before);

    const log = await s.mod.reaperLog(50);
    expect(log.filter((l) => l.action === "orphan_reported" && l.error?.includes("ghost-wt-abcd") === true)).toHaveLength(2);
    expect(log.some((l) => l.action === "orphan_dropped")).toBe(false);
  });
});
