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
import { DEVICE_IDS, type Device, type DeviceSize } from "../review/project";
import { SITE_PAGE } from "../review/site";
import type { ColorScheme } from "../theme/types";
// paths.ts also imports this module. Both use the imports only inside
// functions, so the cycle is safe.
import { formatDesignKitCommand, type PackageManager } from "./paths";

export const CONFIG_FILE_NAME = "design-kit.json";

export type { ColorScheme };

/** Every color scheme, in the order that `init` writes them. */
export const COLOR_SCHEMES: readonly ColorScheme[] = ["light", "dark"];

export interface DesignKitConfig {
  $schema?: string;
  schemaVersion: 1;
  kitVersion: string;
  /**
   * `src/plugins/` has what the kit knows about a framework. With another name,
   * or without one, the site preview and the generated stories of `add` are
   * missing.
   */
  framework?: string;
  /** Missing in a config from 0.1.0. Then a dark theme in the CSS decides. */
  colorSchemes?: ColorScheme[];
  paths: DesignKitPaths;
  storyCoverage?: { exclude?: string[] };
  /** Settings of `design-kit review`, and two for the review of pull requests. */
  review?: {
    /** Sizes of the preview frames. A missing device keeps its default size. */
    breakpoints?: Partial<Record<Device, DeviceSize>>;
    /**
     * A path that opens each route, for the site preview. A route with
     * parameters needs one, such as "/events/42" for "/events/$id".
     */
    pages?: Record<string, string>;
    /**
     * For the review of pull requests, which 0.6.0 does not have yet. It changes
     * nothing in the studio.
     */
    authorCanApprove?: boolean;
    /**
     * True lets the site preview use Cloudflare's remote bindings, so a form in
     * it can change real data.
     */
    remoteBindings?: boolean;
    /**
     * For the review of pull requests, which 0.6.0 does not have yet. It changes
     * nothing in the studio. It names the sources of files that a build writes.
     * The first key is the name of a package of the repository, and every path
     * starts at its folder. A `*` stands for the same text on both sides.
     */
    packageSources?: Record<string, Record<string, string | string[]>>;
  };
  /** SHA-256 hashes of template files written by init/update so untouched wrappers can update safely. */
  templateHashes?: Record<string, string>;
  /** Where each component came from, by the name of its file. */
  upstreamComponents?: Record<string, UpstreamComponent>;
  /** True turns off Storybook telemetry in the generated .storybook/main.ts. */
  disableTelemetry?: boolean;
  /**
   * The choice of `init --package-manager` in a project without a lockfile or
   * a `packageManager` field in package.json. Both of those win over it.
   */
  packageManager?: PackageManager;
}

/** What `add` and `update` know about the origin of a component. */
export interface UpstreamComponent {
  /** SHA-256 of the file as shadcn wrote it, before any change to its imports. */
  hash: string;
  /** The version of shadcn that wrote it. */
  shadcnVersion: string;
  /**
   * What a person gave to `add`: "@acme/button" or an address. It has no user, no
   * query and no fragment, because those can hold a token. Missing for shadcn's own
   * registry, as in every config before 0.7.0. Null for a local file.
   */
  source?: string | null;
  /** The version that the registry gives this component. Nothing writes it yet. */
  version?: string;
  /** The commit of the registry. Nothing writes it yet. */
  commit?: string;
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
 * `tailwind.css` in components.json. A framework can have another `routes`.
 */
export const DEFAULT_PATHS: Readonly<Omit<DesignKitPaths, "theme">> = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  hooks: "src/hooks",
  foundations: "src/design",
};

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
      `The file does not exist. Run "${formatDesignKitCommand(appDir, "init")}".`,
    ]);
  }
  const result = validateDesignKitConfig(parseJson(file));
  if (!result.ok) throw new DesignKitConfigError(file, result.errors);
  return result.config;
}

