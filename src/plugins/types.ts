/**
 * What the kit knows about one framework. This file has only types.
 *
 * A plugin runs in Node. What a preview page, ESLint or Vitest needs goes into
 * other files. The gate loads no plugin, so what reads the imports of a source
 * file is in `src/core/` and is chosen by the type of the file.
 */
import type { Diagnostic } from "../core/cli-types";

/** Everything but `name` and `detect` is optional. */
export interface FrameworkPlugin {
  /** As in `framework` of design-kit.json. */
  name: string;
  /** Reads the folder of the app. An app can have no package.json. */
  detect: (appDir: string) => boolean;
  /** The folder of the routes in a new design-kit.json. */
  routes?: string;
  /** `rsc` in a new components.json. Default: false. */
  rsc?: boolean;
  pages?: PagePlugin;
  /** A check for `doctor`. Null when there is nothing to report. */
  check?: (storybook: StorybookMain) => Diagnostic | null;
}

export interface PagePlugin {
  /** The pages of the router, in any order. `folder` is relative to the app. */
  read: (appDir: string, folder: string) => FoundPage[];
  /** True for a router that opens "/About" for the route "/about". */
  ignoresCase: boolean;
}

export interface FoundPage {
  /** As the router writes it, such as "/events/$id" or "/events/[id]". */
  route: string;
  /**
   * Relative to the app. The page's file, then the layouts around it, from the
   * inner one outward.
   */
  files: [string, ...string[]];
}

/** The config file of Storybook. */
export interface StorybookMain {
  /** Relative to the app. Null without such a file. */
  file: string | null;
  text: string;
}
