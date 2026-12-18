/** Reads the daemon's `/api/events` stream as a browser's EventSource would, collecting every event. */
import { ServerEventSchema, type ServerEvent } from "@devstation/contracts";

export interface EventLog {
  events: ServerEvent[];
  close(): void;
}

export async function collectEvents(baseUrl: string): Promise<EventLog> {
  const ctrl = new AbortController();
  const res = await fetch(`${baseUrl}/api/events`, { signal: ctrl.signal });
  const body = res.body;
  if (body === null) throw new Error("no event stream");
  const events: ServerEvent[] = [];
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += value;
        let i = buf.indexOf("\n\n");
        while (i >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = frame
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => l.slice(6))
            .join("\n");
          if (data !== "") events.push(ServerEventSchema.parse(JSON.parse(data)));
          i = buf.indexOf("\n\n");
        }
      }
    } catch {
      // aborted
    }
  })();
  return {
    events,
    close: () => {
      ctrl.abort();
    },
  };
}
