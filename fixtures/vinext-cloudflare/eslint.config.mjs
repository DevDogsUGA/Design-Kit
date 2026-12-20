import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist", "storybook-static", ".next", ".vinext", ".wrangler"]),
  tseslint.configs.recommended,
]);
