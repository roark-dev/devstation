/**
 * Interval job scheduler. A job never overlaps itself: if a run is still going when the next
 * tick comes, the tick is skipped. A failing job is logged and retried at the next tick.
 */
import { NotImplementedError, errorFields, type Logger } from "@devstation/contracts";

export interface JobStatus {
  name: string;
  interval_ms: number;
  running: boolean;
  runs: number;
  skipped: number;
  last_started_at: string | null;
  last_finished_at: string | null;
  last_ok: boolean | null;
  last_error: string | null;
}

interface Job {
  status: JobStatus;
  fn: () => Promise<unknown>;
  timer: NodeJS.Timeout | null;
  runAtStart: boolean;
  current: Promise<void> | null;
}

export class Scheduler {
  private readonly jobs = new Map<string, Job>();
  private started = false;
  private readonly log: Logger;
  private readonly now: () => Date;

  constructor(log: Logger, now: () => Date = () => new Date()) {
    this.log = log;
    this.now = now;
  }

  add(name: string, intervalMs: number, fn: () => Promise<unknown>, opts: { runAtStart?: boolean } = {}): void {
    if (this.jobs.has(name)) throw new Error(`duplicate job ${name}`);
    if (!(intervalMs > 0)) throw new Error(`job ${name}: interval must be positive`);
    this.jobs.set(name, {
      fn,
      timer: null,
      runAtStart: opts.runAtStart ?? false,
      current: null,
      status: {
        name,
        interval_ms: intervalMs,
        running: false,
        runs: 0,
        skipped: 0,
        last_started_at: null,
        last_finished_at: null,
        last_ok: null,
        last_error: null,
      },
    });
    if (this.started) this.arm(name);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (const name of this.jobs.keys()) this.arm(name);
  }

  private arm(name: string): void {
    const job = this.jobs.get(name);
    if (!job) return;
    job.timer = setInterval(() => void this.runNow(name), job.status.interval_ms);
    job.timer.unref();
    if (job.runAtStart) void this.runNow(name);
  }

  /** Runs a job immediately unless it is already running. Resolves when that run ends. */
  async runNow(name: string): Promise<void> {
    const job = this.jobs.get(name);
    if (!job) throw new Error(`unknown job ${name}`);
    if (job.current) {
      job.status.skipped += 1;
      return job.current;
    }
    job.status.running = true;
    job.status.last_started_at = this.now().toISOString();
    job.current = (async () => {
      try {
        await job.fn();
        job.status.last_ok = true;
        job.status.last_error = null;
      } catch (err) {
        job.status.last_ok = false;
        // Never an empty `error`: Node's network errors and AWS SDK errors can have an empty message.
        const fields = errorFields(err);
        job.status.last_error = fields.error;
        // Stubs fail on every tick; log those once instead of every 30 seconds.
        if (!(err instanceof NotImplementedError) || job.status.runs === 0) {
          this.log.warn(`job ${name} failed`, { ...fields });
        }
      } finally {
        job.status.runs += 1;
        job.status.running = false;
        job.status.last_finished_at = this.now().toISOString();
        job.current = null;
      }
    })();
    return job.current;
  }

  status(): JobStatus[] {
    return [...this.jobs.values()].map((j) => ({ ...j.status }));
  }

  /** Stops timers and waits for running jobs to finish. */
  async stop(): Promise<void> {
    this.started = false;
    const running: Promise<void>[] = [];
    for (const job of this.jobs.values()) {
      if (job.timer) clearInterval(job.timer);
      job.timer = null;
      if (job.current) running.push(job.current);
    }
    await Promise.all(running);
  }
}
