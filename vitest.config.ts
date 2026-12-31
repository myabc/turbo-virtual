import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "playground/server/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // Of the package only. The unit tests run without a DOM, so what only the browser
      // tests reach counts as not covered here.
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.test-d.ts"],
      reporter: ["text"],
    },
  },
});