/**
 * Writes design-kit.json in `appDir`. An existing file keeps its comments, key
 * order, and the formatting of unchanged values. The exception is a short array,
 * which goes on one line as Prettier formats it. Throws
 * `DesignKitConfigError` and writes nothing when `config` is invalid.
 */
export function writeDesignKitConfig(
  appDir: string,
  config: DesignKitConfig,
): void {
  const file = join(appDir, CONFIG_FILE_NAME);
  const result = validateDesignKitConfig(config);
  if (!result.ok) throw new DesignKitConfigError(file, result.errors);
  // Leaves an undefined key out of a new file and removes it from an existing one.
  for (const key of ["disableTelemetry", "packageManager"] as const) {
    if (key in config && config[key] === undefined) {
      const { [key]: _, ...rest } = config;
      config = rest;
    }
  }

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
 * array that holds an object, another array, a line comment, or a comment on its
 * own line stays as it is.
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
      children.some(({ type }) => type === "array" || type === "object")
    ) {
      continue;
    }
    const joined = joinItems(source);
    if (joined === null) continue;
    const before = result.slice(result.lastIndexOf("\n", offset) + 1, offset);
    const line = `${before.replaceAll("\t", "  ")}${joined}${textAfterArray(result.slice(end))}`;
    if (displayWidth(line) > PRINT_WIDTH) continue;
    result = result.slice(0, offset) + joined + result.slice(end);
  }
  return result;
}

/**
 * Writes an array of plain values on one line. A block comment stays beside its
 * value. Returns null for a comment that Prettier keeps on its own line.
 */
function joinItems(source: string): string | null {
  const items: { before: string[]; value: string; after: string[] }[] = [];
  let leading: string[] = [];
  let hasComma = false;
  let canJoin = true;
  visit(source, {
    onSeparator: () => {
      hasComma = true;
    },
    onLiteralValue: (_, offset, length) => {
      const value = source.slice(offset, offset + length);
      items.push({ before: leading, value, after: [] });
      leading = [];
      hasComma = false;
    },
    onComment: (offset, length) => {
      const comment = source.slice(offset, offset + length);
      const isLineStart = /\n[ \t]*$/.test(source.slice(0, offset));
      const isLineEnd = /^[ \t]*\r?\n/.test(source.slice(offset + length));
      const previous = items.at(-1);
      if (comment.startsWith("//") || comment.includes("\n")) {
        canJoin = false;
      } else if (previous && !isLineStart && (!hasComma || isLineEnd)) {
        previous.after.push(comment);
      } else {
        if (isLineEnd) canJoin = false;
        leading.push(comment);
      }
    },
  });
  if (!canJoin || leading.length > 0) return null;
  return `[${items
    .map(({ before, value, after }) => [...before, value, ...after].join(" "))
    .join(", ")}]`;
}

/**
 * The rest of the line that Prettier keeps beside an array: closing brackets, a
 * comma, and block comments. A comment before another key moves to the next line.
 */
function textAfterArray(rest: string): string {
  const [text] = /^(?:[ \t,}\]]|\/\*[^]*?\*\/)*/.exec(rest)!;
  const isLineEnd = /^(?:\r?\n|\/\/|$)/.test(rest.slice(text.length));
  const comma = /^(?:[ \t}\]]|\/\*[^]*?\*\/)*,?/.exec(rest)![0];
  // Only the first line of a comment shares the line with the array.
  return (isLineEnd ? text : comma).split(/\r?\n/, 1)[0]!.trimEnd();
}

/**
 * Characters that take two columns: East Asian wide and fullwidth characters,
 * and emoji. Half of a flag takes one column.
 */
