import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import vinext from "vinext";
import { defineConfig } from "vite";

// No Tailwind plugin here. Tailwind runs through postcss.config.js.
export default defineConfig({
  plugins: [
    vinext(),
    cloudflare({
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
    }),
  ],
  resolve: {
    alias: [{ find: "~", replacement: resolve(import.meta.dirname, "src") }],
  },
});
