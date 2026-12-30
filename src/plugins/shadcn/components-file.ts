import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize, sep } from "node:path";
import postcss from "postcss";
import {
  DEFAULT_STYLE,
  findImportedBase,
  mainBases,
  type ShadcnBase,
} from "../../core/bases";
import {
  type ComponentsConfigResult,
  findAliasPrefix,
  findImportedFile,
  findShadcnPrefix,
  parseComponentsConfig,
  resolveTsconfigAlias,
} from "../../core/paths";
import { moduleSpecifiers } from "../../core/stories";

/** How `init` gets a components.json in an app that has none. */
export type ComponentsPlan =
  | {
      /**
       * "shadcn": the app has no styles of its own, so `shadcn init` writes its
       * preset and a file like `text`. "write": `init` writes `text`.
       */
      kind: "shadcn" | "write";
      text: string;
      components: ComponentsConfigResult;
    }
  | { kind: "stop"; message: string };

/**
 * `shadcn init` replaces the values of existing variables, adds base rules, and
 * can change the font of the root layout. It writes to the first file whose text
 * has an import of Tailwind CSS, also in a comment or a CSS module. So it runs
 * only when one file has that text and holds no design. Any other app gets a
 * components.json that `init` writes, and its styles stay as they are.
 */
export function planComponentsFile(
  appDir: string,
  base: ShadcnBase,
  rsc: boolean,
  configuredTheme: string | undefined,
): ComponentsPlan {
  const files = findStyleFiles(appDir);
  const entries = files.filter((file) => file.isEntry);
  const [first, ...others] = entries;
  if (!configuredTheme && !first) {
    return stop(
      "No CSS file of the app imports Tailwind CSS, which the components of shadcn need.",
    );
  }
  if (!configuredTheme && others.length > 0) {
    return stop(
      `Several files import Tailwind CSS: ${entries.map(({ path }) => path).join(", ")}.`,
    );
  }

  let kind: "shadcn" | "write" = "write";
  if (!configuredTheme && first && !first.hasOwnStyles) {
    const theme = files.find((file) => file.hasTheme);
    if (theme) {
      return stop(
        `${first.path} imports Tailwind CSS, but the variables are in ${theme.path}, which it does not import.`,
      );
    }
    const mention = files.find((file) => file !== first && file.namesTailwind);
    if (mention) {
      return stop(
        `${first.path} imports Tailwind CSS, but shadcn may change ${mention.path}, which has the same text.`,
      );
    }
    if (!first.isFoundByShadcn) {
      return stop(
        `shadcn does not find the import in ${first.path}. It looks for the text @import "tailwindcss" in files at most four folders deep.`,
      );
    }
    kind = "shadcn";
  }

  const folderPrefix = findAliasPrefix(appDir);
  // Only shadcn writes the file of a new app, with the alias that it picks.
  const prefix =
    kind === "shadcn" && folderPrefix !== null
      ? (findShadcnPrefix(appDir) ?? folderPrefix)
      : folderPrefix;
  if (prefix === null) {
    return stop(
      'tsconfig.json has no import alias for the source folder, such as "~/*": ["./src/*"].',
    );
  }
  const cn = resolveTsconfigAlias(appDir, `${prefix}/lib/cn`);
  const hasCn = cn !== null && findImportedFile(cn) !== null;
  const text = `${JSON.stringify(
    {
      $schema: "https://ui.shadcn.com/schema.json",
      style: `${base}-${DEFAULT_STYLE}`,
      rsc,
      tsx: true,
      tailwind: {
        config: "",
        css: configuredTheme ?? first?.path,
        baseColor: "neutral",
        cssVariables: true,
      },
      iconLibrary: "lucide",
      aliases: {
        components: `${prefix}/components`,
        ui: `${prefix}/components/ui`,
        lib: `${prefix}/lib`,
        utils: hasCn ? `${prefix}/lib/cn` : `${prefix}/lib/utils`,
        hooks: `${prefix}/hooks`,
      },
    },
    null,
    2,
  )}\n`;
  return { kind, text, components: parseComponentsConfig(appDir, text) };
}

/**
 * The CSS files that can be the theme of an app without Tailwind CSS: those that
 * set variables for more than one component, and that belong to no other package
 * inside the app. `importsTailwind` is true when a file of the app does.
 */
