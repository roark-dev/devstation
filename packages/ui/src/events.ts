/**
 * The `/api/events` stream: an SSE frame parser (used by the desktop shell, which has no
 * EventSource), contract validation, and the pure state updates the UI applies.
 */
import { ServerEventSchema, type Overview, type ServerEvent, type ServiceCheck } from "@devstation/contracts";

/** Returns a feed function; calls `onData` with each event's data (multi-line data joined by "\n"). */
export function createSseParser(onData: (data: string) => void): (chunk: string) => void {
  let buf = "";
  let data: string[] = [];
  return (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line === "") {
        if (data.length > 0) onData(data.join("\n"));
        data = [];
      } else if (line.startsWith("data:")) {
        const v = line.slice(5);
        data.push(v.startsWith(" ") ? v.slice(1) : v);
      }
      // Comments (":") and other fields (event, id, retry) are ignored.
    }
  };
}

export function parseServerEvent(data: string): ServerEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const r = ServerEventSchema.safeParse(json);
  return r.success ? r.data : null;
}

/** Merges a `health` event's checks into the overview's pipeline panel. */
export function applyHealth(o: Overview, checks: readonly ServiceCheck[]): Overview {
  const byName = new Map(checks.map((c) => [c.name, c]));
  const merged = o.pipeline.checks.map((c) => byName.get(c.name) ?? c);
  for (const c of checks) if (!merged.some((m) => m.name === c.name)) merged.push(c);
  return { ...o, pipeline: { ...o.pipeline, checks: merged } };
}

export function failingChecks(checks: readonly ServiceCheck[]): ServiceCheck[] {
  return checks.filter((c) => !c.ok);
}
