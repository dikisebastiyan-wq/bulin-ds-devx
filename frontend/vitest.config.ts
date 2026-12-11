import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: the dev/build config polyfills
// Node builtins for the browser (vite-plugin-node-polyfills), but those
// proxies break Vitest's Node environment (e.g. `url` -> `punycode/`
// directory import). Tests run against the real Node stdlib instead.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
