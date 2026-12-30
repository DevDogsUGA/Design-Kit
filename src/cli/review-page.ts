import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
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
  describeMountPoint,
  describeRecovered,
  nameStorybook,
  type FileHashes,
  findMismatch,
  hashFiles,
  isMountPoint,
  findRunAtWork,
  measureFolder,
  overlap,
  recoverOutput,
  refusalOfEmpty,
  replaceFolder,
} from "../bundle/output-folder";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { packageRoot } from "../core/package-root";
import { toPosixPath } from "../core/stories";
import { type GateApp, type GateFile, readGateFile } from "../gate/gate-file";
import { isRecord } from "../host/values";
import { hasCode } from "../review/lock";
import { formatShown, SHOWN_FILE_NAME } from "../review/page/shown";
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
  /** Copies the built Storybook of an app. A test passes its own. */
  copy?: (from: string, to: string) => void;
  /** Reads a bundle once more after its copy. A test passes its own. */
  hash?: (folder: string) => FileHashes;
  /** As `longestWait` of a copy. A test passes its own. */
  longestWait?: number;
}

/** Longer than a build of Storybook takes. */
const LONGEST_WAIT_MS = 10 * 60_000;

const copyFolder = (from: string, to: string): void =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });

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
  if (isMountPoint(out))
    return refuse(result, 2, describeMountPoint("review-page", options.out));
  result.diagnostics.push(
    ...describeRecovered("review-page", options.out, recoverOutput(out)),
  );
  const foreign = findForeign(out);
  if (foreign !== null) return refuseFolder(foreign);

  const isNew = !existsSync(out);
  /** Returns the result of the command after a problem. */
  const write = async (
    page: string,
    signal: AbortSignal,
  ): Promise<CommandResult | null> => {
    for (const name of PAGE_FILES)
      copyFileSync(join(assets, name), join(page, name));
    writeFileSync(join(page, GATE_FILE), gate.text);
    const shown = new Map<string, string>();
    for (const app of gate.file.apps) {
      const to = join(page, BUNDLES, app.id);
      const found = await copyWhole({
        ...{ app, to, signal, copy: options.copy ?? copyFolder },
        ...{ hash: options.hash ?? hashFiles, from: join(bundles, app.id) },
        longestWait: options.longestWait ?? LONGEST_WAIT_MS,
        base: gate.file.change.base.commit,
      });
      // Node calls the listener of a stop signal only between two tasks.
      await setImmediate();
      if (signal.aborted)
        return refuse(
          result,
          1,
          errorDiagnostic(
            "review-page.stopped",
            "The command was stopped, so there is no new page.",
          ),
        );
      if (found === null) return refuse(result, 1, describeChanging(app));
      result.diagnostics.push(...found);
      const digest = nameStorybook(to);
      if (digest !== null) shown.set(app.id, digest);
    }
    writeFileSync(join(page, SHOWN_FILE_NAME), formatShown(shown));
    writeFileSync(join(page, LIST), formatList(hashFiles(page)));
    return null;
  };
  const replaced = await replaceFolder({ out, refusal: findForeign, write });
  if (replaced.kind === "failed") return replaced.problem;
  if (replaced.kind === "refused") return refuseFolder(replaced.reason);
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

/** How often the command copies a bundle that changes meanwhile. */
const COPY_TURNS = 4;
/** Between two looks at a bundle that something writes. It decides nothing. */
const PAUSE_MS = 300;

interface CopyOptions {
  app: GateApp;
  from: string;
  to: string;
  /** The commit that the check compared with. */
  base: string;
  copy: (from: string, to: string) => void;
  hash: (folder: string) => FileHashes;
  /** Milliseconds for a run that may have been stopped long ago. */
  longestWait: number;
  signal: AbortSignal;
}

/**
 * Copies the bundle of an app, all of it from one build. Someone can build it
 * again meanwhile, and then the command copies it once more. Returns null when
 * it changed each time, or after a stop signal.
 *
 * The digests in `review.json` say at once that a copy is whole. When they do
 * not fit, the command compares the copy with its source. The same files, in a
 * folder that nothing replaced since before the copy, mean that someone edited
 * the bundle before, or that its digests were never right.
 */
