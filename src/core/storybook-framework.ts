/** Which framework package Storybook uses in an app, from its files alone. */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { usesVite } from "../storybook/builder";
import { listPackages } from "./paths";

export const REACT_VITE = "@storybook/react-vite";

/** Packages of Storybook and of others that are a framework, and no addon. */
const FRAMEWORK_PACKAGE =
  /^@storybook\/(?!addon-|builder-)(?:angular|ember|nextjs|sveltekit|[\w-]+-(?:vite|webpack5))$|^storybook-framework-|^@[\w-]+\/(?:storybook-)?framework(?:-|$)|^storybook-(?!addon-)[\w-]+-(?:vite|rsbuild|webpack5)$/;

/** The same framework in the config of Storybook, also inside a call or `name`. */
const IN_CONFIG =
  /(?<![\w$.])["']?framework["']?\s*:\s*(?:\{\s*["']?name["']?\s*:\s*)?(?:[\w$.]+\(\s*)*["'`]([^"'`]+)["'`]/;

/**
 * The config of Storybook decides, then package.json. Null for an app without
 * Storybook. With several packages, the one for React and Vite wins, because
 * `/storybook` loads it.
 */
export function findStorybookFramework(appDir: string): string | null {
  const text = readMain(appDir);
  if (text !== null) {
    const named = IN_CONFIG.exec(text)?.[1];
    if (named) return named.replace(/\/package\.json$/, "");
    if (/["']@devdogsuga\/design-kit\/storybook["']/.test(text))
      return REACT_VITE;
  }
  const found = Object.keys(listPackages(appDir)).filter((name) =>
    FRAMEWORK_PACKAGE.test(name),
  );
  return found.includes(REACT_VITE) ? REACT_VITE : (found[0] ?? null);
}

/** The config file without the lines that are only a comment. */
function readMain(appDir: string): string | null {
  for (const extension of ["ts", "mts", "cts", "tsx", "js", "mjs", "cjs"]) {
    const file = join(appDir, ".storybook", `main.${extension}`);
    if (existsSync(file))
      return readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*).*$/gm, "");
  }
  return null;
}

/**
 * The Vite config that `createStorybookTestProject` extends. Storybook takes the
 * plugins of the app from that file, and only the app knows which plugin its
 * framework needs, such as the one for `.vue` files. Null for React, where the
 * story tests load the plugins themselves.
 */
export function findExtendedViteConfig(appDir: string): string | null {
  const framework = findStorybookFramework(appDir);
  if (framework === null || framework === REACT_VITE) return null;
  const name = readdirSync(appDir).find((file) =>
    /^vite\.config\.[cm]?[jt]s$/.test(file),
  );
  return name === undefined ? null : join(appDir, name);
}

/** Without Vite, Storybook cannot run the story tests. */
export function storybookUsesVite(appDir: string, framework: string): boolean {
  return usesVite(
    {
      fs: { existsSync, readFileSync, realpathSync },
      path: { dirname, join, resolve },
    },
    appDir,
    framework,
  );
}
