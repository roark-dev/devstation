/**
 * A throwaway ElasticMQ (SQS API) for integration tests: pinned image, unique container name, a
 * free 127.0.0.1 port checked before binding (never 9324, which belongs to another project), no
 * volume (messages-storage off). Its config is copied in with `docker cp` (no bind mount) and makes
 * the broker advertise queue URLs on our own port. `stop()` removes the container.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  ListQueuesCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
  DeleteMessageCommand,
} from "@aws-sdk/client-sqs";
import { IMAGES, queueName } from "@devstation/contracts";
import { netProbe } from "../../src/ports.ts";
import { SqsQueue, rebaseQueueUrl } from "../../src/queue.ts";
import { tmpDir } from "./fakes.ts";
import { freePort } from "./pg-container.ts";

const run = promisify(execFile);

export interface ElasticMq {
  name: string;
  port: number;
  endpoint: string;
  config: { endpoint: string; region: string; access_key_id: string; secret_access_key: string };
  client: SQSClient;
  /** A fresh `SqsQueue` on this broker (the code under test). */
  backend(): SqsQueue;
  listNames(): Promise<string[]>;
  /** What an app does at startup: `<ns>_photo-jobs-dead`, then `<ns>_photo-jobs` redriving to it. */
  createPhotoQueues(namespace: string | null): Promise<{ jobs: string; dead: string }>;
  urlOf(name: string): string;
  send(name: string, body: string): Promise<void>;
  /** Receives and deletes whatever arrives within `waitSeconds`. */
  drain(name: string, waitSeconds?: number): Promise<string[]>;
  stop(): Promise<void>;
}

export async function startElasticMq(): Promise<ElasticMq> {
  let port = await freePort();
  while (port === 9324 || !(await netProbe.isFree(port))) port = await freePort();
  const name = `devstation-wt-test-emq-${process.pid}-${randomBytes(3).toString("hex")}`;
  const dir = tmpDir("emq");
  const conf = path.join(dir, "elasticmq.conf");
  fs.writeFileSync(
    conf,
    [
      'include classpath("application.conf")',
      `node-address { protocol = http, host = "127.0.0.1", port = ${port}, context-path = "" }`,
      'rest-sqs { enabled = true, bind-port = 9324, bind-hostname = "0.0.0.0", sqs-limits = strict }',
      "rest-stats { enabled = false }",
      "messages-storage.enabled = false",
      "",
    ].join("\n"),
  );
  const stop = async (): Promise<void> => {
    await run("docker", ["rm", "-f", "-v", name]).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    await run("docker", ["create", "--name", name, "--label", "devstation-test=worktrees", "-p", `127.0.0.1:${port}:9324`, IMAGES.elasticmq]);
    await run("docker", ["cp", conf, `${name}:/opt/elasticmq.conf`]);
    await run("docker", ["start", name]);
  } catch (err) {
    await stop();
    throw err;
  }

  const endpoint = `http://127.0.0.1:${port}`;
  const config = { endpoint, region: "us-east-1", access_key_id: "local", secret_access_key: "local" };
  const client = new SQSClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
    useQueueUrlAsEndpoint: false,
    maxAttempts: 1,
  });

  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const res = await client.send(new ListQueuesCommand({}));
      if (res.$metadata.httpStatusCode === 200) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      client.destroy();
      await stop();
      throw new Error(`elasticmq container ${name} did not become ready`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  const urlOf = (q: string): string => `${endpoint}/000000000000/${q}`;
  const create = async (q: string, attrs: Record<string, string> = {}): Promise<string> => {
    const res = await client.send(new CreateQueueCommand({ QueueName: q, Attributes: attrs }));
    return rebaseQueueUrl(res.QueueUrl ?? urlOf(q), endpoint);
  };
  const emq: ElasticMq = {
    name,
    port,
    endpoint,
    config,
    client,
    backend: () => new SqsQueue(config),
    async listNames() {
      const names: string[] = [];
      let next: string | undefined;
      do {
        const res = await client.send(new ListQueuesCommand({ MaxResults: 1000, NextToken: next }));
        for (const u of res.QueueUrls ?? []) names.push(new URL(u).pathname.split("/").filter(Boolean).at(-1) ?? "");
        next = res.NextToken;
      } while (next !== undefined && next !== "");
      return names.toSorted();
    },
    async createPhotoQueues(namespace) {
      const dead = namespace === null ? "photo-jobs-dead" : queueName(namespace, "photo-jobs-dead");
      const jobs = namespace === null ? "photo-jobs" : queueName(namespace, "photo-jobs");
      const deadUrl = await create(dead);
      const arn = (await client.send(new GetQueueAttributesCommand({ QueueUrl: deadUrl, AttributeNames: ["QueueArn"] }))).Attributes?.QueueArn ?? "";
      await create(jobs, { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: arn, maxReceiveCount: "5" }), VisibilityTimeout: "30" });
      return { jobs, dead };
    },
    urlOf,
    async send(q, body) {
      await client.send(new SendMessageCommand({ QueueUrl: urlOf(q), MessageBody: body }));
    },
    async drain(q, waitSeconds = 1) {
      const out: string[] = [];
      for (;;) {
        const res = await client.send(new ReceiveMessageCommand({ QueueUrl: urlOf(q), MaxNumberOfMessages: 10, WaitTimeSeconds: waitSeconds }));
        const msgs = res.Messages ?? [];
        if (msgs.length === 0) return out;
        for (const m of msgs) {
          out.push(m.Body ?? "");
          await client.send(new DeleteMessageCommand({ QueueUrl: urlOf(q), ReceiptHandle: m.ReceiptHandle }));
        }
      }
    },
    async stop() {
      client.destroy();
      await stop();
    },
  };
  return emq;
}
