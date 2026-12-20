import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  applyEdits,
  findNodeAtLocation,
  type JSONPath,
  modify,
  type Node as JsonNode,
  parse,
  type ParseError,
  parseTree,
  printParseErrorCode,
  visit,
} from "jsonc-parser";
import type { ColorScheme } from "../theme/types";

export const CONFIG_FILE_NAME = "design-kit.json";

export type Framework = "vite" | "vinext";

export type { ColorScheme };

/** Every color scheme, in the order that `init` writes them. */
export const COLOR_SCHEMES: readonly ColorScheme[] = ["light", "dark"];

export interface DesignKitConfig {
  $schema?: string;
  schemaVersion: 1;
  kitVersion: string;
  framework: Framework;
  /** Missing in a config from 0.1.0. Then a `.dark` rule in the theme decides. */
  colorSchemes?: ColorScheme[];
  paths: DesignKitPaths;
  storyCoverage?: { exclude?: string[] };
  /** SHA-256 hashes of template files written by init/update so untouched wrappers can update safely. */
  templateHashes?: Record<string, string>;
  /** Recorded upstream shadcn component hashes from add/update for noise-free upstream change detection. */
  upstreamComponents?: Record<string, { hash: string; shadcnVersion: string }>;
}

/** Paths are relative to design-kit.json and use forward slashes. */
export interface DesignKitPaths {
  draft: string;
  ui: string;
  components: string;
  routes: string;
  hooks: string;
  /** The only path that may sit outside the app directory. */
  theme: string;
  /** Folder that holds Foundations*.mdx. */
  foundations: string;
}

/**
 * Default folders. `theme` has no default because it comes from
 * `tailwind.css` in components.json. A vinext project uses
 * `DEFAULT_VINEXT_ROUTES` for `routes`.
 */
export const DEFAULT_PATHS: Readonly<Omit<DesignKitPaths, "theme">> = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  hooks: "src/hooks",
  foundations: "src/design",
};

export const DEFAULT_VINEXT_ROUTES = "src/app";

/** Components that `init` selects by default. */
export const DEFAULT_STARTER_COMPONENTS: readonly string[] = [
  "alert",
  "badge",
  "button",
  "card",
  "checkbox",
  "dialog",
  "field",
  "input",
  "label",
  "select",
  "separator",
  "textarea",
];

export type ConfigValidation =
  { ok: true; config: DesignKitConfig } | { ok: false; errors: string[] };

/** design-kit.json is missing, is not JSON, or breaks a rule in schema.json. */
export class DesignKitConfigError extends Error {
  override name = "DesignKitConfigError";

  constructor(
    readonly file: string,
    readonly errors: readonly string[],
  ) {
    super(
      `${file} is not a valid Design-Kit config:\n${errors.map((error) => `  - ${error}`).join("\n")}`,
    );
  }
}

/**
 * Reads and validates design-kit.json in `appDir`. Throws
 * `DesignKitConfigError` when the file is missing or invalid.
 */
export function readDesignKitConfig(appDir: string): DesignKitConfig {
  const file = join(appDir, CONFIG_FILE_NAME);
  if (!existsSync(file)) {
    throw new DesignKitConfigError(file, [
      'The file does not exist. Run "npx --no design-kit init".',
    ]);
  }
  const result = validateDesignKitConfig(parseJson(file));
  if (!result.ok) throw new DesignKitConfigError(file, result.errors);
  return result.config;
}

/**
 * Writes design-kit.json in `appDir`. An existing file keeps its comments, key
 * order, and the formatting of unchanged values. The exception is a short array
 * without comments, which goes on one line as Prettier formats it. Throws
 * `DesignKitConfigError` and writes nothing when `config` is invalid.
 */
export function writeDesignKitConfig(
  appDir: string,
  config: DesignKitConfig,
): void {
  const file = join(appDir, CONFIG_FILE_NAME);
  const result = validateDesignKitConfig(config);
  if (!result.ok) throw new DesignKitConfigError(file, result.errors);

  if (!existsSync(file)) {
    writeFileSync(
      file,
      `${joinShortArrays(JSON.stringify(config, null, 2))}\n`,
    );
    return;
  }

  const current = parseJson(file);
  const before = readFileSync(file, "utf8");
  let text = before;
  for (const edit of isRecord(current)
    ? diffValues(current, config)
    : [{ path: [], value: config }]) {
    text = applyEdits(
      text,
      modify(text, edit.path, edit.value, {
        formattingOptions: { insertSpaces: true, tabSize: 2 },
      }),
    );
  }
  // After the last edit, because `modify` also formats the line before a new
  // key, and that breaks an array on one line.
  if (text !== before) text = joinShortArrays(text);
  writeFileSync(file, text);
}

