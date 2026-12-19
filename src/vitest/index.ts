/**
 * vitest.config.ts and test files both load this entry. It must not import
 * `vitest` or another optional peer at module load.
 */
export type {
  ApcaRow,
  ContrastOptions,
  ContrastPair,
  ContrastReport,
  ContrastRow,
  DisallowedPair,
} from "../theme/types";
export { assertContrast, checkContrast, reportApca } from "./contrast";
export {
  defineDesignKitTests,
  type DefineDesignKitTestsOptions,
} from "./define-tests";
export {
  assertStoryCoverage,
  checkStoryCoverage,
  type StoryCoverageOptions,
  type StoryCoverageReport,
} from "./story-coverage";
export {
  createStorybookTestProject,
  type StorybookTestProjectOptions,
} from "./storybook-project";
