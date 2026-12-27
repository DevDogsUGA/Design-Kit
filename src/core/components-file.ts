import { globSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import postcss from "postcss";
import type { Framework } from "./config";
import {
  type ComponentsConfigResult,
  findAliasPrefix,
  findImportedFile,
  parseComponentsConfig,
  resolveTsconfigAlias,
} from "./paths";

/** How `init` gets a components.json in an app that has none. */
export type ComponentsPlan =
  /** The app has no styles of its own, so `shadcn init` can write its preset. */
  | { kind: "shadcn" }
  /** The app has its own styles, and this file describes them. */
  | { kind: "write"; text: string; components: ComponentsConfigResult }
  | { kind: "stop"; message: string };

/**
 * `shadcn init` replaces the values of existing variables, adds base rules, and
 * can change the font of the root layout. So an app with its own styles gets a
 * components.json that `init` writes, and its styles stay as they are.
 */
export function planComponentsFile(
  appDir: string,
  framework: Framework,
  configuredTheme: string | undefined,
): ComponentsPlan {
  const files = findCssFiles(appDir);
  const entries = files.filter(({ css }) => TAILWIND_IMPORT.test(css));
  // shadcn stops without a change when it finds no Tailwind CSS file.
  if (entries.length === 0 || !files.some(({ css }) => hasOwnStyles(css))) {
    return { kind: "shadcn" };
  }

  const entry =
    entries.find(({ path }) => path === configuredTheme) ??
    (entries.length === 1 ? entries[0] : undefined);
  // Plain rules in another file do not matter here, but variables are a theme.
  const isBare = entry && !hasOwnStyles(entry.css);
  if (
    !entry ||
    (isBare && files.some(({ css }) => /(?:^|[{;])\s*--[\w-]+\s*:/m.test(css)))
  ) {
    return stop(
      `init cannot tell which CSS file holds the theme. Tailwind CSS is imported in ${entries.map(({ path }) => path).join(", ")}.`,
    );
  }
  const prefix = findAliasPrefix(appDir);
  if (prefix === null) {
    return stop(
      'tsconfig.json has no import alias for the source folder, such as "~/*": ["./src/*"].',
    );
  }

  const cn = resolveTsconfigAlias(appDir, `${prefix}/lib/cn`);
  const text = `${JSON.stringify(
    {
      $schema: "https://ui.shadcn.com/schema.json",
      style: "radix-nova",
      rsc: framework === "vinext",
      tsx: true,
      tailwind: {
        config: "",
        css: entry.path,
        baseColor: "neutral",
        cssVariables: true,
      },
      iconLibrary: "lucide",
      aliases: {
        components: `${prefix}/components`,
        ui: `${prefix}/components/ui`,
        lib: `${prefix}/lib`,
        utils:
          cn !== null && findImportedFile(cn) !== null
            ? `${prefix}/lib/cn`
            : `${prefix}/lib/utils`,
        hooks: `${prefix}/hooks`,
      },
    },
    null,
    2,
  )}\n`;
  return {
    kind: "write",
    text,
    components: parseComponentsConfig(appDir, text),
  };
}

function stop(reason: string): ComponentsPlan {
  return {
    kind: "stop",
    message: `components.json does not exist. The app has its own styles, which "shadcn init" would change, so init did not run it. ${reason} Write components.json yourself, with tailwind.css and the aliases of this app, and run init again. See https://ui.shadcn.com/docs/components-json.`,
  };
}

const TAILWIND_IMPORT =
  /@import\s+(?:url\(\s*)?["']?tailwindcss(?=["'/\s)])|@tailwind\s+(?:base|utilities)/;

/** Folders with CSS that nobody edits. A folder that starts with "." is one too. */
const SKIPPED_FOLDERS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "public",
  "coverage",
  "storybook-static",
]);

interface CssFile {
  /** Relative to the app, with forward slashes. */
  path: string;
  css: string;
}

function findCssFiles(appDir: string): CssFile[] {
  return globSync("**/*.css", {
    cwd: appDir,
    exclude: (path) => {
      const name = basename(path);
      return SKIPPED_FOLDERS.has(name) || /^\.[^.]/.test(name);
    },
  })
    .map((path) => posix.normalize(path.replaceAll("\\", "/")))
    .filter((path) => !path.endsWith(".module.css"))
    .sort()
    .map((path) => ({ path, css: readFileSync(join(appDir, path), "utf8") }));
}

/** At-rules that load or configure Tailwind CSS and hold no design. */
const SETUP_RULES = new Set([
  "charset",
  "config",
  "custom-variant",
  "plugin",
  "source",
  "tailwind",
]);

/** False for a file that only loads Tailwind CSS, as in a new project. */
function hasOwnStyles(css: string): boolean {
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    // Someone wrote this file, and a later step reports the error.
    return true;
  }
  return root.nodes.some((node) => {
    if (node.type === "comment") return false;
    if (node.type !== "atrule") return true;
    if (node.name === "import") {
      return !/^(?:url\(\s*)?["']?(?:tailwindcss|tw-animate-css)(?=["'/\s)])/.test(
        node.params,
      );
    }
    // `@layer a, b;` only sets an order.
    if (node.name === "layer") return node.nodes !== undefined;
    return !SETUP_RULES.has(node.name);
  });
}