export function findPlainThemes(appDir: string): {
  importsTailwind: boolean;
  themes: string[];
} {
  const files = findStyleFiles(appDir);
  return {
    importsTailwind: files.some((file) => file.isEntry),
    themes: files
      .filter(({ hasTheme, path }) => hasTheme && !isInPackage(appDir, path))
      .map(({ path }) => path),
  };
}

/**
 * The bases of the components that the app has, from the imports in its scripts.
 * Empty for an app without such components. Built files and other packages in the
 * app do not count.
 */
export function findBases(appDir: string): ShadcnBase[] {
  const found = new Set<ShadcnBase>();
  for (const entry of globSync("**/*.{ts,tsx,js,jsx,mts,mjs}", {
    cwd: appDir,
    exclude: isSkippedFolder,
  })) {
    const path = toSlashes(entry);
    if (BUILD_FOLDER.test(path) || isInPackage(appDir, path)) continue;
    const text = readFileSync(join(appDir, path), "utf8");
    // Reading the imports is slow, and most files name none of these packages.
    if (!/radix-ui|react-aria-components|@base-ui|@ui-sdk/.test(text)) continue;
    for (const { text: specifier } of moduleSpecifiers(text, path)) {
      const base = findImportedBase(specifier);
      if (base !== null) found.add(base);
    }
  }
  return mainBases(found);
}

/** True when a folder between the app and the file has its own package.json. */
function isInPackage(appDir: string, path: string): boolean {
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder))
    if (existsSync(join(appDir, folder, "package.json"))) return true;
  return false;
}

function stop(reason: string): ComponentsPlan {
  return {
    kind: "stop",
    message: `components.json does not exist, and init cannot write it. ${reason} Create components.json with tailwind.css and the aliases of this app, and run init again. See https://ui.shadcn.com/docs/components-json.`,
  };
}

interface StyleFile {
  /** Relative to the app, with forward slashes. */
  path: string;
  /** It imports Tailwind CSS. */
  isEntry: boolean;
  /** Its text has such an import, which can be in a comment. */
  namesTailwind: boolean;
  /** It is where shadcn looks, and has the import as shadcn writes it. */
  isFoundByShadcn: boolean;
  /** It has more than what a new project needs to load Tailwind CSS. */
  hasOwnStyles: boolean;
  /** It sets variables for more than one component. */
  hasTheme: boolean;
}

