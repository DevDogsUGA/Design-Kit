import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
} from "node:path";
import picomatch from "picomatch";
import type * as TsMorph from "ts-morph";
import { findImportedFile, loadTs, parseSource, toPosixPath } from "./stories";

type Node = TsMorph.ts.Node;
type SourceFile = TsMorph.ts.SourceFile;
type FunctionNode =
  | TsMorph.ts.ArrowFunction
  | TsMorph.ts.FunctionExpression
  | TsMorph.ts.FunctionDeclaration
  | TsMorph.ts.MethodDeclaration;

/** An export of a package. `name` is `*` for the whole module. */
interface PackageExport {
  from: string;
  name: string;
}

/** Every export of a local file, such as `kit` in `import * as kit`. */
interface LocalModule {
  file: string;
}

/** What an expression evaluates to, as far as the source code shows it. */
type Value = Node | PackageExport | LocalModule;

interface Property {
  /** More than one when only running the config would show which applies. */
  values: Value[];
  /** True when every possible value of the object has the property. */
  isCertain: boolean;
}

const ADDON = "@storybook/addon-vitest";
const VITEST_PLUGIN = `${ADDON}/vitest-plugin`;
const VITEST_CONFIGS = ["vitest.config", "vite.config"].flatMap((name) =>
  ["ts", "mts", "cts", "js", "mjs", "cjs"].map((type) => `${name}.${type}`),
);
/** Vitest accepts only these names for the config file of a project. */
const PROJECT_CONFIG = /^vite(st)?(\.[\w-]+)?\.config\./;
/** Stops the search in a config whose values refer to each other many times. */
const MAX_STEPS = 20_000;

/** The file that Vitest loads from a folder. It ignores all the other files. */
function vitestConfigIn(folder: string): string | null {
  const name = VITEST_CONFIGS.find((file) => existsSync(join(folder, file)));
  return name === undefined ? null : join(folder, name);
}

/**
 * Finds the Vitest config that the addon uses. `folders` starts with the app and
 * ends with the Git root. Like the addon, this takes the first folder whose
 * config mentions the addon, or else the first folder that has a config.
 */
export function findVitestConfig(folders: readonly string[]): string | null {
  const names = ["mts", "mjs", "cts", "cjs", "ts", "tsx", "js", "jsx"].flatMap(
    (type) => [`vitest.config.${type}`, `vite.config.${type}`],
  );
  let first: string | undefined;
  for (const index of folders.keys()) {
    for (const name of names) {
      const folder = folders
        .slice(index)
        .find((candidate) => existsSync(join(candidate, name)));
      if (folder === undefined) continue;
      first ??= folder;
      const text = readFileSync(join(folder, name), "utf8");
      if (text.includes("storybookTest") || text.includes(ADDON)) {
        return vitestConfigIn(folder);
      }
    }
  }
  return first === undefined ? null : vitestConfigIn(first);
}

/** Reports whether .storybook/main.* lists the Vitest addon in `addons`. */
export function registersVitestAddon(file: string): boolean {
  return new ConfigReader().registersAddon(file);
}

/**
 * Reports whether a Vitest config runs the story tests, either as one of its
 * `test.projects` or through its own `plugins`.
 */
export function registersStoryProject(file: string): boolean {
  return new ConfigReader().registersProject(file);
}

/** What a config says about CSS. Null stands for what only running it shows. */
export interface CssSetup {
  /** True when a plugin loads Tailwind CSS. */
  tailwind: boolean | null;
  /** Keys of `css` that change how a page looks, such as `preprocessorOptions`. */
  options: string[] | null;
}

/** The CSS setup of a Vite config, which Storybook reads. */
export function readViteCss(file: string): CssSetup {
  return new ConfigReader().viteCss(file);
}

/**
 * The CSS setup of the story tests in a Vitest config, from their project or
 * from a config that runs them itself. Null when this finds neither.
 * `hasTailwind` says whether `createStorybookTestProject` loads Tailwind CSS in
 * this app.
 */
export function readStoryTestCss(
  file: string,
  hasTailwind: boolean | null,
): CssSetup | null {
  return new ConfigReader().storyTestCss(file, hasTailwind);
}

/** These keys do not change how a page looks. */
const OTHER_CSS_OPTIONS = ["devSourcemap", "preprocessorMaxWorkers"];

/**
 * Packages whose Vite plugins do not load Tailwind CSS. A plugin of any other
 * package may be a preset that does.
 */
const OTHER_PLUGINS =
  /^(@vitejs\/|@storybook\/addon-vitest\/|@cloudflare\/vite-plugin$|@tanstack\/|@rolldown\/|@sentry\/|@mdx-js\/|vinext$|vite-tsconfig-paths$|vite-plugin-(pwa|svgr)$)/;

