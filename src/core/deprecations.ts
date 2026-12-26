/**
 * Finds the options that still work and will go away. `doctor` and Storybook's
 * start use it. Like version.ts, this file must stay free of `node:` imports,
 * because the /storybook entry imports it and also runs in the browser.
 */
import { type DetectionHost, findRunner } from "./version";

/** The parts of `node:fs` and `node:path` that the search uses. */
export interface DeprecationHost extends DetectionHost {
  fs: DetectionHost["fs"] & {
    readdirSync(
      path: string,
      options: { withFileTypes: true },
    ): { name: string; isFile(): boolean; isDirectory(): boolean }[];
  };
}

export interface DeprecatedUse {
  /** The diagnostic ID in `doctor`. */
  id: string;
  message: string;
  /** Relative to the app, with forward slashes. */
  file: string;
}

const ANNOTATIONS = {
  id: "storybook.annotations-deprecated",
  message: "The option annotations of createStorybookPreview() is deprecated.",
};
const CANVAS = {
  id: "prototype.canvas-deprecated",
  message: "PrototypeCanvas is deprecated.",
};
const CANVAS_MODULE = /["'`]@devdogsuga\/design-kit\/prototype["'`]/;

const PREVIEW_FILE = /^\.storybook\/preview\.[cm]?[jt]sx?$/;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const SKIPPED_FOLDERS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "storybook-static",
]);

/** What to use in place of each deprecated option. */
export const describeReplacement = (command: string): string =>
  `Compare and comment on stories in the review studio. Start it with "${command}".`;

/** Sorted by path. A file that cannot be read has no findings. */
export function findDeprecatedUses(
  host: DeprecationHost,
  appDir: string,
): DeprecatedUse[] {
  return listScripts(host, appDir).flatMap((file) => {
    let text: string;
    try {
      text = host.fs.readFileSync(host.path.join(appDir, file), "utf8");
    } catch {
      return [];
    }
    return [
      ...(PREVIEW_FILE.test(file) && usesAnnotations(text)
        ? [{ ...ANNOTATIONS, file }]
        : []),
      ...(usesCanvas(text) ? [{ ...CANVAS, file }] : []),
    ];
  });
}

/** One text for each deprecated option that the app uses. */
export function describeDeprecatedUses(
  host: DeprecationHost,
  appDir: string,
): string[] {
  const uses = findDeprecatedUses(host, appDir);
  if (uses.length === 0) return [];
  const replacement = describeReplacement(
    `${findRunner(host, appDir)} design-kit review`,
  );
  return [ANNOTATIONS, CANVAS].flatMap(({ id, message }) => {
    const files = uses.filter((use) => use.id === id).map(({ file }) => file);
    return files.length === 0
      ? []
      : [`${message} ${replacement} Used in ${files.join(", ")}.`];
  });
}

const hasPrinted = new Set<string>();

/**
 * Prints each text of `describeDeprecatedUses` once to stderr. It does nothing
 * outside development, where a build or a story test loads the same config. It
 * never throws, because a warning must not stop Storybook.
 */
export function warnAboutDeprecatedUses(appDir: string): void {
  // In files for the browser, the bundler replaces the text process.env.NODE_ENV
  // with the mode of its own build. This form keeps the value of the app.
  const { NODE_ENV } = process.env;
  if (NODE_ENV !== "development") return;
  try {
    const host: DeprecationHost = {
      fs: process.getBuiltinModule("node:fs"),
      path: process.getBuiltinModule("node:path"),
    };
    for (const text of describeDeprecatedUses(host, appDir)) {
      if (hasPrinted.has(text)) continue;
      hasPrinted.add(text);
      console.error(text);
    }
  } catch {
    // The files of the app cannot be listed.
  }
}

function listScripts({ fs, path }: DeprecationHost, appDir: string): string[] {
  const files: string[] = [];
  const visit = (folder: string) => {
    const entries = fs.readdirSync(path.join(appDir, folder), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      const isHidden = entry.name.startsWith(".") && file !== ".storybook";
      if (entry.isFile()) {
        if (SCRIPT_FILE.test(entry.name)) files.push(file);
      } else if (
        entry.isDirectory() &&
        !isHidden &&
        !SKIPPED_FOLDERS.has(entry.name)
      )
        visit(file);
    }
  };
  visit("");
  return files.sort();
}

function usesAnnotations(source: string): boolean {
  if (!source.includes("annotations")) return false;
  const code = withoutComments(source);
  return (
    /\bcreateStorybookPreview\b/.test(code) &&
    /(?<![\w$.])annotations\s*(?:,|\}|:(?!\s*false\b))/.test(
      // A quoted key counts, and other texts do not.
      withoutTexts(
        code.replaceAll(/(["'])annotations\1(?=\s*:)/g, "annotations"),
      ),
    )
  );
}

function usesCanvas(source: string): boolean {
  if (!source.includes("PrototypeCanvas")) return false;
  const code = withoutComments(source);
  return (
    CANVAS_MODULE.test(code) && /\bPrototypeCanvas\b/.test(withoutTexts(code))
  );
}

// TypeScript would read the code exactly, but the /storybook entry must not
// load it. A mistake here only adds or drops a warning.
const TEXT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/;
const TEXTS = new RegExp(TEXT, "g");
const TEXTS_AND_COMMENTS = new RegExp(
  String.raw`(${TEXT.source})|\/\/.*|\/\*[^]*?\*\/`,
  "g",
);

const withoutComments = (source: string): string =>
  source.replaceAll(TEXTS_AND_COMMENTS, (_, text?: string) => text ?? " ");
const withoutTexts = (code: string): string => code.replaceAll(TEXTS, '""');
