/** devstationd entry point. launchd runs this at login (installed by the Ingest track's setup). */
import path from "node:path";
import { stateDir } from "./config.ts";
import { jsonLogger, startDaemon } from "./daemon.ts";

const log = jsonLogger();
const dir = stateDir();
try {
  const d = await startDaemon({ stateDir: dir, log, uiDir: path.resolve(import.meta.dirname, "../../ui/dist") });
  const shutdown = (sig: string): void => {
    log.info("devstationd stopping", { signal: sig });
    void d.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });
} catch (err) {
  log.error("devstationd failed to start", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
