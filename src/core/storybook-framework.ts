/** Which framework package Storybook uses in an app, from its files alone. */
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ts as TypeScript } from "ts-morph";
import { usesVite } from "../storybook/builder";
import { listPackages } from "./paths";
import { loadTs, moduleSpecifiers, parseSource } from "./stories";

export const REACT_VITE = "@storybook/react-vite";

/** Packages of Storybook and of others that are a framework, and no addon. */
const FRAMEWORK_PACKAGE =
  /^@storybook\/(?!addon-|builder-)(?:angular|ember|nextjs|sveltekit|[\w-]+-(?:vite|webpack5))$|^storybook-framework-|^@[\w-]+\/(?:storybook-)?framework(?:-|$)|^storybook-(?!addon-)[\w-]+-(?:vite|rsbuild|webpack5)$/;

/**
 * The config of Storybook decides, then package.json. Null for an app without
 * Storybook. With several packages, the one for React and Vite wins, because
 * `/storybook` loads it.
 */
export function findStorybookFramework(appDir: string): string | null {
  const text = readMain(appDir);
  if (text !== null) {
    const named = frameworkInConfig(text);
    if (named) return named.replace(/\/package\.json$/, "");
    if (
      moduleSpecifiers(text, "main.ts").some(
        ({ text: specifier }) =>
          specifier === "@devdogsuga/design-kit/storybook",
      )
    )
      return REACT_VITE;
  }
  const found = Object.keys(listPackages(appDir)).filter((name) =>
    FRAMEWORK_PACKAGE.test(name),
  );
  return found.includes(REACT_VITE) ? REACT_VITE : (found[0] ?? null);
}

/** Reads the framework property without evaluating the Storybook config. */
function frameworkInConfig(text: string): string | undefined {
  const ts = loadTs();
  const source = parseSource(ts, text, "main.ts");
  function readName(value: TypeScript.Expression): string | undefined {
    if (ts.isStringLiteralLike(value)) return value.text;
    if (ts.isCallExpression(value)) {
      const [argument] = value.arguments;
      if (argument) return readName(argument);
    }
    return undefined;
  }
  function visit(node: TypeScript.Node): string | undefined {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text === "framework"
    ) {
      const value = node.initializer;
      if (!ts.isObjectLiteralExpression(value)) return readName(value);
      for (const property of [...value.properties].reverse()) {
        if (
          ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) ||
            ts.isStringLiteralLike(property.name)) &&
          property.name.text === "name"
        )
          return readName(property.initializer);
      }
    }
    return ts.forEachChild(node, visit);
  }
  return visit(source);
}

/** Reads the first Storybook main file in extension order. */
function readMain(appDir: string): string | null {
  for (const extension of ["ts", "mts", "cts", "tsx", "js", "mjs", "cjs"]) {
    const file = join(appDir, ".storybook", `main.${extension}`);
    if (statSync(file, { throwIfNoEntry: false })?.isFile())
      return readFileSync(file, "utf8");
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
