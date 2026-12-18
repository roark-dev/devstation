import { defineConfig } from "vitest/config";

// Unit tests: fast, no Docker, no network. Integration checks live in *.int.test.ts.
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/*.int.test.ts"],
  },
});
