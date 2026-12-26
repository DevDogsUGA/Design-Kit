/** What the commands say about files that a killed command left behind. */
import { relative, resolve } from "node:path";
import type { Diagnostic } from "../core/cli-types";
import {
  findOpenRecoveries,
  type KeptFile,
  type Recovery,
  recoverFiles,
} from "../core/recovery";
import { toPosixPath } from "../core/stories";

/**
 * Restores the files of a `promote`, `add`, or Approve that was killed, and says
 * what it did. Call it before anything reads the app. An error means that some
 * files could not be restored, so the command must stop.
 */
export function recoverProject(appDir: string): Diagnostic[] {
  const show = displayIn(appDir);
  return recoverFiles(appDir).flatMap((recovery): Diagnostic[] => {
    const { restored, kept, problems } = recovery;
    const name = nameOf(recovery);
    return [
      ...(restored.length > 0
        ? [
            {
              id: "recovery.restored",
              severity: "warning" as const,
              message: `${name} stopped before it was done, so these files are back to their state from before it: ${restored.map(show).join(", ")}.`,
            },
          ]
        : []),
      ...kept.map((file) => ({
        ...describeKept(file, show),
        id: "recovery.file-kept",
      })),
      ...problems.map((problem) => ({
        id: "recovery.failed",
        severity: "error" as const,
        message: `${name} stopped before it was done, and not every file could be restored. ${problem}`,
        fix: `Solve the problem and run the command again. The original files are in ${show(recovery.folder)}.`,
      })),
    ];
  });
}

/** Says what `recoverProject` would restore. Changes nothing. */
export function describeOpenRecoveries(
  appDir: string,
  fix: string,
): Diagnostic[] {
  const show = displayIn(appDir);
  return findOpenRecoveries(appDir).map((recovery) => ({
    id: "recovery.open",
    severity: "warning",
    message:
      recovery.files.length > 0
        ? `${nameOf(recovery)} stopped before it was done, so these files may be half changed: ${recovery.files.map(show).join(", ")}.`
        : `${nameOf(recovery)} stopped before it was done, and its list of files cannot be read. The original files are in ${show(recovery.folder)}.`,
    fix,
  }));
}

/** For a rollback that left a file alone, because someone else changed it. */
export function describeKeptFiles(
  appDir: string,
  command: string,
  files: readonly KeptFile[],
): Diagnostic[] {
  const show = displayIn(appDir);
  return files.map((file) => ({
    ...describeKept(file, show),
    id: `${command}.file-kept`,
  }));
}

function describeKept(
  { path, original }: KeptFile,
  show: (path: string) => string,
): Omit<Diagnostic, "id"> {
  return {
    severity: "warning",
    message: `${show(path)} has a change that Design-Kit did not make, so it stays as it is. ${
      original === null
        ? "There was no such file before the command."
        : `The version from before the command is in ${show(original)}.`
    }`,
    file: show(path),
  };
}

function nameOf({
  command,
  startedAt,
}: Pick<Recovery, "command" | "startedAt">): string {
  return command === ""
    ? "A command"
    : `The "design-kit ${command}" from ${startedAt}`;
}

function displayIn(appDir: string): (path: string) => string {
  return (path) => toPosixPath(relative(resolve(appDir), path));
}
