import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/{unit,integration}/**/*.test.{ts,mts,cts,js,mjs,cjs}"],
    coverage: {
      provider: "v8",
      include: ["src/core/**/*.{ts,mts,cts,tsx}"],
      reporter: ["text", "html"],
      thresholds: { lines: 90 },
    },
  },
});
