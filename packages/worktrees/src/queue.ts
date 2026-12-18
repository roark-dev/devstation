/**
 * Queue isolation (DESIGN.md "Queue isolation"), chosen per repo from its manifest's `queue`:
 * - absent or "postgres": the queue lives in the worktree database, isolated by it and dropped
 *   with it; no namespace (`postgresQueue`).
 * - "sqs": SQS, ElasticMQ locally (one shared broker, like the shared Postgres). The worktree's
 *   namespace is its id, its queues are named `<namespace>_<local name>`, and the env file carries
 *   the namespace and the endpoint. Reaping deletes every queue under `queueNamePrefix(namespace)`.
 *
 * Every request goes to the configured endpoint: the SDK's default of sending a request to the
 * host inside a queue URL is switched off, and queue URLs the broker returns are rebased onto the
 * endpoint, so a broker that advertises another address (e.g. localhost:9324) is never contacted.
 */
import {
  DeleteQueueCommand,
  ListQueuesCommand,
  QueueDoesNotExist,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  WORKTREE_ID_MAX,
  WORKTREE_ID_PATTERN,
  queueNamePrefix,
  queueNamespace,
  type DevstationConfig,
  type Manifest,
} from "@devstation/contracts";

export interface QueueBackend {
  readonly kind: string;
  /** Namespace for a new worktree, or null when the database isolates the queue. */
  allocate(worktreeId: string): string | null;
  /** Deletes every queue under the namespace. Idempotent; touches nothing outside it. */
  deleteNamespace(namespace: string): Promise<void>;
}

/** A shared broker whose queues can be listed (for the orphan sweep). */
export interface BrokerQueue extends QueueBackend {
  /** Queue names, optionally only those starting with `prefix`. */
  listQueueNames(prefix?: string): Promise<string[]>;
}

export const postgresQueue: QueueBackend = {
  kind: "postgres",
  allocate: () => null,
  deleteNamespace: () => Promise.resolve(),
};

export function usesSqs(manifest: Manifest): boolean {
  return manifest.queue === "sqs";
}

/** The queue URL's path on the configured endpoint. */
export function rebaseQueueUrl(queueUrl: string, endpoint: string): string {
  const u = new URL(queueUrl);
  return `${endpoint.replace(/\/+$/, "")}${u.pathname}`;
}

function nameOf(queueUrl: string): string {
  return decodeURIComponent(new URL(queueUrl).pathname.split("/").filter(Boolean).at(-1) ?? "");
}

/**
 * Queues named `<namespace>_...` whose namespace is a well-formed worktree id with no active
 * registry entry. Names without `_`, or whose prefix is not a worktree id, are not ours: ignored.
 */
export function orphanQueues(names: readonly string[], activeNamespaces: ReadonlySet<string>): { name: string; namespace: string }[] {
  const out: { name: string; namespace: string }[] = [];
  for (const name of names) {
    const i = name.indexOf("_");
    if (i <= 0) continue;
    const ns = name.slice(0, i);
    if (ns.length > WORKTREE_ID_MAX || !WORKTREE_ID_PATTERN.test(ns)) continue;
    if (activeNamespaces.has(ns)) continue;
    out.push({ name, namespace: ns });
  }
  return out.toSorted((a, b) => a.name.localeCompare(b.name));
}

export class SqsQueue implements BrokerQueue {
  readonly kind = "sqs";
  private readonly endpoint: string;
  private readonly client: SQSClient;

  constructor(cfg: DevstationConfig["queue"]) {
    this.endpoint = cfg.endpoint;
    this.client = new SQSClient({
      endpoint: cfg.endpoint,
      region: cfg.region,
      credentials: { accessKeyId: cfg.access_key_id, secretAccessKey: cfg.secret_access_key },
      useQueueUrlAsEndpoint: false,
      maxAttempts: 3,
    });
  }

  allocate(worktreeId: string): string {
    return queueNamespace(worktreeId);
  }

  /** Every queue URL (rebased onto the endpoint) whose name starts with `prefix`; paginated. */
  private async listUrls(prefix?: string): Promise<string[]> {
    const urls: string[] = [];
    let next: string | undefined;
    do {
      const res = await this.client.send(new ListQueuesCommand({ QueueNamePrefix: prefix, MaxResults: 1000, NextToken: next }));
      for (const u of res.QueueUrls ?? []) urls.push(rebaseQueueUrl(u, this.endpoint));
      next = res.NextToken;
    } while (next !== undefined && next !== "");
    // the broker filters by prefix; filter again so a lax broker can never widen a delete
    return prefix === undefined ? urls : urls.filter((u) => nameOf(u).startsWith(prefix));
  }

  async listQueueNames(prefix?: string): Promise<string[]> {
    return (await this.listUrls(prefix)).map(nameOf).toSorted();
  }

  async deleteNamespace(namespace: string): Promise<void> {
    if (!WORKTREE_ID_PATTERN.test(namespace)) throw new Error(`refusing to delete queues for namespace ${JSON.stringify(namespace)}`);
    const prefix = queueNamePrefix(namespace);
    for (const url of await this.listUrls(prefix)) {
      try {
        await this.client.send(new DeleteQueueCommand({ QueueUrl: url }));
      } catch (err) {
        if (!(err instanceof QueueDoesNotExist)) throw err;
      }
    }
    const left = await this.listQueueNames(prefix);
    if (left.length > 0) throw new Error(`queues still present after delete: ${left.join(", ")}`);
  }

  close(): void {
    this.client.destroy();
  }
}
