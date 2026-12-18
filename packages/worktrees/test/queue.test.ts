/** Queue isolation: pure parts (orphan classification, URL rebasing) and backend choice per repo. */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { WORKTREE_ID_PATTERN, queueName, queueNamePrefix } from "@devstation/contracts";
import { SqsQueue, orphanQueues, postgresQueue, rebaseQueueUrl } from "../src/queue.ts";

const idArb = fc.stringMatching(/^[a-z0-9]{1,8}(?:-[a-z0-9]{1,8}){0,3}$/).filter((s) => s.length <= 48);
const localArb = fc.stringMatching(/^[a-z0-9-]{1,31}$/);
const strayArb = fc.oneof(fc.stringMatching(/^[a-zA-Z0-9-]{1,20}$/), fc.stringMatching(/^[A-Z_][a-zA-Z0-9_-]{0,20}$/), fc.constant("photo-jobs"), fc.constant("photo-jobs-dead"));

describe("orphanQueues", () => {
  it("reports exactly the namespaced queues whose namespace is not active (property)", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(idArb, { maxLength: 6 }), fc.uniqueArray(idArb, { maxLength: 6 }), fc.array(localArb, { minLength: 1, maxLength: 3 }), fc.array(strayArb, { maxLength: 5 }), (active, gone, locals, strays) => {
        const goneOnly = gone.filter((g) => !active.includes(g));
        const names = [...[...active, ...goneOnly].flatMap((ns) => locals.map((l) => queueName(ns, l))), ...strays];
        const out = orphanQueues(names, new Set(active));
        for (const o of out) {
          expect(active).not.toContain(o.namespace);
          expect(o.name.startsWith(queueNamePrefix(o.namespace))).toBe(true);
          expect(WORKTREE_ID_PATTERN.test(o.namespace)).toBe(true);
        }
        for (const ns of goneOnly) for (const l of locals) expect(out).toContainEqual({ name: queueName(ns, l), namespace: ns });
        // a queue with no `_` (like plain photo-jobs) is never reported
        for (const o of out) expect(o.name.includes("_")).toBe(true);
      }),
    );
  });

  it("ignores names without `_` and prefixes that are not worktree ids", () => {
    expect(orphanQueues(["photo-jobs", "photo-jobs-dead", "Bad_x", "-x_y", "a--b_c", "_x", "ok-1_photo-jobs"], new Set())).toEqual([{ name: "ok-1_photo-jobs", namespace: "ok-1" }]);
  });
});

describe("rebaseQueueUrl", () => {
  it("keeps the path and replaces the origin with the configured endpoint", () => {
    expect(rebaseQueueUrl("http://localhost:9324/000000000000/a_b", "http://127.0.0.1:55555")).toBe("http://127.0.0.1:55555/000000000000/a_b");
    expect(rebaseQueueUrl("http://elasticmq:9324/queue/a_b", "http://127.0.0.1:1234/")).toBe("http://127.0.0.1:1234/queue/a_b");
  });
});

describe("backends", () => {
  it("postgres allocates no namespace; sqs allocates the worktree id", () => {
    expect(postgresQueue.allocate("fixture-feat-a-1234")).toBeNull();
    const sqs = new SqsQueue({ endpoint: "http://127.0.0.1:1", region: "us-east-1", access_key_id: "x", secret_access_key: "x" });
    expect(sqs.allocate("fixture-feat-a-1234")).toBe("fixture-feat-a-1234");
    sqs.close();
  });
});
