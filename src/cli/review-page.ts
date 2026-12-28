import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  BUNDLE_FILE_NAME,
  BUNDLE_LIMITS,
  longestInBytes,
  readBundle,
  STORYBOOK_FOLDER,
} from "../bundle/bundle-file";
import { readImageList, refusalOfImageFile } from "../bundle/image-files";
import { IMAGES_FILE_NAME, IMAGES_FOLDER } from "../bundle/images-file";
import {
  describeKept,
  type FileHashes,
  hashFiles,
  measureFolder,
  overlap,
  replaceFolder,
} from "../bundle/output-folder";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { packageRoot } from "../core/package-root";
import { toPosixPath } from "../core/stories";
import { type GateFile, readGateFile } from "../gate/gate-file";
import { isRecord } from "../host/values";
import { createResult, errorDiagnostic, refuse } from "./add";

const PAGE_FILES = ["index.html", "page.js", "page.css", "studio.css"] as const;
const GATE_FILE = "gate.json";
const BUNDLES = "bundle";
/** Path to SHA-256 of every file that the command wrote, for its next run. */
const LIST = "written-files.json";

export interface ReviewPageOptions extends SharedCliOptions {
  /** Paths are relative to the current directory of the shell. */
  gate: string;
  /** The folder with one bundle for each app, by the id of the app. */
  bundle: string;
  out: string;
  /** Folder with the built page. A test passes its own. */
  assets?: string;
}

/** Puts the static page for the review of a pull request together. */
export async function runReviewPage(
  options: ReviewPageOptions,
): Promise<CommandResult> {
  const result = createResult("review-page");
  const out = resolve(options.out);
  const bundles = resolve(options.bundle);
  const assets = options.assets ?? join(packageRoot(), "dist/review-page");

  const gate = readGate(options.gate);
  if (typeof gate === "string")
    return refuse(result, 2, {
      ...errorDiagnostic("review-page.gate-invalid", gate),
      file: options.gate,
      fix: "Pass the gate.json that the check of the pull request wrote.",
    });
  // Replacing the output would delete the bundles, or copy them into themselves.
  if (overlap(out, bundles))
    return refuse(result, 2, {
      ...errorDiagnostic(
        "review-page.folders-overlap",
        "One of the folders --bundle and --out is inside the other.",
      ),
      fix: "Pass two separate folders.",
    });
  const refuseFolder = (reason: string) =>
    refuse(result, 4, {
      ...errorDiagnostic(
        "review-page.folder-not-empty",
        `The folder ${options.out} has files that this command did not write, or that someone changed. ${reason}`,
      ),
      fix: "Pass an empty or a new folder as --out, or delete this one yourself.",
    });
  const foreign = findForeign(out);
  if (foreign !== null) return refuseFolder(foreign);

  const isNew = !existsSync(out);
  const write = async (page: string): Promise<null> => {
    for (const name of PAGE_FILES)
      copyFileSync(join(assets, name), join(page, name));
    writeFileSync(join(page, GATE_FILE), gate.text);
    for (const { id, folder } of gate.file.apps) {
      const [from, to] = [join(bundles, id), join(page, BUNDLES, id)];
      const problem = copyBundle(from, to);
      if (problem) result.diagnostics.push(describe(problem, folder, id));
      else {
        const { commit } = gate.file.change.base;
        result.diagnostics.push(...copyImages(from, to, folder, commit));
      }
    }
    writeFileSync(join(page, LIST), formatList(hashFiles(page)));
    return null;
  };
  const replaced = await replaceFolder({ out, refusal: findForeign, write });
  if (replaced.kind === "refused") return refuseFolder(replaced.reason);
  if (replaced.kind === "written")
    result.diagnostics.push(...describeKept("review-page", replaced.kept));
  result[isNew ? "created" : "updated"].push(
    toPosixPath(relative(options.cwd, out)) || ".",
  );
  result.nextSteps.push(
    `Open the folder through a web server that sends the header "Access-Control-Allow-Origin: *", because the previews have no access to the page. For example: npx http-server ${options.out} --cors -a 127.0.0.1 -c-1`,
  );
  return result;
}

/** The text goes to the page as it is. Returns what is wrong as a sentence. */
function readGate(path: string): { text: string; file: GateFile } | string {
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch (error) {
    return `Nobody can read the file. ${error instanceof Error ? error.message : ""}`.trim();
  }
  const reading = readGateFile(text);
  return reading.kind === "read" ? { text, file: reading.gate } : reading.error;
}

// ---- The bundles

/**
 * Copies only the two parts of a bundle that Design-Kit knows. The code of the
 * pull request wrote them, so a link could lead to any file of this computer.
 */
