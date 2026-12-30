/** The frameworks that the kit has a plugin for. The gate must not load this. */
import type { FrameworkPlugin } from "./types";
import { vinextPlugin } from "./vinext";
import { vitePlugin } from "./vite";

/** A vinext app also depends on Vite, so vinext comes first. */
const PLUGINS: readonly FrameworkPlugin[] = [vinextPlugin, vitePlugin];

/** Null for an app that no plugin knows. */
export function detectFramework(appDir: string): string | null {
  return PLUGINS.find(({ detect }) => detect(appDir))?.name ?? null;
}

/** The plugin for `framework` in design-kit.json. Null when there is none. */
export function findPlugin(
  framework: string | undefined,
): FrameworkPlugin | null {
  return PLUGINS.find(({ name }) => name === framework) ?? null;
}
