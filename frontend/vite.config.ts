import { nodePolyfills } from "vite-plugin-node-polyfills";
import { defineConfig } from "vite";

export default defineConfig({
  // @meshsdk/core uses Node builtins (crypto, stream, Buffer, ...) that
  // browsers do not provide; polyfill them. Without this, Vite externalizes
  // those modules and the bundle fails to build / run.
  plugins: [nodePolyfills()],
  server: {
    port: 5173,
    host: "127.0.0.1",
  },
  preview: {
    port: 5173,
    host: "127.0.0.1",
  },
  build: {
    outDir: "dist",
    target: "es2022",
  },
});
