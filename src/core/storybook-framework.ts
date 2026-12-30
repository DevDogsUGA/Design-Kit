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
  const constants = new Map<string, TypeScript.Expression>();
  for (const statement of source.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)
    )
      continue;
    for (const entry of statement.declarationList.declarations)
      if (ts.isIdentifier(entry.name) && entry.initializer)
        constants.set(entry.name.text, entry.initializer);
  }

  function valueOf(
    value: TypeScript.Expression,
    seen = new Set<string>(),
  ): TypeScript.Expression {
    for (;;) {
      if (
        ts.isAsExpression(value) ||
        ts.isTypeAssertionExpression(value) ||
        ts.isSatisfiesExpression(value) ||
        ts.isParenthesizedExpression(value) ||
        ts.isNonNullExpression(value)
      ) {
        value = value.expression;
      } else if (ts.isIdentifier(value)) {
        const next = constants.get(value.text);
        if (!next || seen.has(value.text)) return value;
        seen.add(value.text);
        value = next;
      } else {
        return value;
      }
    }
  }

  function readName(value: TypeScript.Expression): string | undefined {
    const unwrapped = valueOf(value);
    if (ts.isStringLiteralLike(unwrapped)) return unwrapped.text;
    if (ts.isCallExpression(unwrapped)) {
      // Such as `dirname(require.resolve(join("@acme/storybook", "package.json")))`.
      const [argument] = unwrapped.arguments;
      if (argument) return readName(argument);
    }
    return undefined;
  }

  function field(
    value: TypeScript.Expression,
    key: string,
    seen = new Set<TypeScript.Node>(),
  ): TypeScript.Expression | undefined {
    const object = valueOf(value);
    if (!ts.isObjectLiteralExpression(object) || seen.has(object))
      return undefined;
    seen.add(object);
    for (const property of [...object.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const child = field(property.expression, key, seen);
        if (child) return child;
      } else if (
        (ts.isPropertyAssignment(property) ||
          ts.isShorthandPropertyAssignment(property)) &&
        (ts.isIdentifier(property.name) ||
          ts.isStringLiteralLike(property.name)) &&
        property.name.text === key
      ) {
        return ts.isPropertyAssignment(property)
          ? property.initializer
          : property.name;
      }
    }
    return undefined;
  }

  for (const statement of [...source.statements].reverse()) {
    let config: TypeScript.Expression;
    if (ts.isExportAssignment(statement))
      config = valueOf(statement.expression);
    else if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression)
    ) {
      const { left, right, operatorToken } = statement.expression;
      if (
        operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
        !ts.isPropertyAccessExpression(left) ||
        !ts.isIdentifier(left.expression) ||
        !(
          (left.expression.text === "module" && left.name.text === "exports") ||
          (left.expression.text === "exports" && left.name.text === "default")
        )
      )
        continue;
      config = valueOf(right);
    } else continue;

    // Such as `defineMain({ ... })`, or a function of the app around it.
    while (ts.isCallExpression(config)) {
      const [options] = config.arguments;
      if (!options) return undefined;
      config = valueOf(options);
    }
    const framework = field(config, "framework");
    if (!framework) return undefined;
    const name = field(framework, "name") ?? framework;
    return readName(name);
  }
  return undefined;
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
