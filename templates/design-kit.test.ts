import { defineDesignKitTests } from "@devdogsuga/design-kit/vitest";

import { contrastPairs, disallowedPairs } from "./contrast";

defineDesignKitTests({
  rootDir: process.cwd(),
  cssFiles: ["src/styles/app.css"],
  pairs: contrastPairs,
  disallowed: disallowedPairs,
});
