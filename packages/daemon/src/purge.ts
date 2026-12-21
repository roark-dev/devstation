/**
 * One-off purge of agent telemetry (Coding Sessions screen): preview, then delete the `agent/`
 * raw objects older than N days by key date (as the retention sweeper does), then rebuild the
 * index so sessions and rollups reflect only what is left, then re-account storage. Config is
 * not changed. Purges run one at a time.
 */
import type { AgentPurgeInput, AgentPurgePreview, AgentPurgeResult, Clock, ReadPathModule, StoreClient } from "@devstation/contracts";
import { agentPurgePlan, purgeAgent } from "@devstation/ingest";

export interface PurgeDeps {
  store: StoreClient;
  clock: Clock;
  readPath: Pick<ReadPathModule, "rebuildIndex" | "accountStorage">;
}

/** What the audit log records: the request, then what was deleted and rebuilt. */
export type PurgeAudit = Record<string, unknown>;

export class AgentPurgeService {
  private readonly d: PurgeDeps;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(d: PurgeDeps) {
    this.d = d;
  }

  async preview(input: AgentPurgeInput): Promise<AgentPurgePreview> {
    return (await agentPurgePlan(this.d.store, input, this.d.clock.now())).preview;
  }

  purge(input: AgentPurgeInput, audit?: (a: PurgeAudit) => void): Promise<AgentPurgeResult> {
    const run = this.queue.then(() => this.purgeNow(input, audit));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async purgeNow(input: AgentPurgeInput, audit?: (a: PurgeAudit) => void): Promise<AgentPurgeResult> {
    const request = { older_than_days: input.older_than_days, tool: input.tool ?? null };
    audit?.(request);
    const deleted = await purgeAgent(this.d.store, input, this.d.clock.now());
    // Recorded before the rebuild, so a failed rebuild still leaves what was deleted in the log.
    const counts = { ...request, keep_from: deleted.keep_from, objects: deleted.total.objects, bytes: deleted.total.bytes };
    audit?.(counts);
    const index = await this.d.readPath.rebuildIndex();
    audit?.({ ...counts, sessions_written: index.sessions_written, rollups_written: index.rollups_written });
    // The incremental accounting only re-lists recent hours; a full listing drops the deleted ones now.
    await this.d.readPath.accountStorage({ full: true });
    return { deleted, index };
  }
}