async function copyWhole(options: CopyOptions): Promise<Diagnostic[] | null> {
  const { from, to, app, hash, signal } = options;
  let last: BundleProblem | null = null;
  let waitingSince: number | null = null;
  for (let turn = 1; turn <= COPY_TURNS && !signal.aborted;) {
    rmSync(to, { recursive: true, force: true });
    const source = identityOf(from);
    const copied = unlessGone(() => copyOnce(options));
    if (copied?.kind === "problem") {
      // `design-kit bundle` moves the folder away before the new one comes. Its
      // work folder is there from before that until after it.
      const run = findRunAtWork(from);
      const waited = waitingSince === null ? 0 : Date.now() - waitingSince;
      if (run === "yes" || (run === "maybe" && waited < options.longestWait)) {
        if (waitingSince === null)
          process.stderr.write(
            `Waiting for the design-kit bundle that writes ${from}.\n`,
          );
        waitingSince ??= Date.now();
        last = null;
        await pause(signal);
      } else if (copied.problem === last)
        return [describe(copied.problem, app.folder, app.id)];
      // The run can have ended between the two looks, so there is one more.
      else last = copied.problem;
      continue;
    }
    last = null;
    if (copied?.mismatch === null) return copied.diagnostics;
    if (
      copied &&
      unlessGone(() => isSame(hash(from), hash(to))) &&
      source !== null &&
      identityOf(from) === source
    )
      return [
        ...copied.diagnostics,
        // The message about an image says already what is wrong.
        ...(copied.diagnostics.length > 0
          ? []
          : [describeChanged(app, copied.mismatch)]),
      ];
    turn += 1;
    await pause(signal);
  }
  return null;
}

/** Ends early after a stop signal. */
const pause = (signal: AbortSignal): Promise<void> =>
  sleep(PAUSE_MS, undefined, { signal }).catch(() => {});

/**
 * Another text after something replaced the folder. The system can give the
 * number of a deleted folder to a new one, but the time then differs.
 */
function identityOf(folder: string): string | null {
  const found = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  return found ? `${found.dev}:${found.ino}:${found.ctimeNs}` : null;
}

type Copied =
  | { kind: "problem"; problem: BundleProblem }
  /** `mismatch` is a sentence, or null for a copy that is whole. */
  | { kind: "copied"; diagnostics: Diagnostic[]; mismatch: string | null };

function copyOnce({ app, from, to, base, copy }: CopyOptions): Copied {
  const problem = copyBundle(from, to, copy);
  if (problem) return { kind: "problem", problem };
  const text = readFileSync(join(to, BUNDLE_FILE_NAME), "utf8");
  const reading = readBundle(text);
  // The page shows no previews then, and says what is wrong with the file.
  if (reading.kind !== "read")
    return { kind: "copied", diagnostics: [], mismatch: null };
  const { bundle } = reading;
  const diagnostics = copyImages(from, to, app.folder, {
    head: bundle.head,
    base,
  });
  return {
    ...{ kind: "copied", diagnostics },
    mismatch: findMismatch(to, text, bundle),
  };
}

/** Null when a file is gone that was there a moment ago. */
function unlessGone<T>(job: () => T): T | null {
  try {
    return job();
  } catch (error) {
    if (hasCode(error, "ENOENT", "ENOTDIR")) return null;
    throw error;
  }
}

/** True when the source has each file of the copy, and no other preview. */
function isSame(source: FileHashes, copied: FileHashes): boolean {
  const isPreview = (path: string) => path.startsWith(`${STORYBOOK_FOLDER}/`);
  return (
    [...copied].every(([path, hash]) => source.get(path) === hash) &&
    [...source.keys()].every((path) => !isPreview(path) || copied.has(path))
  );
}

type BundleProblem = "absent" | "refused";

/**
 * Copies only the two parts of a bundle that Design-Kit knows. The code of the
 * pull request wrote them, so a link could lead to any file of this computer.
 */
function copyBundle(
  from: string,
  to: string,
  copy: CopyOptions["copy"],
): BundleProblem | null {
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
  copy(storybook, join(to, STORYBOOK_FOLDER));
  return null;
}

/** Copies the images before and after. A wrong one leaves out only itself. */
function copyImages(
  from: string,
  to: string,
  folder: string,
  commits: { head: string | null; base: string },
): Diagnostic[] {
  const list = readImageList(from, commits);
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

const describeChanging = ({ folder }: GateApp): Diagnostic => ({
  ...errorDiagnostic(
    "review-page.bundle-changing",
    `The bundle for ${nameApp(folder)} changed each time that the command copied it, so the page could have parts of two builds. Nothing was written.`,
  ),
  fix: "Wait until design-kit bundle has ended, and run the command again.",
});

const describeChanged = (
  { folder }: GateApp,
  mismatch: string,
): Diagnostic => ({
  id: "review-page.bundle-changed",
  severity: "warning",
  message: `The bundle for ${nameApp(folder)} does not fit its ${BUNDLE_FILE_NAME}. ${mismatch} The page has the files as they are now.`,
  fix: "Build the bundle again with design-kit bundle, unless you changed it on purpose.",
});

function describe(
  problem: BundleProblem,
  folder: string,
  id: string,
): Diagnostic {
  const app = nameApp(folder);
  return problem === "absent"
    ? {
        id: "review-page.no-bundle",
        severity: "warning",
        message: `There is no bundle for ${app}, so the page shows no previews of it.`,
        fix: `Run design-kit bundle in the app with --out <folder>/${id}, and pass the folder as --bundle. When it still runs on another computer, wait until it has ended, and run this command again.`,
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
    ? refusalOfEmpty(out)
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