const WIDE =
  /(?!\p{RI})[\u1100-\u115f\u231a\u231b\u2329\u232a\u23e9-\u23ec\u23f0\u23f3\u25fd\u25fe\u2614\u2615\u261d\u2630-\u2637\u2648-\u2653\u267f\u268a-\u268f\u2693\u26a1\u26aa\u26ab\u26bd\u26be\u26c4\u26c5\u26ce\u26d4\u26ea\u26f2\u26f3\u26f5\u26f9\u26fa\u26fd\u2705\u270a-\u270d\u2728\u274c\u274e\u2753-\u2755\u2757\u2795-\u2797\u27b0\u27bf\u2b1b\u2b1c\u2b50\u2b55\u2e80-\u303e\u3041-\u3247\u3250-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6b\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1d300}-\u{1d376}\u{1f200}-\u{1f265}\u{1f3cb}\u{1f3cc}\u{1f574}\u{1f575}\u{1f590}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u;

/** Columns that a line takes, counted as Prettier does. */
function displayWidth(line: string): number {
  if (/^[\x20-\x7f]*$/.test(line)) return line.length;
  let width = 0;
  // A sequence such as a family or a flag is one emoji.
  const text = line.replace(new RegExp("\\p{RGI_Emoji}", "gv"), () => {
    width += 2;
    return "";
  });
  for (const character of text) {
    if (/[\p{Cc}\p{Mn}\p{Me}]/u.test(character)) continue;
    width += WIDE.test(character) ? 2 : 1;
  }
  return width;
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
    required: ["schemaVersion", "kitVersion", "paths"],
    optional: [
      "$schema",
      "framework",
      "colorSchemes",
      "storyCoverage",
      "review",
      "templateHashes",
      "upstreamComponents",
      "disableTelemetry",
      "packageManager",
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
    (typeof value.framework !== "string" || value.framework === "")
  ) {
    errors.push('framework must be a name, such as "vite".');
  }
  if ("colorSchemes" in value) checkColorSchemes(value.colorSchemes, errors);
  if ("paths" in value) checkPaths(value.paths, errors);
  if ("storyCoverage" in value) {
    checkStoryCoverage(value.storyCoverage, errors);
  }
  if ("review" in value) checkReview(value.review, errors);
  if ("templateHashes" in value) {
    checkTemplateHashes(value.templateHashes, errors);
  }
  if ("upstreamComponents" in value) {
    checkUpstreamComponents(value.upstreamComponents, errors);
  }
  // JSON has no undefined, but a caller that builds the object may pass it.
  if (
    value.disableTelemetry !== undefined &&
    typeof value.disableTelemetry !== "boolean"
  ) {
    errors.push("disableTelemetry must be true or false.");
  }
  if (
    value.packageManager !== undefined &&
    !["npm", "pnpm", "yarn", "bun"].includes(value.packageManager as string)
  ) {
    errors.push('packageManager must be "npm", "pnpm", "yarn", or "bun".');
  }

  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, config: value as unknown as DesignKitConfig };
}

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
export const SHA_256 = /^[0-9a-f]{64}$/;
export const RELATIVE_PATH = /^(?!\/)(?![A-Za-z]:)[^\\]+$/;
export const PROJECT_PATH = /^(?!\/)(?![A-Za-z]:)(?!(.*\/)?\.\.(\/|$))[^\\]+$/;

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

/** Smallest and largest size of a preview frame, in CSS pixels. */
const DEVICE_LIMITS = {
  width: [240, 3840],
  height: [240, 4000],
} as const satisfies Record<keyof DeviceSize, readonly [number, number]>;

function checkReview(review: unknown, errors: string[]): void {
  if (!isRecord(review)) {
    errors.push("review must be an object.");
    return;
  }
  checkKeys(review, "review.", errors, {
    optional: [
      ...["breakpoints", "pages", "authorCanApprove", "remoteBindings"],
      "packageSources",
    ],
  });
  if ("breakpoints" in review) checkBreakpoints(review.breakpoints, errors);
  if ("pages" in review) checkPages(review.pages, errors);
  if ("packageSources" in review)
    checkPackageSources(review.packageSources, errors);
  for (const key of ["authorCanApprove", "remoteBindings"])
    if (key in review && typeof review[key] !== "boolean")
      errors.push(`review.${key} must be true or false.`);
}

