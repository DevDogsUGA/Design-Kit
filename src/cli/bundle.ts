import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { addImages } from "../bundle/add-images";
import {
  BUNDLE_FILE_NAME,
  readBundle,
  STORYBOOK_FOLDER,
} from "../bundle/bundle-file";
import { buildStorybook } from "../bundle/build-storybook";
import { describeBundle } from "../bundle/describe";
import { IMAGES_FILE_NAME, IMAGES_FOLDER } from "../bundle/images-file";
import {
  describeKept,
  describeMountPoint,
  describeRecovered,
  formatBundle,
  isMountPoint,
  overlap,
  recoverOutput,
  refusalOfFolder,
  replaceFolder,
} from "../bundle/output-folder";
import { readTestReport, type TestReport } from "../bundle/test-report";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { toPosixPath } from "../core/stories";
import { shownName } from "../publish/errors";
import { formatSize, PUBLISH_LIMITS, walk } from "../publish/files";
import { findStorybook } from "../review/storybook";
import { OWN_ORIGIN } from "../storybook/review-plugin";
import { createResult, errorDiagnostic, loadProject, refuse } from "./add";
import { canLock, withFilesLock } from "./recover";

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface BundleOptions extends SharedCliOptions {
  /** Paths are relative to the current directory of the shell. */
  out: string;
  /** Full commit ids. */
  head: string | undefined;
  base: string | undefined;
  /** Origin of the review page. Without it, the bundle's own origin counts. */
  pageOrigin: string | undefined;
  /** A JSON report of Vitest. */
  storyTests: string | undefined;
  /** Null for a bundle without images before and after. */
  images: { baseBundle: string } | null;
}

