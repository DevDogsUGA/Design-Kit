import { defineDesignKitTests } from "@devdogsuga/design-kit/vitest";
import { test } from "vitest";

import { contrastPairs, disallowedPairs } from "./contrast";

defineDesignKitTests({
  test,
  rootDir: process.cwd(),
  cssFiles: ["src/styles/app.css"],
  pairs: contrastPairs,
  disallowed: disallowedPairs,
});