/** The default `printWidth` of Prettier. */
const PRINT_WIDTH = 80;

/**
 * Puts each array below `path` on one line when it fits, as Prettier does.
 * `JSON.stringify` and `modify` from jsonc-parser write one item per line. An
 * array that holds a comment, an object, or another array stays as it is.
 */
export function joinShortArrays(text: string, path: JSONPath = []): string {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const start = root && findNodeAtLocation(root, path);
  if (!start) return text;
  const arrays: JsonNode[] = [];
  const collect = (node: JsonNode) => {
    if (node.type === "array") arrays.push(node);
    node.children?.forEach(collect);
  };
  collect(start);

  let result = text;
  // From the last array to the first, so that the earlier offsets stay valid.
  for (const { offset, length, children = [] } of arrays.reverse()) {
    const end = offset + length;
    const source = result.slice(offset, end);
    if (
      !source.includes("\n") ||
      hasComment(source) ||
      children.some(({ type }) => type === "array" || type === "object")
    ) {
      continue;
    }
    const items = children.map((item) =>
      result.slice(item.offset, item.offset + item.length),
    );
    const joined = `[${items.join(", ")}]`;
    const before = result.slice(result.lastIndexOf("\n", offset) + 1, offset);
    // The comma and the brackets after the array count toward the width.
    const after = /^[ \t,}\]]*/.exec(result.slice(end))![0].trimEnd();
    const line = `${before.replaceAll("\t", "  ")}${joined}${after}`;
    if (line.length > PRINT_WIDTH) continue;
    result = result.slice(0, offset) + joined + result.slice(end);
  }
  return result;
}

function hasComment(json: string): boolean {
  let found = false;
  visit(json, {
    onComment: () => {
      found = true;
    },
  });
  return found;
}

/**
 * Checks a parsed config against the rules in schema.json, plus one rule that
 * JSON Schema cannot state: `paths.draft` and `paths.ui` must differ.
 */
export function validateDesignKitConfig(value: unknown): ConfigValidation {
  if (!isRecord(value)) {
    return { ok: false, errors: ["The config must be a JSON object."] };
  }

  const errors: string[] = [];
  checkKeys(value, "", errors, {
    required: ["schemaVersion", "kitVersion", "framework", "paths"],
    optional: [
      "$schema",
      "colorSchemes",
      "storyCoverage",
      "templateHashes",
      "upstreamComponents",
    ],
  });

  if ("$schema" in value && typeof value.$schema !== "string") {
    errors.push("$schema must be a string.");
  }
  if ("schemaVersion" in value && value.schemaVersion !== 1) {
    errors.push(
      `schemaVersion must be 1, but it is ${JSON.stringify(value.schemaVersion)}.`,
    );
  }
  if ("kitVersion" in value && !matches(value.kitVersion, VERSION)) {
    errors.push('kitVersion must be a version such as "0.1.0".');
  }
  if (
    "framework" in value &&
    value.framework !== "vite" &&
    value.framework !== "vinext"
  ) {
    errors.push('framework must be "vite" or "vinext".');
  }
  if ("colorSchemes" in value) checkColorSchemes(value.colorSchemes, errors);
  if ("paths" in value) checkPaths(value.paths, errors);
  if ("storyCoverage" in value) {
    checkStoryCoverage(value.storyCoverage, errors);
  }
  if ("templateHashes" in value) {
    checkTemplateHashes(value.templateHashes, errors);
  }
  if ("upstreamComponents" in value) {
    checkUpstreamComponents(value.upstreamComponents, errors);
  }

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, config: value as unknown as DesignKitConfig };
}

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const SHA_256 = /^[0-9a-f]{64}$/;
const RELATIVE_PATH = /^(?!\/)(?![A-Za-z]:)[^\\]+$/;
const PROJECT_PATH = /^(?!\/)(?![A-Za-z]:)(?!(.*\/)?\.\.(\/|$))[^\\]+$/;

const PATH_KEYS = [
  "draft",
  "ui",
  "components",
  "routes",
  "hooks",
  "theme",
  "foundations",
] as const satisfies readonly (keyof DesignKitPaths)[];

function checkColorSchemes(schemes: unknown, errors: string[]): void {
  if (
    !Array.isArray(schemes) ||
    schemes.length === 0 ||
    !schemes.every((scheme) => COLOR_SCHEMES.includes(scheme as ColorScheme))
  ) {
    errors.push(
      'colorSchemes must be an array that holds "light", "dark", or both.',
    );
  } else if (new Set(schemes).size !== schemes.length) {
    errors.push("colorSchemes must not list a scheme twice.");
  }
}

