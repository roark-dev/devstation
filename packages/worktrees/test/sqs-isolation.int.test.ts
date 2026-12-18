/**
 * Queue isolation for `queue: "sqs"` repos on a throwaway ElasticMQ: each worktree's app reads its
 * namespace and endpoint from `.env.devstation` (as bookbuilder would), creates its photo queues,
 * and never receives another worktree's messages. Database: fake (not the subject here).
 */
import fs from "node:fs";
import path from "node:path";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_FILE_NAME, EnvFileSchema, parseEnvFile, queueName, type WorktreeEntry } from "@devstation/contracts";
import { startElasticMq, type ElasticMq } from "./helpers/elasticmq.ts";
import { station, type Station } from "./helpers/setup.ts";

let emq: ElasticMq;
let s: Station;
let a: WorktreeEntry;
let b: WorktreeEntry;
const nsOf: Record<string, string> = {};

beforeAll(async () => {
  emq = await startElasticMq();
  expect(emq.port).not.toBe(9324);
  s = station({ queue: "sqs", config: { queue: emq.config }, adapters: { sqs: emq.backend() } });
  await s.mod.addRepo(s.repo.root);
  a = await s.mod.create("fixture", "feat/a");
  b = await s.mod.create("fixture", "feat/b");
  for (const e of [a, b]) {
    const env = EnvFileSchema.parse(parseEnvFile(fs.readFileSync(path.join(e.path, ENV_FILE_NAME), "utf8")));
    expect(env.DEVSTATION_QUEUE_ENDPOINT).toBe(emq.endpoint);
    const ns = env.DEVSTATION_QUEUE_NAMESPACE ?? "";
    nsOf[e.id] = ns;
    await emq.createPhotoQueues(ns);
  }
}, 120_000);

afterAll(async () => {
  await emq.stop();
  fs.rmSync(s.base, { recursive: true, force: true });
});

describe("SQS queue isolation", () => {
  it("each worktree has its own photo-jobs and DLQ under its namespace", async () => {
    expect(nsOf[a.id]).toBe(a.id);
    expect(nsOf[b.id]).toBe(b.id);
    expect(await emq.listNames()).toEqual(
      [queueName(a.id, "photo-jobs"), queueName(a.id, "photo-jobs-dead"), queueName(b.id, "photo-jobs"), queueName(b.id, "photo-jobs-dead")].toSorted(),
    );
  });

  it("a message sent to A's photo-jobs is never received through B's queue", async () => {
    await emq.send(queueName(a.id, "photo-jobs"), "photo-for-a");
    expect(await emq.drain(queueName(b.id, "photo-jobs"))).toEqual([]);
    expect(await emq.drain(queueName(b.id, "photo-jobs-dead"), 0)).toEqual([]);
    expect(await emq.drain(queueName(a.id, "photo-jobs"))).toEqual(["photo-for-a"]);
  });

  it("whatever is sent to each worktree comes back only from that worktree (property)", async () => {
    await fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 5 }), fc.array(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 5 }), async (forA, forB) => {
        for (const m of forA) await emq.send(queueName(a.id, "photo-jobs"), `a:${m}`);
        for (const m of forB) await emq.send(queueName(b.id, "photo-jobs"), `b:${m}`);
        const gotA = await emq.drain(queueName(a.id, "photo-jobs"), 0);
        const gotB = await emq.drain(queueName(b.id, "photo-jobs"), 0);
        expect(gotA.toSorted()).toEqual(forA.map((m) => `a:${m}`).toSorted());
        expect(gotB.toSorted()).toEqual(forB.map((m) => `b:${m}`).toSorted());
      }),
      { numRuns: 8 },
    );
  });
});
