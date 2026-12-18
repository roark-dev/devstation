/**
 * Queue isolation (DESIGN.md "Queue isolation"). A queue stored in Postgres is isolated by the
 * per-worktree database and dropped with it, so its backend allocates no namespace and deletes
 * nothing. A broker-backed queue (the scaffold's backend is an open owner decision) plugs in here:
 * allocate a namespace, which the env file carries as `DEVSTATION_QUEUE_NAMESPACE`, and delete it
 * in the reap step `queue_deleted`.
 */
export interface QueueBackend {
  readonly kind: string;
  /** Namespace for a new worktree, or null when the database isolates the queue. */
  allocate(worktreeId: string): string | null;
  /** Deletes every queue key and message under the namespace. Idempotent. */
  deleteNamespace(namespace: string): Promise<void>;
}

export const postgresQueue: QueueBackend = {
  kind: "postgres",
  allocate: () => null,
  deleteNamespace: () => Promise.resolve(),
};