function copyBundle(from: string, to: string): "absent" | "refused" | null {
  const found = lstatSync(from, { throwIfNoEntry: false });
  if (!found) return "absent";
  // Node throws when a file is in the place of the folder of another one.
  if (!found.isDirectory()) return "refused";
  const file = lstatSync(join(from, BUNDLE_FILE_NAME), {
    throwIfNoEntry: false,
  });
  const storybook = join(from, STORYBOOK_FOLDER);
  if (
    !file?.isFile() ||
    file.size > longestInBytes(BUNDLE_LIMITS.characters) ||
    !existsSync(storybook) ||
    !measureFolder(storybook)
  )
    return "refused";
  mkdirSync(to, { recursive: true });
  copyFileSync(join(from, BUNDLE_FILE_NAME), join(to, BUNDLE_FILE_NAME));
  cpSync(storybook, join(to, STORYBOOK_FOLDER), {
    recursive: true,
    verbatimSymlinks: true,
  });
  return null;
}

/** Copies the images before and after. A wrong one leaves out only itself. */
function copyImages(
  from: string,
  to: string,
  folder: string,
  /** The commit that the check compared with. */
  base: string,
): Diagnostic[] {
  const reading = readBundle(
    readFileSync(join(from, BUNDLE_FILE_NAME), "utf8"),
  );
  // The page says what is wrong with such a file.
  if (reading.kind !== "read") return [];
  const list = readImageList(from, { head: reading.bundle.head, base });
  if (list.kind === "none") return [];
  if (list.kind === "refused")
    return [
      describeImages(
        `The images of ${nameApp(folder)} are left out. About ${IMAGES_FILE_NAME}: ${list.reason}.`,
      ),
    ];
  copyFileSync(join(from, IMAGES_FILE_NAME), join(to, IMAGES_FILE_NAME));
  mkdirSync(join(to, IMAGES_FOLDER));
  return [...list.names].flatMap((name) => {
    const reason = refusalOfImageFile(from, name, list.names);
    if (reason !== null)
      return [
        describeImages(
          `The image ${name} of ${nameApp(folder)} is left out, because ${reason}.`,
        ),
      ];
    const path = join(IMAGES_FOLDER, name);
    copyFileSync(join(from, path), join(to, path));
    return [];
  });
}

const describeImages = (message: string): Diagnostic => ({
  id: "review-page.images-refused",
  severity: "warning",
  message,
  fix: "Build the bundle again with design-kit bundle --images.",
});

const nameApp = (folder: string): string =>
  folder === "." ? "the app at the root" : `the app ${folder}`;

function describe(
  problem: "absent" | "refused",
  folder: string,
  id: string,
): Diagnostic {
  const app = nameApp(folder);
  return problem === "absent"
    ? {
        id: "review-page.no-bundle",
        severity: "warning",
        message: `There is no bundle for ${app}, so the page shows no previews of it.`,
        fix: `Run design-kit bundle in the app with --out <folder>/${id}, and pass the folder as --bundle.`,
      }
    : {
        id: "review-page.bundle-refused",
        severity: "warning",
        message: `The bundle for ${app} is left out. It is no folder, lacks ${BUNDLE_FILE_NAME} or ${STORYBOOK_FOLDER}, has a link in it, or its ${BUNDLE_FILE_NAME} is too large.`,
        fix: "Build the bundle again with design-kit bundle.",
      };
}

// ---- The output folder

/** The text of `written-files.json`. A folder has only one for its files. */
const formatList = (files: FileHashes): string =>
  `${JSON.stringify(
    Object.fromEntries(
      [...files]
        .filter(([path]) => path !== LIST)
        .toSorted(([a], [b]) => (a < b ? -1 : 1)),
    ),
  )}\n`;

/** Why the command must not write to `out`, or null when it may. */
function findForeign(out: string): string | null {
  const found = lstatSync(out, { throwIfNoEntry: false });
  if (!found) return null;
  if (!found.isDirectory()) return "It is not a folder.";
  if (readdirSync(out).length === 0) return null;
  const text = readList(join(out, LIST));
  const list = text === null ? null : parseList(text);
  if (!list) return `It has no ${LIST} from this command.`;
  const files = hashFiles(out);
  const other = [...files].find(
    ([path, hash]) =>
      path !== LIST && (hash === null || list.get(path) !== hash),
  );
  if (other)
    return `The command did not write ${JSON.stringify(other[0])} like this.`;
  return text === formatList(files)
    ? null
    : `Something changed ${LIST}, or deleted a file that it names.`;
}

const readList = (file: string): string | null =>
  lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, "utf8")
    : null;

function parseList(text: string): Map<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? new Map(Object.entries(value)) : null;
  } catch {
    return null;
  }
}
