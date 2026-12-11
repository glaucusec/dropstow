import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@revsoliq/contracts": resolve(process.cwd(), "packages/contracts/src/index.ts"),
      "@revsoliq/email": resolve(process.cwd(), "packages/email/src/index.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