function checkPaths(paths: unknown, errors: string[]): void {
  if (!isRecord(paths)) {
    errors.push("paths must be an object.");
    return;
  }
  checkKeys(paths, "paths.", errors, { required: PATH_KEYS });
  for (const key of PATH_KEYS) {
    if (!(key in paths)) continue;
    if (key === "theme") {
      if (!matches(paths.theme, RELATIVE_PATH)) {
        errors.push(
          "paths.theme must be a relative path with forward slashes.",
        );
      }
    } else if (!matches(paths[key], PROJECT_PATH)) {
      errors.push(
        `paths.${key} must be a relative path with forward slashes that stays inside the app directory.`,
      );
    }
  }
  if (
    typeof paths.draft === "string" &&
    typeof paths.ui === "string" &&
    normalizePath(paths.draft).toLowerCase() ===
      normalizePath(paths.ui).toLowerCase()
  ) {
    errors.push("paths.draft and paths.ui must be different folders.");
  }
}

function checkStoryCoverage(coverage: unknown, errors: string[]): void {
  if (!isRecord(coverage)) {
    errors.push("storyCoverage must be an object.");
    return;
  }
  checkKeys(coverage, "storyCoverage.", errors, { optional: ["exclude"] });
  if (!("exclude" in coverage)) return;
  const { exclude } = coverage;
  if (
    !Array.isArray(exclude) ||
    !exclude.every((entry) => matches(entry, PROJECT_PATH))
  ) {
    errors.push(
      "storyCoverage.exclude must be an array of relative paths with forward slashes.",
    );
  } else if (new Set(exclude).size !== exclude.length) {
    errors.push("storyCoverage.exclude must not list a path twice.");
  }
}

function checkTemplateHashes(hashes: unknown, errors: string[]): void {
  if (!isRecord(hashes)) {
    errors.push("templateHashes must be an object.");
    return;
  }
  for (const [path, hash] of Object.entries(hashes)) {
    if (!matches(hash, SHA_256)) {
      errors.push(
        `templateHashes[${JSON.stringify(path)}] must be a lowercase SHA-256 hash.`,
      );
    }
  }
}

function checkUpstreamComponents(components: unknown, errors: string[]): void {
  if (!isRecord(components)) {
    errors.push("upstreamComponents must be an object.");
    return;
  }
  for (const [name, entry] of Object.entries(components)) {
    const label = `upstreamComponents[${JSON.stringify(name)}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    checkKeys(entry, `${label}.`, errors, {
      required: ["hash", "shadcnVersion"],
    });
    if ("hash" in entry && !matches(entry.hash, SHA_256)) {
      errors.push(`${label}.hash must be a lowercase SHA-256 hash.`);
    }
    if ("shadcnVersion" in entry && !matches(entry.shadcnVersion, /[^]/)) {
      errors.push(`${label}.shadcnVersion must be a version.`);
    }
  }
}

function checkKeys(
  value: Record<string, unknown>,
  prefix: string,
  errors: string[],
  keys: { required?: readonly string[]; optional?: readonly string[] },
): void {
  const { required = [], optional = [] } = keys;
  for (const key of required) {
    if (!(key in value)) errors.push(`${prefix}${key} is missing.`);
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) {
      errors.push(`${prefix}${key} is not a known key.`);
    }
  }
}

function parseJson(file: string): unknown {
  const problems: ParseError[] = [];
  const value: unknown = parse(readFileSync(file, "utf8"), problems, {
    allowTrailingComma: true,
  });
  const [problem] = problems;
  if (problem) {
    throw new DesignKitConfigError(file, [
      `The file is not valid JSON: ${printParseErrorCode(problem.error)} at offset ${problem.offset}.`,
    ]);
  }
  return value;
}

/** Lists the smallest edits that turn `before` into `after`. */
function diffValues(
  before: Record<string, unknown>,
  after: object,
  path: string[] = [],
): { path: string[]; value: unknown }[] {
  const next = after as Record<string, unknown>;
  const edits: { path: string[]; value: unknown }[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(next)])) {
    const from = before[key];
    const to = next[key];
    if (isRecord(from) && isRecord(to)) {
      edits.push(...diffValues(from, to, [...path, key]));
    } else if (JSON.stringify(from) !== JSON.stringify(to)) {
      edits.push({ path: [...path, key], value: to });
    }
  }
  return edits;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function normalizePath(value: string): string {
  return posix
    .normalize(value)
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
}