/** The answer that all of them give, or null when they differ. */
function sameAnswer(answers: readonly (boolean | null)[]): boolean | null {
  const [first = null] = answers;
  return answers.every((answer) => answer === first) ? first : null;
}

/** True when one of them is true, and null when only an unknown one could be. */
function anyAnswer(answers: readonly (boolean | null)[]): boolean | null {
  if (answers.includes(true)) return true;
  return answers.includes(null) ? null : false;
}

function joinCss(parts: readonly CssSetup[]): CssSetup {
  const options = parts.map((part) => part.options);
  return {
    tailwind: anyAnswer(parts.map(({ tailwind }) => tailwind)),
    options: options.every((keys) => keys !== null)
      ? [...new Set(options.flat())]
      : null,
  };
}

/**
 * Reads config files without running them. It follows variables, function
 * calls, and imports of local files to the values that they hold.
 */
class ConfigReader {
  readonly #ts = loadTs();
  readonly #files = new Map<string, SourceFile | null>();
  /** Arguments of the latest call of each local function. */
  readonly #arguments = new Map<Node, Value | undefined>();
  /** Keys of the steps in progress, which stop a circular reference. */
  readonly #active = new Map<string, Set<unknown>>();
  #steps = 0;

  registersAddon(file: string): boolean {
    return this.#exported(file, "default").some((config) =>
      this.#property(config, "addons").values.some((addons) =>
        this.#someItem(
          addons,
          (item) => this.#isAddon(item),
          // Such as getAbsolutePath("@storybook/addon-vitest").
          (call) => this.#isAddon(call),
        ),
      ),
    );
  }

  registersProject(file: string, isProjectFile = false): boolean {
    return this.#once("project", file, false, () =>
      this.#exported(file, "default").some((config) => {
        const isOwnProject = () =>
          this.#hasStoryPlugin(config) ||
          (isProjectFile && this.#isNamedStorybook(config));

        const test = this.#property(config, "test");
        const projects = test.values
          .flatMap((value) => this.#valuesOf(value))
          .map((value) => this.#property(value, "projects"));
        const entries = projects.flatMap(({ values }) => values);
        const paths: string[] = [];
        const hasInlineProject = entries.some((entry) =>
          this.#someItem(entry, (item) => {
            const path = this.#text(item);
            if (path !== null) paths.push(path);
            return path === null && this.#isInlineProject(item, config, file);
          }),
        );
        if (hasInlineProject) return true;

        const root = this.#property(config, "root").values.at(-1);
        const folder = resolve(
          dirname(file),
          (root && this.#text(root)) ?? ".",
        );
        if (
          findProjectFiles(paths, folder).some((path) =>
            path === file ? isOwnProject() : this.registersProject(path, true),
          )
        ) {
          return true;
        }
        // Vitest runs the config itself only when it lists no projects.
        const hasProjects =
          test.isCertain &&
          projects.length > 0 &&
          projects.every(({ isCertain }) => isCertain);
        return !hasProjects && isOwnProject();
      }),
    );
  }

  viteCss(file: string): CssSetup {
    return this.#sameCss(this.#exported(file, "default"));
  }

  storyTestCss(file: string, hasTailwind: boolean | null): CssSetup | null {
    const configs = this.#exported(file, "default");
    const projects: Node[] = [];
    for (const config of configs) {
      for (const test of this.#property(config, "test").values) {
        for (const value of this.#valuesOf(test)) {
          for (const list of this.#property(value, "projects").values) {
            this.#someItem(list, (item) => {
              if (isNode(item) && this.#hasStoryPlugin(item))
                projects.push(item);
              return false;
            });
          }
        }
      }
    }
    // Storybook may read the same file, and then both load the same plugins. So
    // this does not say whether `createStorybookTestProject` loads Tailwind CSS.
    if (
      configs.length > 0 &&
      configs.every((config) => this.#runsAlone(config))
    )
      return this.#sameCss(configs, null);

    // Several projects can test different stories.
    const [project] = projects;
    if (!project || projects.length > 1) return null;
    if (this.#isKitProject(project))
      return { tailwind: hasTailwind, options: [] };

    const own = this.#cssOf(project, hasTailwind);
    const values = this.#property(project, "extends").values.flatMap((value) =>
      this.#valuesOf(value),
    );
    const [value] = values;
    const { SyntaxKind } = this.#ts;
    if (value && values.length === 1 && isNode(value)) {
      if (value.kind === SyntaxKind.FalseKeyword) return own;
      if (value.kind === SyntaxKind.TrueKeyword)
        return joinCss([own, this.#sameCss(configs)]);
      const path = this.#text(value);
      if (path !== null)
        return joinCss([own, this.viteCss(resolve(dirname(file), path))]);
    }
    // The default of `extends` changed in Vitest 5. `createStorybookTestProject`
    // sets it to false.
    const isSpread =
      values.length === 0 &&
      this.#ts.isObjectLiteralExpression(project) &&
      project.properties.some(
        (property) =>
          this.#ts.isSpreadAssignment(property) &&
          this.#valuesOf(property.expression).some((spread) =>
            this.#isKitProject(spread),
          ),
      );
    return isSpread ? own : null;
  }

  /**
   * Reports whether a config runs the story tests through its own `plugins`.
   * False when its `test` has projects, or could have some that this cannot see.
   */
  #runsAlone(config: Value): boolean {
    const ts = this.#ts;
    return (
      this.#hasStoryPlugin(config) &&
      this.#property(config, "test").values.every((test) => {
        const values = this.#valuesOf(test);
        return (
          values.length > 0 &&
          values.every(
            (value) =>
              this.#isKitProject(value) ||
              (isNode(value) &&
                ts.isObjectLiteralExpression(value) &&
                value.properties.every((property) => {
                  const key = this.#nameOf(property.name);
                  return key !== null && key !== "projects";
                })),
          )
        );
      })
    );
  }

  #isKitProject(value: Value): boolean {
    return this.#calls(value, "createStorybookTestProject");
  }

  /** The setup of a config that has one form for each value. */
  #sameCss(
    configs: readonly Value[],
    hasTailwind: boolean | null = false,
  ): CssSetup {
    const setups = configs.map((config) => this.#cssOf(config, hasTailwind));
    const keys = setups.map(({ options }) => options?.toSorted().join());
    return {
      tailwind: sameAnswer(setups.map(({ tailwind }) => tailwind)),
      options: new Set(keys).size === 1 ? (setups[0]?.options ?? null) : null,
    };
  }

  #cssOf(config: Value, hasTailwind: boolean | null): CssSetup {
    const ts = this.#ts;
    const unknown: CssSetup = { tailwind: null, options: null };
    if (!isNode(config)) return unknown;
    return this.#once("css", config, unknown, () => {
      if (this.#isFunction(config)) {
        const returned = this.#returned(config, []).flatMap((value) =>
          this.#valuesOf(value),
        );
        return this.#sameCss(returned, hasTailwind);
      }
      if (ts.isCallExpression(config)) {
        if (this.#isKitProject(config))
          return { tailwind: hasTailwind, options: [] };
        // Another function can add plugins that its arguments do not show.
        const isKnown = ["defineConfig", "defineProject", "mergeConfig"].some(
          (name) => this.#calls(config, name),
        );
        if (!isKnown) return unknown;
        return joinCss(
          config.arguments
            .filter((argument) => !this.#isBoolean(argument))
            .map((argument) =>
              this.#sameCss(this.#valuesOf(argument), hasTailwind),
            ),
        );
      }
      if (!ts.isObjectLiteralExpression(config)) return unknown;
      let setup: CssSetup = { tailwind: false, options: [] };
      for (const property of config.properties) {
        if (ts.isSpreadAssignment(property)) {
          const values = this.#valuesOf(property.expression);
          setup = joinCss([setup, this.#sameCss(values, hasTailwind)]);
          continue;
        }
        const key = this.#nameOf(property.name);
        if (key === null) return unknown;
        if (key !== "plugins" && key !== "css") continue;
        const value = ts.isPropertyAssignment(property)
          ? property.initializer
          : ts.isShorthandPropertyAssignment(property)
            ? property.name
            : null;
        if (value === null) return unknown;
        // A later key replaces the one of a spread.
        if (key === "plugins") setup.tailwind = this.#loadsTailwind(value);
        else setup.options = this.#cssOptions(value);
      }
      return setup;
    });
  }

  /** The third argument of `mergeConfig`. */
  #isBoolean(node: Node): boolean {
    const { SyntaxKind } = this.#ts;
    return (
      node.kind === SyntaxKind.TrueKeyword ||
      node.kind === SyntaxKind.FalseKeyword
    );
  }

  #cssOptions(value: Node): string[] | null {
    const ts = this.#ts;
    const values = this.#valuesOf(value);
    const [node] = values;
    if (!node || values.length > 1 || !isNode(node)) return null;
    if (!ts.isObjectLiteralExpression(node)) return null;
    const keys = node.properties.map((property) =>
      ts.isSpreadAssignment(property) ? null : this.#nameOf(property.name),
    );
    const known = keys.filter((key) => key !== null);
    if (known.length < keys.length) return null;
    return known.filter((key) => !OTHER_CSS_OPTIONS.includes(key));
  }

  /** Reports whether a plugin, or a list of them, loads Tailwind CSS. */
  #loadsTailwind(value: Node): boolean | null {
    const ts = this.#ts;
    return this.#once("tailwind", value, null, () =>
      sameAnswer(
        this.#valuesOf(value).map((plugin): boolean | null => {
          // An imported value that is no call. Few packages have one.
          if (!isNode(plugin)) return null;
          if (ts.isArrayLiteralExpression(plugin)) {
            return anyAnswer(
              plugin.elements.map((element) =>
                this.#loadsTailwind(
                  ts.isSpreadElement(element) ? element.expression : element,
                ),
              ),
            );
          }
          if (ts.isCallExpression(plugin)) return this.#isTailwindCall(plugin);
          const isNothing =
            this.#isBoolean(plugin) ||
            plugin.kind === ts.SyntaxKind.NullKeyword ||
            // This is `a && plugin()` while `a` is false.
            ts.isBinaryExpression(plugin) ||
            ts.isObjectLiteralExpression(plugin);
          return isNothing ? false : null;
        }),
      ),
    );
  }

  #isTailwindCall(call: TsMorph.ts.CallExpression): boolean | null {
    const { expression } = call;
    if (
      this.#ts.isPropertyAccessExpression(expression) &&
      expression.name.text === "filter"
    ) {
      return this.#loadsTailwind(expression.expression);
    }
    return sameAnswer(
      this.#valuesOf(expression).map((callee) => {
        if (isNode(callee) || !("from" in callee)) return null;
        if (/tailwind/i.test(callee.from)) return true;
        return OTHER_PLUGINS.test(callee.from) ? false : null;
      }),
    );
  }

  /** Vitest ignores `test.projects` in an inline project. */
  #isInlineProject(project: Value, parent: Value, file: string): boolean {
    if (this.#hasStoryPlugin(project) || this.#isNamedStorybook(project)) {
      return true;
    }
    // `extends` adds the plugins of this config, or of another config file.
    return this.#property(project, "extends").values.some((value) => {
      const path = this.#text(value);
      if (path !== null) {
        return this.#exported(resolve(dirname(file), path), "default").some(
          (config) => this.#hasStoryPlugin(config),
        );
      }
      return (
        this.#valuesOf(value).some(
          (current) =>
            isNode(current) && current.kind === this.#ts.SyntaxKind.TrueKeyword,
        ) && this.#hasStoryPlugin(parent)
      );
    });
  }

  #hasStoryPlugin(config: Value): boolean {
    return this.#property(config, "plugins").values.some((plugins) =>
      this.#someItem(
        plugins,
        (item) =>
          this.#calls(item, "storybookTest", VITEST_PLUGIN) ||
          this.#calls(item, "createStorybookTestProject"),
      ),
    );
  }

  /** Such as `{ test: { name: "storybook" } }`. */
  #isNamedStorybook(config: Value): boolean {
    const read = (values: readonly Value[], key: string) =>
      values
        .flatMap((value) => this.#valuesOf(value))
        .flatMap((value) => this.#property(value, key).values);
    const names = read(this.#property(config, "test").values, "name");
    return [...names, ...read(names, "label")].some(
      (name) => this.#text(name) === "storybook",
    );
  }

  #isAddon(item: Value): boolean {
    const name = this.#text(item);
    if (name !== null) return name === ADDON;
    if (!isNode(item)) return false;
    if (this.#calls(item, "createStorybookMain")) return true;
    if (this.#ts.isCallExpression(item)) {
      // Such as dirname(require.resolve("@storybook/addon-vitest/package.json")).
      return item.arguments.some((argument) =>
        this.#valuesOf(argument).some(
          (value) =>
            this.#text(value) === `${ADDON}/package.json` ||
            (isNode(value) &&
              !this.#ts.isObjectLiteralExpression(value) &&
              this.#isAddon(value)),
        ),
      );
    }
    return this.#property(item, "name").values.some((value) =>
      this.#valuesOf(value).some((current) => this.#isAddon(current)),
    );
  }

  /**
   * Reports whether a value is a call of a package function with this name.
   * `defaultFrom` is the package whose default export is the same function.
   */
  #calls(value: Value, name: string, defaultFrom?: string): boolean {
    const ts = this.#ts;
    if (!isNode(value) || !ts.isCallExpression(value)) return false;
    return this.#valuesOf(value.expression).some((callee) => {
      if (!isNode(callee)) {
        return (
          "from" in callee &&
          (callee.name === name ||
            (callee.name === "default" && callee.from === defaultFrom))
        );
      }
      return ts.isPropertyAccessExpression(callee)
        ? callee.name.text === name
        : ts.isIdentifier(callee) && callee.text === name;
    });
  }

  /**
   * Runs `test` on each item of an array, through spreads and array methods.
   * `testCall` also gets each call before this reads what the function returns.
   */
  #someItem(
    list: Value,
    test: (item: Value) => boolean,
    testCall?: (call: Node) => boolean,
  ): boolean {
    const ts = this.#ts;
    const some = (item: Value) => this.#someItem(item, test, testCall);
    return this.#valuesOf(list).some((value) => {
      if (isNode(value) && ts.isArrayLiteralExpression(value)) {
        return this.#once("items", value, false, () =>
          value.elements.some(
            (element) =>
              some(
                ts.isSpreadElement(element) ? element.expression : element,
              ) ||
              (testCall !== undefined &&
                ts.isCallExpression(element) &&
                testCall(element)),
          ),
        );
      }
      if (
        !isNode(value) ||
        !ts.isCallExpression(value) ||
        !ts.isPropertyAccessExpression(value.expression)
      ) {
        return test(value);
      }
      const { expression, name } = value.expression;
      const [callback] = value.arguments;
      const isMap = /^(map|flatMap)$/.test(name.text) && callback;
      if (
        !isMap &&
        !/^(filter|flat|slice|reverse|toReversed|concat)$/.test(name.text)
      ) {
        return test(value);
      }
      return this.#once("items", value, false, () =>
        isMap
          ? this.#someItem(expression, (item) =>
              this.#valuesOf(callback).some(
                (mapper) =>
                  isNode(mapper) &&
                  this.#isFunction(mapper) &&
                  this.#returned(mapper, [item]).some(some),
              ),
            )
          : some(expression) ||
            (name.text === "concat" && value.arguments.some(some)),
      );
    });
  }

  /**
   * Finds a property of a config. A later property or spread replaces an earlier
   * one, and `mergeConfig` and other wrappers combine their arguments.
   */
  #property(target: Value, key: string): Property {
    const ts = this.#ts;
    const absent: Property = { values: [], isCertain: false };
    if (!isNode(target)) return absent;
    return this.#once(`property ${key}`, target, absent, () => {
      const readAll = (values: readonly Value[]): Property => {
        const found = values.map((value) => this.#property(value, key));
        return {
          values: found.flatMap(({ values }) => values),
          isCertain:
            found.length > 0 && found.every(({ isCertain }) => isCertain),
        };
      };

      if (ts.isObjectLiteralExpression(target)) {
        let found = absent;
        for (const property of target.properties) {
          let next: Property;
          if (ts.isSpreadAssignment(property)) {
            next = readAll(this.#valuesOf(property.expression));
          } else if (this.#nameOf(property.name) !== key) {
            continue;
          } else {
            next = {
              values: [
                ts.isPropertyAssignment(property)
                  ? property.initializer
                  : ts.isShorthandPropertyAssignment(property)
                    ? property.name
                    : property,
              ],
              isCertain: true,
            };
          }
          found = next.isCertain
            ? next
            : { ...found, values: [...found.values, ...next.values] };
        }
        return found;
      }

      // A config file may export a function that returns the config.
      if (this.#isFunction(target)) return readAll(this.#returned(target, []));
      if (!ts.isCallExpression(target)) return absent;

      if (this.#calls(target, "createStorybookMain")) {
        return key === "addons"
          ? { values: [target], isCertain: true }
          : absent;
      }
      if (this.#calls(target, "createStorybookTestProject")) {
        return key === "plugins" || key === "test"
          ? { values: [target], isCertain: true }
          : absent;
      }
      const found = target.arguments.map((argument) =>
        readAll(this.#valuesOf(argument)),
      );
      // Vite joins arrays, and the last argument wins for other values.
      const last = found.findLast(({ values }) => values.length > 0);
      if (last && /^(name|label|root|extends)$/.test(key)) return last;
      return {
        values: found.flatMap(({ values }) => values),
        isCertain: found.some(({ isCertain }) => isCertain),
      };
    });
  }

  #nameOf(name: Node | undefined): string | null {
    const ts = this.#ts;
    if (!name) return null;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
    return ts.isComputedPropertyName(name) ? this.#text(name.expression) : null;
  }

  /**
   * Lists what an expression may evaluate to. An expression that this cannot
   * follow, such as a call of a package function, stays as it is.
   */
  #valuesOf(value: Value): Value[] {
    const ts = this.#ts;
    if (!isNode(value)) return [value];
    return this.#once("value", value, [], (): Value[] => {
      if (
        ts.isParenthesizedExpression(value) ||
        ts.isAsExpression(value) ||
        ts.isSatisfiesExpression(value) ||
        ts.isTypeAssertionExpression(value) ||
        ts.isNonNullExpression(value) ||
        ts.isAwaitExpression(value)
      ) {
        return this.#valuesOf(value.expression);
      }
      if (ts.isIdentifier(value)) return this.#declared(value) ?? [value];
      if (ts.isConditionalExpression(value)) {
        return [value.whenTrue, value.whenFalse].flatMap((branch) =>
          this.#valuesOf(branch),
        );
      }
      if (ts.isBinaryExpression(value)) {
        const { left, operatorToken, right } = value;
        switch (operatorToken.kind) {
          case ts.SyntaxKind.AmpersandAmpersandToken:
            // The operator itself stands for the case that `left` is false.
            return [value, ...this.#valuesOf(right)];
          case ts.SyntaxKind.BarBarToken:
          case ts.SyntaxKind.QuestionQuestionToken:
            return [...this.#valuesOf(left), ...this.#valuesOf(right)];
          default:
            return [value];
        }
      }
      if (
        ts.isPropertyAccessExpression(value) ||
        ts.isElementAccessExpression(value)
      ) {
        const key = ts.isPropertyAccessExpression(value)
          ? value.name.text
          : this.#text(value.argumentExpression);
        const found =
          key === null
            ? []
            : this.#valuesOf(value.expression).flatMap((target) =>
                this.#member(target, key),
              );
        return found.length > 0 ? found : [value];
      }
      if (!ts.isCallExpression(value)) return [value];

      const [argument] = value.arguments;
      if (
        argument &&
        ts.isStringLiteralLike(argument) &&
        (value.expression.kind === ts.SyntaxKind.ImportKeyword ||
          value.expression.getText() === "require")
      ) {
        return this.#imported(value.getSourceFile(), argument.text, "*");
      }
      const called = this.#valuesOf(value.expression).filter(
        (callee) => isNode(callee) && this.#isFunction(callee),
      );
      return called.length > 0
        ? called
            .flatMap((callee) =>
              this.#returned(callee as FunctionNode, value.arguments),
            )
            .flatMap((result) => this.#valuesOf(result))
        : [value];
    });
  }

  #member(target: Value, key: string): Value[] {
    if (isNode(target)) {
      return this.#property(target, key).values.flatMap((value) =>
        this.#valuesOf(value),
      );
    }
    if ("file" in target) return this.#exported(target.file, key);
    return target.name === "*" ? [{ from: target.from, name: key }] : [];
  }

  #isFunction(node: Node): node is FunctionNode {
    const ts = this.#ts;
    return (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node)
    );
  }

  /** The expressions that a function returns for these arguments. */
  #returned(callee: FunctionNode, args: readonly Value[]): Value[] {
    const ts = this.#ts;
    callee.parameters.forEach((parameter, index) => {
      this.#arguments.set(parameter, args[index]);
    });
    if (!callee.body) return [];
    if (!ts.isBlock(callee.body)) return [callee.body];
    const returned: Node[] = [];
    const visit = (node: Node): void => {
      if (ts.isReturnStatement(node)) {
        if (node.expression) returned.push(node.expression);
      } else if (!ts.isFunctionLike(node)) {
        ts.forEachChild(node, visit);
      }
    };
    ts.forEachChild(callee.body, visit);
    return returned;
  }

  /** Value of a name, from the nearest scope that declares it. */
  #declared(identifier: TsMorph.ts.Identifier): Value[] | null {
    const ts = this.#ts;
    const name = identifier.text;
    for (
      let scope: Node | undefined = identifier.parent;
      scope;
      scope = scope.parent
    ) {
      let found: Value[] | null = null;
      if (this.#isFunction(scope)) {
        for (const parameter of scope.parameters) {
          found ??= this.#bound(
            parameter.name,
            this.#arguments.get(parameter) ?? parameter.initializer,
            name,
          );
        }
      } else if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        found = this.#inStatements(scope.statements, name);
      }
      if (found) return found;
    }
    return null;
  }

  #inStatements(statements: readonly Node[], name: string): Value[] | null {
    const ts = this.#ts;
    for (const statement of statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const { name: pattern, initializer } = declaration;
          const found = this.#bound(pattern, initializer, name);
          if (found) return found;
        }
      } else if (ts.isFunctionDeclaration(statement)) {
        if (statement.name?.text === name) return [statement];
      } else if (
        ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const { name: defaultName, namedBindings } =
          statement.importClause ?? {};
        const named =
          namedBindings && ts.isNamedImports(namedBindings)
            ? namedBindings.elements.find((entry) => entry.name.text === name)
            : undefined;
        const original =
          defaultName?.text === name
            ? "default"
            : named
              ? (named.propertyName ?? named.name).text
              : namedBindings &&
                  ts.isNamespaceImport(namedBindings) &&
                  namedBindings.name.text === name
                ? "*"
                : null;
        if (original !== null) {
          return this.#imported(
            statement.getSourceFile(),
            statement.moduleSpecifier.text,
            original,
          );
        }
      }
    }
    return null;
  }

  /** Value that `name` gets in a pattern such as `{ plugins: name }`. */
  #bound(
    pattern: TsMorph.ts.BindingName,
    value: Value | undefined,
    name: string,
  ): Value[] | null {
    const ts = this.#ts;
    if (ts.isIdentifier(pattern)) {
      if (pattern.text !== name) return null;
      return value ? this.#valuesOf(value) : [];
    }
    if (!ts.isObjectBindingPattern(pattern)) return null;
    for (const element of pattern.elements) {
      if (!ts.isIdentifier(element.name) || element.name.text !== name) {
        continue;
      }
      const key = this.#nameOf(element.propertyName ?? element.name);
      if (element.dotDotDotToken || key === null || !value) return [];
      const found = this.#valuesOf(value).flatMap((target) =>
        this.#member(target, key),
      );
      return found.length === 0 && element.initializer
        ? this.#valuesOf(element.initializer)
        : found;
    }
    return null;
  }

  /** Follows one import. `name` is `*` for the whole module. */
  #imported(source: SourceFile, specifier: string, name: string): Value[] {
    if (!/^\.{1,2}(\/|$)/.test(specifier)) return [{ from: specifier, name }];
    const file = findImportedFile(resolve(dirname(source.fileName), specifier));
    if (file === null) return [];
    return name === "*" ? [{ file }] : this.#exported(file, name);
  }

  /** Value of one export of a local file. */
  #exported(file: string, name: string): Value[] {
    const ts = this.#ts;
    const source = this.#read(file);
    if (!source) return [];
    return this.#once("export", `${file}\0${name}`, [], (): Value[] => {
      const stars: string[] = [];
      for (const statement of source.statements) {
        if (ts.isExportAssignment(statement)) {
          if (name === "default") return this.#valuesOf(statement.expression);
          continue;
        }
        if (
          ts.isExpressionStatement(statement) &&
          ts.isBinaryExpression(statement.expression) &&
          statement.expression.left.getText(source) === "module.exports"
        ) {
          const values = this.#valuesOf(statement.expression.right);
          return name === "default"
            ? values
            : values.flatMap((value) => this.#member(value, name));
        }
        if (ts.isExportDeclaration(statement)) {
          const { exportClause, moduleSpecifier } = statement;
          const from =
            moduleSpecifier && ts.isStringLiteral(moduleSpecifier)
              ? moduleSpecifier.text
              : undefined;
          if (!exportClause) {
            if (from !== undefined) stars.push(from);
          } else if (ts.isNamespaceExport(exportClause)) {
            if (exportClause.name.text === name && from !== undefined) {
              return this.#imported(source, from, "*");
            }
          } else {
            const entry = exportClause.elements.find(
              (element) => element.name.text === name,
            );
            if (!entry) continue;
            const original = (entry.propertyName ?? entry.name).text;
            return from === undefined
              ? (this.#inStatements(source.statements, original) ?? [])
              : this.#imported(source, from, original);
          }
          continue;
        }
        const modifiers = ts.canHaveModifiers(statement)
          ? (ts.getModifiers(statement) ?? [])
          : [];
        const has = (kind: TsMorph.ts.SyntaxKind) =>
          modifiers.some((modifier) => modifier.kind === kind);
        if (!has(ts.SyntaxKind.ExportKeyword)) continue;
        if (has(ts.SyntaxKind.DefaultKeyword)) {
          if (name === "default") return [statement];
          continue;
        }
        const found = this.#inStatements([statement], name);
        if (found) return found;
      }
      // `export *` leaves out the default export.
      return name === "default"
        ? []
        : stars.flatMap((from) => this.#imported(source, from, name));
    });
  }

  #read(file: string): SourceFile | null {
    let source = this.#files.get(file);
    if (source === undefined) {
      source =
        /\.[cm]?[jt]sx?$/.test(file) && existsSync(file)
          ? parseSource(this.#ts, readFileSync(file, "utf8"), file)
          : null;
      this.#files.set(file, source);
    }
    return source;
  }

  /** Text of a string, or of a path such as `join(import.meta.dirname, "x")`. */
  #text(value: Value): string | null {
    const ts = this.#ts;
    if (!isNode(value)) return null;
    return this.#once("text", value, null, (): string | null => {
      const [node] = this.#valuesOf(value);
      if (!node || !isNode(node)) return null;
      if (ts.isStringLiteralLike(node)) return node.text;
      const folder = toPosixPath(dirname(node.getSourceFile().fileName));
      if (/^(import\.meta\.dirname|__dirname)$/.test(node.getText())) {
        return folder;
      }
      const readAll = (nodes: readonly Node[]) => {
        const texts = nodes.map((item) => this.#text(item));
        return texts.includes(null) ? null : (texts as string[]);
      };
      if (ts.isTemplateExpression(node)) {
        const texts = readAll(
          node.templateSpans.map((span) => span.expression),
        );
        return (
          texts &&
          node.templateSpans.reduce(
            (text, { literal }, index) => text + texts[index]! + literal.text,
            node.head.text,
          )
        );
      }
      if (ts.isNewExpression(node) && node.expression.getText() === "URL") {
        const path = node.arguments?.[0] && this.#text(node.arguments[0]);
        return path ? toPosixPath(resolve(folder, path)) : null;
      }
      if (!ts.isCallExpression(node)) return null;
      const isUrl = this.#calls(node, "fileURLToPath");
      const isResolve = this.#calls(node, "resolve");
      if (!isUrl && !isResolve && !this.#calls(node, "join")) return null;
      // `import.meta.resolve` and `require.resolve` find a package instead.
      if (/^(import\.meta|require)\b/.test(node.expression.getText())) {
        return null;
      }
      const texts = readAll(node.arguments);
      if (!texts?.[0]) return null;
      if (isUrl) return texts[0];
      return isResolve
        ? toPosixPath(resolve(folder, ...texts))
        : posix.join(...texts);
    });
  }

  #once<T>(step: string, key: unknown, fallback: T, read: () => T): T {
    let active = this.#active.get(step);
    if (!active) this.#active.set(step, (active = new Set()));
    this.#steps += 1;
    if (active.has(key) || this.#steps > MAX_STEPS) return fallback;
    active.add(key);
    try {
      return read();
    } finally {
      active.delete(key);
    }
  }
}