/** Builds the app's Storybook and writes `review.json` next to it. */
export async function runBundle(
  options: BundleOptions,
): Promise<CommandResult> {
  const { cwd: appDir } = options;
  const result = createResult("bundle");
  const out = resolve(options.out);
  // Storybook must not build the files of a killed approval.
  const recovery = canLock(appDir)
    ? await withFilesLock(appDir, "bundle", async (found) => found)
    : [];
  if (recovery.some(({ severity }) => severity === "error"))
    return refuse(result, 1, ...recovery);
  result.diagnostics.push(...recovery);
  const project = loadProject(appDir);
  if ("diagnostic" in project) return refuse(result, 2, project.diagnostic);
  const program = findStorybook(appDir);
  if (!program)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "bundle.no-storybook",
        "Storybook is not installed in this app.",
      ),
      fix: "Run design-kit init, or install the packages in package.json.",
    });
  const report =
    options.storyTests === undefined
      ? null
      : readReport(resolve(options.storyTests), appDir);
  if (report && !report.ok)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "bundle.story-tests-invalid",
        `The report of the story tests cannot be read. ${report.error}`,
      ),
      fix: "Pass the file that vitest run --reporter=json --outputFile=<file> writes.",
    });
  // The command replaces what an earlier run wrote to `out`.
  const base = options.images && resolve(options.images.baseBundle);
  if (base !== null && overlap(out, base))
    return refuse(result, 2, {
      ...errorDiagnostic(
        "bundle.folders-overlap",
        "One of the folders --base-bundle and --out is inside the other.",
      ),
      fix: "Pass two separate folders.",
    });
  const refuseFolder = (reason: string) =>
    refuse(result, 4, {
      ...errorDiagnostic(
        "bundle.folder-not-empty",
        `The folder ${options.out} has files that this command did not write, or that someone changed. ${reason}`,
      ),
      fix: "Pass an empty or a new folder as --out, or delete this one yourself.",
    });
  // The build takes minutes, so the command also asks before it.
  if (isMountPoint(out))
    return refuse(result, 2, describeMountPoint("bundle", options.out));
  result.diagnostics.push(
    ...describeRecovered(
      "bundle",
      options.out,
      recoverOutput(out, refusalOfFolder),
    ),
  );
  const refusal = refusalOfFolder(out);
  if (refusal !== null) return refuseFolder(refusal);

  const isUpdate = existsSync(join(out, BUNDLE_FILE_NAME));
  const stopping = new AbortController();
  /** Fills a new folder. Returns the result of the command after a problem. */
  const write = async (folder: string): Promise<CommandResult | null> => {
    const storybook = join(folder, STORYBOOK_FOLDER);
    const build = await buildStorybook({
      appDir,
      program,
      output: storybook,
      origin: options.pageOrigin ?? OWN_ORIGIN,
      signal: stopping.signal,
    });
    if (build.kind === "failed")
      return refuse(
        result,
        3,
        errorDiagnostic(
          "bundle.storybook-failed",
          `Storybook did not build.\n${build.output}`,
        ),
      );
    const bundle =
      build.kind === "built"
        ? await describeBundle({
            appDir,
            config: project.config,
            head: options.head ?? null,
            base: options.base ?? null,
            storyTests: report?.tests ?? null,
            problems: report?.problems ?? [],
            storybook,
          })
        : null;
    const images =
      bundle && base !== null && !stopping.signal.aborted
        ? await addImages({
            ...{ appDir, out: folder, bundle, signal: stopping.signal },
            baseBundle: base,
          })
        : null;
    if (!bundle || stopping.signal.aborted)
      return refuse(
        result,
        1,
        errorDiagnostic(
          "bundle.stopped",
          "The command was stopped, so there is no bundle.",
        ),
      );
    const text = formatBundle(folder, bundle);
    const reading = readBundle(text);
    if (reading.kind !== "read")
      return refuse(
        result,
        1,
        errorDiagnostic("bundle.invalid", reading.error),
      );
    writeFileSync(join(folder, BUNDLE_FILE_NAME), text);
    const written = [
      ...[BUNDLE_FILE_NAME, STORYBOOK_FOLDER],
      ...(images?.isWritten ? [IMAGES_FILE_NAME, IMAGES_FOLDER] : []),
    ].map((name) => toPosixPath(relative(appDir, join(out, name))));
    result[isUpdate ? "updated" : "created"].push(...written);
    result.diagnostics.push(
      ...bundle.problems.map((message) => ({
        id: "bundle.incomplete",
        severity: "warning" as const,
        message,
      })),
      ...(images?.diagnostics ?? []),
      ...listTooLarge(storybook),
    );
    return null;
  };

  const stop = () => stopping.abort();
  for (const name of STOP_SIGNALS) process.on(name, stop);
  const replaced = await replaceFolder({
    ...{ out, refusal: refusalOfFolder, write },
  }).finally(() => {
    for (const name of STOP_SIGNALS) process.off(name, stop);
  });
  switch (replaced.kind) {
    case "written":
      result.diagnostics.push(...describeKept("bundle", replaced.kept));
      return result;
    case "failed":
      return replaced.problem;
    case "refused":
      return refuseFolder(replaced.reason);
  }
}

/** The bundle works in another place, so such a file is only a warning here. */
function listTooLarge(storybook: string): Diagnostic[] {
  const { fileBytes } = PUBLISH_LIMITS;
  return [...walk(storybook)].flatMap(({ path, kind }): Diagnostic[] => {
    if (kind !== "file") return [];
    const { size } = lstatSync(join(storybook, path));
    return size <= fileBytes
      ? []
      : [
          {
            id: "bundle.file-too-large",
            severity: "warning",
            message: `${shownName(`${STORYBOOK_FOLDER}/${path}`)} has ${formatSize(size)}, and GitHub takes no file over 100 MiB. design-kit publish refuses this bundle.`,
            fix: "Make the file smaller, or load it from another site.",
          },
        ];
  });
}

function readReport(file: string, appDir: string): TestReport {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return readTestReport(text, appDir);
}