const TAILWIND_TEXT = /@import\s+(?:url\(\s*)?["']?tailwindcss|@tailwind\s/;
/** What shadcn 4.24.1 looks for, in `@shadcn/registry`. */
const SHADCN_TEXTS = [
  '@import "tailwindcss"',
  "@import 'tailwindcss'",
  "@tailwind base",
];
const TAILWIND_IMPORT = /^(?:url\(\s*)?["']?tailwindcss(?=["'/\s)]|$)/;
/** An import of a part, such as "tailwindcss/theme.css", is a choice. */
const SETUP_IMPORT =
  /^(?:url\(\s*)?["']?(?:tailwindcss|tw-animate-css)(?=["'\s)]|$)/;

/** At-rules that load or configure Tailwind CSS and hold no design. */
const SETUP_RULES = new Set([
  "charset",
  "config",
  "custom-variant",
  "plugin",
  "source",
  "tailwind",
]);

/** Folders for built files, in which a theme is a copy. */
const BUILD_FOLDER =
  /(?:^|\/)(?:dist|build|out|public|coverage|storybook-static)\//;

/** shadcn skips the first three only in the folder of the app. */
const isSkippedFolder = (path: string): boolean =>
  ["public", "dist", "build"].includes(normalize(path)) ||
  /^(?:node_modules$|\.[^.])/.test(basename(path));

/** Elsewhere than on Windows, a file name can have a backslash. */
const toSlashes = (path: string): string =>
  normalize(path).split(sep).join("/");

function findStyleFiles(appDir: string): StyleFile[] {
  return globSync("**/*.{css,scss}", {
    cwd: appDir,
    exclude: isSkippedFolder,
  })
    .map(toSlashes)
    .sort()
    .map((path) => readStyleFile(appDir, path));
}

function readStyleFile(appDir: string, path: string): StyleFile {
  const css = readFileSync(join(appDir, path), "utf8");
  const text = {
    path,
    namesTailwind: TAILWIND_TEXT.test(css),
    isFoundByShadcn:
      path.split("/").length <= 5 &&
      SHADCN_TEXTS.some((part) => css.includes(part)),
  };
  const isCss = path.endsWith(".css");
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    // Someone wrote this file. When it is the theme, a later step says why it
    // cannot be read.
    return {
      ...text,
      isEntry: isCss && text.namesTailwind,
      hasOwnStyles: true,
      hasTheme: false,
    };
  }
  return {
    ...text,
    isEntry: isCss && root.nodes.some(importsTailwind),
    hasOwnStyles: root.nodes.some(isDesign),
    hasTheme: isCss && !BUILD_FOLDER.test(path) && setsVariables(root, path),
  };
}

function importsTailwind(node: postcss.ChildNode): boolean {
  return (
    node.type === "atrule" &&
    (node.name === "tailwind" ||
      (node.name === "import" && TAILWIND_IMPORT.test(node.params)))
  );
}

/** False for what a new project has in its file to load Tailwind CSS. */
function isDesign(node: postcss.ChildNode): boolean {
  if (node.type === "comment") return false;
  if (node.type !== "atrule") return true;
  if (node.name === "import") return !SETUP_IMPORT.test(node.params);
  // `@layer a, b;` only sets an order.
  if (node.name === "layer") return node.nodes !== undefined;
  return !SETUP_RULES.has(node.name);
}

/**
 * False when each variable of the file belongs to one component. In a CSS module
 * that is a variable of a class. In another file, it is a variable that only the
 * rules of one class set and use. Tailwind CSS reads `@theme` in both.
 */
function setsVariables(root: postcss.Root, path: string): boolean {
  const isModule = path.endsWith(".module.css");
  const uses = new Map<string, (string | null)[]>();
  const settings: { name: string; className: string | null }[] = [];
  let found = false;
  root.walkDecls((declaration) => {
    const { parent, prop, value } = declaration;
    const className = classOf(declaration);
    if (prop.startsWith("--")) {
      settings.push({ name: prop, className });
      found ||= isModule
        ? isInTheme(declaration) ||
          (parent instanceof postcss.Rule &&
            /:root|:global/.test(parent.selector))
        : className === null;
    }
    for (const [, name = ""] of value.matchAll(/var\(\s*(--[\w-]+)/g))
      uses.set(name, [...(uses.get(name) ?? []), className]);
  });
  if (found || isModule) return found;
  return settings.some(({ name, className }) => {
    const users = uses.get(name);
    // Without a use here, another file has to use it.
    if (users === undefined) return true;
    const setters = settings
      .filter((other) => other.name === name)
      .map((other) => other.className);
    return [...users, ...setters].some((user) => !isPartOf(user, className));
  });
}

/** What the node is in, from the inside out. */
function parentsOf(node: postcss.Node): postcss.Node[] {
  return node.parent ? [node.parent, ...parentsOf(node.parent)] : [];
}

function isInTheme(node: postcss.ChildNode): boolean {
  return parentsOf(node).some(
    (parent) => parent instanceof postcss.AtRule && parent.name === "theme",
  );
}

/**
 * The class that the outermost rule around a node starts with, or null. The
 * class of a theme, such as `.dark`, is no component.
 */
function classOf(node: postcss.ChildNode): string | null {
  const outermost = parentsOf(node).findLast(
    (parent) => parent instanceof postcss.Rule,
  );
  const names = (outermost?.selectors ?? []).map(
    (selector) => /^\.([\w-]+)/.exec(selector)?.[1] ?? null,
  );
  const component = names.find((name) =>
    names.every((other) => isPartOf(other, name)),
  );
  return !component || /dark|light|theme/i.test(component) ? null : component;
}

/** `.card__title` and `.card--wide` are parts of `.card`. */
function isPartOf(name: string | null, component: string | null): boolean {
  return (
    name !== null &&
    component !== null &&
    (name === component ||
      name.startsWith(`${component}__`) ||
      name.startsWith(`${component}--`))
  );
}
