import { randomUUID } from "node:crypto";
import type { Notification, ServerEvent } from "@devstation/contracts";

/** In-process fan-out for /api/events. */
export class EventBus {
  private readonly subs = new Set<(e: ServerEvent) => void>();

  subscribe(fn: (e: ServerEvent) => void): () => void {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  emit(e: ServerEvent): void {
    for (const fn of this.subs) fn(e);
  }

  notify(n: Omit<Notification, "id" | "at">): void {
    this.emit({ type: "notification", notification: { ...n, id: randomUUID(), at: new Date().toISOString() } });
  }
}
