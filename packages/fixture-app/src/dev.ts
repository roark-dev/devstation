/** Starts every service in the manifest with its own OTEL_SERVICE_NAME; stops them together. */
import { spawn } from "node:child_process";
import path from "node:path";

const services = ["api", "worker"] as const;
const children = services.map((s) =>
  spawn(process.execPath, [path.join(import.meta.dirname, `${s}.ts`)], {
    stdio: "inherit",
    env: { ...process.env, OTEL_SERVICE_NAME: s },
  }),
);
const stop = (): void => {
  for (const c of children) c.kill("SIGTERM");
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
for (const c of children) c.on("exit", (code) => { if (code !== 0 && code !== null) stop(); });
