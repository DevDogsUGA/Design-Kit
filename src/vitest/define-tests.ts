import type * as Vitest from "vitest";
import { readKitDriftNotice } from "../core/version";
import type { ContrastPair, DisallowedPair } from "../theme/types";
import { assertContrast } from "./contrast";
import { assertStoryCoverage } from "./story-coverage";

export interface DefineDesignKitTestsOptions {
  rootDir: string;
  cssFiles: string[];
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  scopes?: Record<string, string[]>;
  exclude?: string[];
}

/** Registers standard contrast and story-coverage Vitest tests and emits a non-mutating update alert if kitVersion is stale. */
export function defineDesignKitTests(
  options: DefineDesignKitTestsOptions,
): void {
  const { rootDir, exclude, ...contrast } = options;
  const { test } = getVitest();

  const notice = readKitDriftNotice(rootDir);
  // Some Vitest reporters hide console output from tests that pass.
  if (notice) process.stderr.write(`${notice}\n`);

  test("Design-Kit color contrast", () => {
    assertContrast({ rootDir, ...contrast });
  });
  test("Design-Kit story coverage", () => {
    assertStoryCoverage({ rootDir, exclude });
  });
}

/**
 * Returns the API of the Vitest worker that runs the current file. This entry
 * cannot import `vitest`, because vitest.config.ts and other test runners load
 * it too. Vitest 4 and 5 set this global for `import.meta.vitest`.
 */
function getVitest(): typeof Vitest {
  const { __vitest_index__: vitest } = globalThis as {
    __vitest_index__?: typeof Vitest;
  };
  if (!vitest) {
    throw new Error(
      "defineDesignKitTests works only in a Vitest test file. In another test runner, call assertContrast and assertStoryCoverage from your own tests.",
    );
  }
  return vitest;
}
