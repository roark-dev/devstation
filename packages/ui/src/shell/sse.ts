/** A minimal SSE client over fetch for the Electron main process (no EventSource there). */
import type { ServerEvent } from "@devstation/contracts";
import { createSseParser, parseServerEvent } from "../events.ts";

export interface SubscribeOptions {
  fetch?: (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;
  /** Delay before reconnecting after the stream ends or fails. */
  retryMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

/** Streams contract events from `url`, reconnecting until the returned function is called. */
export function subscribeEvents(url: string, onEvent: (e: ServerEvent) => void, opts: SubscribeOptions = {}): () => void {
  const doFetch = opts.fetch ?? ((u, init) => fetch(u, init));
  const retryMs = opts.retryMs ?? 3000;
  const ac = new AbortController();

  const run = async (): Promise<void> => {
    while (!ac.signal.aborted) {
      try {
        const res = await doFetch(url, { signal: ac.signal, headers: { accept: "text/event-stream" } });
        if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`);
        const feed = createSseParser((data) => {
          const e = parseServerEvent(data);
          if (e !== null) onEvent(e);
        });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          feed(decoder.decode(value, { stream: true }));
        }
      } catch {
        // Dropped, refused or aborted: retry below unless stopped.
      }
      await sleep(retryMs, ac.signal);
    }
  };
  void run();
  return () => {
    ac.abort();
  };
}
