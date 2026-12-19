import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist", ".yarn", "src/routeTree.gen.ts"]),
  tseslint.configs.recommended,
]);