/** A project path with at most one star. */
const SOURCE_PATTERN =
  /^(?!\/)(?![A-Za-z]:)(?!(.*\/)?\.\.(\/|$))[^\\*]*(\*[^\\*]*)?$/;
const PACKAGE = /^(@[\w.-]+\/)?[\w.-]+$/;

function checkPackageSources(packages: unknown, errors: string[]): void {
  if (!isRecord(packages)) {
    errors.push("review.packageSources must be an object of packages.");
    return;
  }
  const isPath = (value: unknown) =>
    value !== "" && matches(value, SOURCE_PATTERN);
  for (const [name, entries] of Object.entries(packages)) {
    const label = `review.packageSources[${JSON.stringify(name)}]`;
    if (!PACKAGE.test(name)) errors.push(`${label} is no name of a package.`);
    if (!isRecord(entries)) {
      errors.push(`${label} must be an object from built files to sources.`);
      continue;
    }
    for (const [built, source] of Object.entries(entries)) {
      const all = Array.isArray(source) ? source : [source];
      if (!isPath(built) || all.length === 0 || !all.every(isPath))
        errors.push(
          `${label}[${JSON.stringify(built)}] must lead from a path to a path or a list of paths. Each one is relative, has forward slashes and has at most one "*".`,
        );
    }
  }
}

function checkPages(pages: unknown, errors: string[]): void {
  if (!isRecord(pages)) {
    errors.push("review.pages must be an object from a route to a path.");
    return;
  }
  for (const [route, path] of Object.entries(pages)) {
    const label = `review.pages[${JSON.stringify(route)}]`;
    if (!SITE_PAGE.test(route))
      errors.push(`${label} must start with one slash and have no spaces.`);
    if (!matches(path, SITE_PAGE))
      errors.push(`${label} must be a path of the site, such as "/events/42".`);
  }
}

function checkBreakpoints(breakpoints: unknown, errors: string[]): void {
  if (!isRecord(breakpoints)) {
    errors.push("review.breakpoints must be an object.");
    return;
  }
  checkKeys(breakpoints, "review.breakpoints.", errors, {
    optional: DEVICE_IDS,
  });
  for (const device of DEVICE_IDS) {
    if (!(device in breakpoints)) continue;
    const label = `review.breakpoints.${device}`;
    const size = breakpoints[device];
    if (!isRecord(size)) {
      errors.push(`${label} must be an object with a width and a height.`);
      continue;
    }
    checkKeys(size, `${label}.`, errors, { required: ["width", "height"] });
    for (const key of ["width", "height"] as const) {
      if (!(key in size)) continue;
      const value = size[key];
      const [min, max] = DEVICE_LIMITS[key];
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < min ||
        value > max
      ) {
        errors.push(
          `${label}.${key} must be a whole number from ${min} to ${max}.`,
        );
      }
    }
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

/** "@acme/button", or an address without a user, a query and a fragment. */
export const COMPONENT_SOURCE =
  /^(?:@[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+|https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?)$/;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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
      optional: ["source", "version", "commit"],
    });
    if ("hash" in entry && !matches(entry.hash, SHA_256)) {
      errors.push(`${label}.hash must be a lowercase SHA-256 hash.`);
    }
    if ("shadcnVersion" in entry && !matches(entry.shadcnVersion, /[^]/)) {
      errors.push(`${label}.shadcnVersion must be a version.`);
    }
    if (
      "source" in entry &&
      entry.source !== null &&
      !matches(entry.source, COMPONENT_SOURCE)
    ) {
      errors.push(
        `${label}.source must be null, a name such as "@acme/button", or an address without a user, a query and a fragment.`,
      );
    }
    if ("version" in entry && !matches(entry.version, /[^]/)) {
      errors.push(`${label}.version must be a version.`);
    }
    if ("commit" in entry && !matches(entry.commit, FULL_COMMIT)) {
      errors.push(`${label}.commit must be the full id of a commit.`);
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
