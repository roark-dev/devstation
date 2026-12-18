/** Module behaviour for a repo whose manifest says `queue: "sqs"`, with a fake broker. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_FILE_NAME, EnvFileSchema, parseEnvFile, queueName } from "@devstation/contracts";
import type { FakeSqs } from "./helpers/fakes.ts";
import { commit, push } from "./helpers/repo.ts";
import { station, type Station } from "./helpers/setup.ts";

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});
function make(opts: Parameters<typeof station>[0] = {}): Station {
  const s = station(opts);
  bases.push(s.base);
  return s;
}
const sqsOf = (s: Station): FakeSqs => s.adapters.sqs as FakeSqs;
const env = (p: string): Record<string, string> => parseEnvFile(fs.readFileSync(path.join(p, ENV_FILE_NAME), "utf8"));

describe("queue: sqs", () => {
  it("allocates the worktree id as namespace and writes namespace and endpoint into the env file", async () => {
    const s = make({ queue: "sqs", config: { queue: { endpoint: "http://127.0.0.1:59999" } } });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/a");
    expect(a.queue_namespace).toBe(a.id);
    const vars = env(a.path);
    EnvFileSchema.parse(vars);
    expect(vars.DEVSTATION_QUEUE_NAMESPACE).toBe(a.id);
    expect(vars.DEVSTATION_QUEUE_ENDPOINT).toBe("http://127.0.0.1:59999");
    const primary = (await s.mod.list()).find((w) => w.is_primary);
    expect(env(primary?.path ?? "").DEVSTATION_QUEUE_NAMESPACE).toBe(primary?.id);
    expect((await s.mod.liveStatus()).every((x) => x.env_file.matches_registry)).toBe(true);
  });

  it("a postgres repo gets neither variable and never contacts the broker", async () => {
    const s = make();
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/a");
    expect(a.queue_namespace).toBeNull();
    expect(env(a.path).DEVSTATION_QUEUE_NAMESPACE).toBeUndefined();
    expect(env(a.path).DEVSTATION_QUEUE_ENDPOINT).toBeUndefined();
    sqsOf(s).queues.add("stray_photo-jobs");
    expect((await s.mod.reap({ dryRun: false })).orphans.queues).toEqual([]);
  });

  it("reaping deletes the worktree's queues and nothing else; orphan queues are reported, never deleted", async () => {
    const s = make({ queue: "sqs", config: { reaper: { enabled: true } } });
    await s.mod.addRepo(s.repo.root);
    const a = await s.mod.create("fixture", "feat/a");
    const b = await s.mod.create("fixture", "feat/b");
    const q = sqsOf(s).queues;
    for (const ns of [a.id, b.id, "gone-wt-1234"]) for (const l of ["photo-jobs", "photo-jobs-dead"]) q.add(queueName(ns, l));
    q.add("photo-jobs");
    s.gh.merged("feat/a", commit(a.path, "x.txt", "x"));
    push(a.path, "feat/a");
    s.deps.clock.advanceHours(1);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.reaped).toEqual([a.id]);
    expect(sqsOf(s).deleted.toSorted()).toEqual([queueName(a.id, "photo-jobs"), queueName(a.id, "photo-jobs-dead")]);
    expect([...q].toSorted()).toEqual(["gone-wt-1234_photo-jobs", "gone-wt-1234_photo-jobs-dead", queueName(b.id, "photo-jobs"), queueName(b.id, "photo-jobs-dead"), "photo-jobs"].toSorted());
    expect(run.orphans.queues).toEqual([
      { name: "gone-wt-1234_photo-jobs", namespace: "gone-wt-1234" },
      { name: "gone-wt-1234_photo-jobs-dead", namespace: "gone-wt-1234" },
    ]);
    expect((await s.mod.reaperLog(20)).find((l) => l.action === "reaped")?.deleted.queue_namespace).toBe(a.id);
    // reported once, and still there after the grace period
    s.deps.clock.advanceHours(5);
    await s.mod.reap({ dryRun: false });
    expect(q.has("gone-wt-1234_photo-jobs")).toBe(true);
    expect((await s.mod.reaperLog(50)).filter((l) => l.action === "orphan_reported" && l.error?.includes("gone-wt-1234") === true)).toHaveLength(2);
  });

  it("an unreachable broker does not stop the rest of the orphan sweep", async () => {
    const s = make({
      queue: "sqs",
      adapters: { sqs: { kind: "sqs", allocate: (id) => id, deleteNamespace: () => Promise.resolve(), listQueueNames: () => Promise.reject(new Error("ECONNREFUSED")) } },
    });
    await s.mod.addRepo(s.repo.root);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.orphans.queues).toEqual([]);
    expect(run.errors).toEqual([]);
  });
});
