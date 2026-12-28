/**
 * Paths of an approval that lead out of the app, such as
 * `../../packages/sdk/palette.css`. They belong to other packages in the same
 * Git repository. Design-Kit only ever reads those files.
 */
import { realpathSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { PROJECT_PATH } from "../core/config";
import { findGitRoot } from "../core/paths";
import { toPosixPath } from "../core/stories";

export interface Repository {
  /** Real paths, without a symbolic link in them. */
  root: string;
  app: string;
  /** The app folder from the root, such as "apps/web". Empty for the root. */
  place: string;
}

/** Null outside a Git repository. Then nothing outside the app counts. */
export function findRepository(appDir: string): Repository | null {
  const app = realpathSync.native(appDir);
  const root = findGitRoot(app);
  if (root === null) return null;
  return { root, app, place: toPosixPath(relative(root, app)) };
}

/** Folders without source code. Some systems ignore the case of a name. */
export const FOREIGN = /(^|\/)(node_modules|\.git)(\/|$)/i;

/** True for a real path in another package of the repository. */
export function isPackageFile(
  file: string,
  { root, app }: Repository,
): boolean {
  return (
    file.startsWith(root + sep) &&
    !file.startsWith(app + sep) &&
    !FOREIGN.test(toPosixPath(file.slice(root.length)))
  );
}

/** True for a path that starts outside the app. */
export const leavesApp = (path: string): boolean => path.startsWith("../");

/**
 * Checks a path from an approval file, which can come from anyone. `../` may
 * only stand at the start, and the path has to end in the repository and
 * outside the app, so that each file has one path.
 */
export function isPackagePath(path: string, place: string): boolean {
  const inside = path.replace(/^(\.\.\/)+/, "");
  if (inside === path || !PROJECT_PATH.test(inside) || inside.includes("\0"))
    return false;
  const found = posix.join(place, path);
  return (
    !found.startsWith("..") &&
    !FOREIGN.test(found) &&
    // False for a second name of the same file, such as `../a//b`, and for a
    // path that leads back into the app.
    posix.relative(place, found) === path
  );
}

/**
 * The file behind a path of an approval, or null when there is none. A link may
 * not lead out of the repository, or out of an app that is in none.
 */
export function fileAt(appDir: string, path: string): string | null {
  const repository = findRepository(appDir);
  const app = repository?.app ?? realpathSync.native(appDir);
  const isInside = leavesApp(path)
    ? repository !== null && isPackagePath(path, repository.place)
    : PROJECT_PATH.test(path) && !FOREIGN.test(path);
  if (!isInside) return null;
  const file = join(app, path);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const real = realpathSync.native(file);
  if (leavesApp(path))
    return repository && isPackageFile(real, repository) ? real : null;
  const root = repository?.root ?? app;
  return real.startsWith(root + sep) &&
    !FOREIGN.test(toPosixPath(real.slice(root.length)))
    ? file
    : null;
}

/** An import into a package of the repository that leads to no file. */
export interface MissingFile {
  /** From the root of the repository, or the import when no file is known. */
  file: string;
  package: string;
}

/** Says what to do, without a full stop. */
export const missingText = ({ file, package: name }: MissingFile): string =>
  `${file} is missing. Build ${name}`;
