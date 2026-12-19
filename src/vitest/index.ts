import type {
  ApcaRow,
  ContrastOptions,
  ContrastPair,
  ContrastReport,
  DisallowedPair,
} from "../theme/types";

export type {
  ApcaRow,
  ContrastOptions,
  ContrastPair,
  ContrastReport,
  ContrastRow,
  DisallowedPair,
} from "../theme/types";

export interface StoryCoverageOptions {
  /** App directory that holds design-kit.json. */
  rootDir: string;
  /** Overrides storyCoverage.exclude. */
  exclude?: string[];
}

export interface StoryCoverageReport {
  components: number;
  excluded: string[];
  failures: { file: string; rule: string; message: string }[];
}

export interface DefineDesignKitTestsOptions {
  rootDir: string;
  cssFiles: string[];
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  scopes?: Record<string, string[]>;
  exclude?: string[];
}

export interface StorybookTestProjectOptions {
  rootDir: string;
  configDir?: string;
  alias?: Record<string, string>;
  plugins?: unknown[];
}

export function checkContrast(_options: ContrastOptions): ContrastReport {
  throw new Error("checkContrast is not implemented yet.");
}

export function assertContrast(_options: ContrastOptions): ContrastReport {
  throw new Error("assertContrast is not implemented yet.");
}

export async function reportApca(
  _options: ContrastOptions,
): Promise<ApcaRow[]> {
  throw new Error("reportApca is not implemented yet.");
}

export function checkStoryCoverage(
  _options: StoryCoverageOptions,
): StoryCoverageReport {
  throw new Error("checkStoryCoverage is not implemented yet.");
}

export function assertStoryCoverage(
  _options: StoryCoverageOptions,
): StoryCoverageReport {
  throw new Error("assertStoryCoverage is not implemented yet.");
}

/** Registers standard contrast and story-coverage Vitest tests and emits a non-mutating update alert if kitVersion is stale. */
export function defineDesignKitTests(
  _options: DefineDesignKitTestsOptions,
): void {
  throw new Error("defineDesignKitTests is not implemented yet.");
}

/** Returns a ready-to-use Vitest test.projects entry for Storybook 11 browser tests (detects @tailwindcss/vite vs PostCSS automatically). */
export function createStorybookTestProject(
  _options: StorybookTestProjectOptions,
): Record<string, unknown> {
  throw new Error("createStorybookTestProject is not implemented yet.");
}
