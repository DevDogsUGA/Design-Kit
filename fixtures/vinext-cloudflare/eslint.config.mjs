import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist", ".next", ".vinext", ".wrangler"]),
  tseslint.configs.recommended,
]);
