import { defineConfig } from "vitest/config";

// Integration and milestone checks: may need Docker, Postgres, git. Run one track with
// `pnpm test:int packages/<track>`.
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.int.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
