import type { Linter } from "eslint";
import type { DesignKitPaths } from "../core/config";

export type { DesignKitPaths };

export interface DesignKitEslintOptions {
  /** Absolute app directory. Pass import.meta.dirname. */
  rootDir: string;
  /** Overrides values from design-kit.json. */
  paths?: Partial<DesignKitPaths>;
  /** Classes that callers may pass to a base component. Default: ["layout"]. */
  restyleAllow?: string[];
  /** Per-component exceptions, passed to shadcn/no-restyle. */
  restyleContracts?: {
    pattern: string;
    allow?: string[];
    deny?: string[];
    message?: string;
  }[];
  /** Set false when the project already registers eslint-plugin-storybook. Default: true. */
  storybook?: boolean;
}

export function designKit(_options: DesignKitEslintOptions): Linter.Config[] {
  throw new Error("designKit is not implemented yet.");
}

export default designKit;
