/** In-memory adapters and deps for unit tests. Nothing here touches Postgres, GitHub or the real HOME. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfigSchema,
  type DevstationConfigInput,
  type ModuleDeps,
  type Notification,
  type ServerEvent,
} from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import type { GhClient, PrInfo, PrLookup } from "../../src/gh.ts";
import type { DatabaseInfo, PgAdmin } from "../../src/pg.ts";
import { managedIdent } from "../../src/pg.ts";
import type { PortProbe } from "../../src/ports.ts";
import type { BrokerQueue } from "../../src/queue.ts";
import { queueNamePrefix, queueNamespace } from "@devstation/contracts";

/** In-memory SQS broker: queue names only. */
export class FakeSqs implements BrokerQueue {
  readonly kind = "sqs";
  readonly queues = new Set<string>();
  readonly deleted: string[] = [];
  allocate(id: string): string {
    return queueNamespace(id);
  }
  listQueueNames(prefix = ""): Promise<string[]> {
    return Promise.resolve([...this.queues].filter((q) => q.startsWith(prefix)).toSorted());
  }
  deleteNamespace(ns: string): Promise<void> {
    for (const q of this.queues) {
      if (q.startsWith(queueNamePrefix(ns))) {
        this.queues.delete(q);
        this.deleted.push(q);
      }
    }
    return Promise.resolve();
  }
}

export class FakePg implements PgAdmin {
  readonly dbs = new Map<string, { is_template: boolean; allow_connections: boolean; from: string | null }>();
  readonly calls: string[] = [];
  failNext: { op: string; error: Error } | null = null;

  private check(op: string): void {
    this.calls.push(op);
    if (this.failNext !== null && op.startsWith(this.failNext.op)) {
      const e = this.failNext.error;
      this.failNext = null;
      throw e;
    }
  }

  databases(): Promise<DatabaseInfo[]> {
    return Promise.resolve([...this.dbs].map(([name, d]) => ({ name, is_template: d.is_template, allow_connections: d.allow_connections })).toSorted((a, b) => a.name.localeCompare(b.name)));
  }
  exists(name: string): Promise<boolean> {
    return Promise.resolve(this.dbs.has(name));
  }
  create(name: string, template: string | null): Promise<void> {
    managedIdent(name);
    this.check(`create ${name}`);
    if (this.dbs.has(name)) return Promise.reject(new Error(`database "${name}" already exists`));
    if (template !== null && !this.dbs.has(template)) return Promise.reject(new Error(`template "${template}" does not exist`));
    this.dbs.set(name, { is_template: false, allow_connections: true, from: template });
    return Promise.resolve();
  }
  drop(name: string): Promise<void> {
    managedIdent(name);
    this.check(`drop ${name}`);
    this.dbs.delete(name);
    return Promise.resolve();
  }
  rename(from: string, to: string): Promise<void> {
    this.check(`rename ${from}`);
    const d = this.dbs.get(from);
    if (d === undefined) return Promise.reject(new Error(`no ${from}`));
    this.dbs.delete(from);
    this.dbs.set(to, d);
    return Promise.resolve();
  }
  markTemplate(name: string): Promise<void> {
    const d = this.dbs.get(name);
    if (d === undefined) return Promise.reject(new Error(`no ${name}`));
    d.is_template = true;
    d.allow_connections = false;
    return Promise.resolve();
  }
  size(name: string): Promise<number | null> {
    return Promise.resolve(this.dbs.has(name) ? 8_000_000 : null);
  }
}

export class FakeGh implements GhClient {
  readonly prs = new Map<string, PrInfo>();
  available = true;
  pr(_repoRoot: string, branch: string): Promise<PrLookup> {
    if (!this.available) return Promise.resolve({ available: false, error: "gh: not authenticated" });
    return Promise.resolve({ available: true, pr: this.prs.get(branch) ?? null });
  }
  merged(branch: string, headSha: string, number = 7): void {
    this.prs.set(branch, { number, state: "merged", merged_at: "2026-12-17T00:00:00.000Z", head_sha: headSha });
  }
}

/** Nothing is listening anywhere, and every port is free unless listed. */
export function quietProbe(busy: ReadonlySet<number> = new Set()): PortProbe {
  return {
    isFree: (p) => Promise.resolve(!busy.has(p)),
    isListening: (p) => Promise.resolve(busy.has(p)),
    listenerCwd: () => Promise.resolve(null),
  };
}

export class TestClock {
  t: number;
  constructor(iso = "2026-12-17T12:00:00Z") {
    this.t = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.t);
  }
  advanceHours(h: number): void {
    this.t += h * 3_600_000;
  }
  advanceMinutes(m: number): void {
    this.t += m * 60_000;
  }
}

export interface TestDeps extends ModuleDeps {
  clock: TestClock;
  store: MemoryStore;
  notifications: Omit<Notification, "id" | "at">[];
  events: ServerEvent[];
}

export function tmpDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `devstation-wt-${prefix}-`)));
}

export function testDeps(stateDir: string, config: DevstationConfigInput = {}, clock = new TestClock()): TestDeps {
  const notifications: TestDeps["notifications"] = [];
  const events: ServerEvent[] = [];
  return {
    config: ConfigSchema.parse(config),
    stateDir,
    store: new MemoryStore(),
    clock,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notify: (n) => notifications.push(n),
    emit: (e) => events.push(e),
    notifications,
    events,
  };
}