function isNode(value: Value): value is Node {
  return "kind" in value;
}

/**
 * Lists the config files that the paths and globs in `test.projects` name, as
 * Vitest does. A folder stands for the config file in it.
 */
function findProjectFiles(patterns: readonly string[], root: string): string[] {
  const files = new Set<string>();
  const add = (path: string) => {
    const stats = statSync(path, { throwIfNoEntry: false });
    const file = stats?.isDirectory()
      ? vitestConfigIn(path)
      : stats?.isFile() && PROJECT_CONFIG.test(basename(path))
        ? path
        : null;
    if (file) files.add(file);
  };

  const globs: string[] = [];
  const ignored: ((path: string) => boolean)[] = [];
  for (const text of patterns) {
    const isNegated = text.startsWith("!");
    const path = text.slice(isNegated ? 1 : 0).replace(/^<rootDir>\/?/, "./");
    const pattern = posix
      .normalize(isAbsolute(path) ? toPosixPath(relative(root, path)) : path)
      .replace(/(?<=.)\/$/, "");
    if (isNegated) {
      ignored.push(picomatch(pattern, { dot: true }));
    } else if (picomatch.scan(pattern).isGlob) {
      globs.push(pattern);
    } else {
      add(resolve(root, pattern));
    }
  }

  for (const pattern of globs) {
    const { base, glob } = picomatch.scan(pattern);
    const start = resolve(root, base);
    const isMatch = picomatch(glob, { dot: true });
    const maxDepth = /\*\*|[({]/.test(glob)
      ? Number.POSITIVE_INFINITY
      : glob.split("/").length;
    const walk = (folder: string, depth: number): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (/^(node_modules|\.git)$|\.timestamp-/.test(entry.name)) continue;
        const path = join(folder, entry.name);
        const fromRoot = toPosixPath(relative(root, path));
        if (
          isMatch(toPosixPath(relative(start, path))) &&
          !ignored.some((isIgnored) => isIgnored(fromRoot))
        ) {
          add(path);
        }
        if (entry.isDirectory() && depth < maxDepth) walk(path, depth + 1);
      }
    };
    walk(start, 1);
  }
  return [...files];
}
