/**
 * Names the changes that no review hash covers. They hold nothing back, so a
 * person has to read them. `hashes.ts` says why the hashes miss them.
 */
import { posix } from "node:path";
import { isRecord } from "../review/values";
import { type ChangedFile, readTexts } from "./diff";

const SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const PUBLIC_FILE = /(^|\/)public\//;

const KINDS: readonly { pattern: RegExp; text: string }[] = [
  {
    pattern:
      /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/,
    text: "The lockfile changed, so a package can have another version",
  },
  {
    pattern: /(^|\/)(patches|\.yarn\/patches)\/|\.patch$/,
    text: "A patch of a package changed",
  },
  {
    pattern:
      /(^|\/)(pnpm-workspace\.yaml|\.pnpmfile\.[cm]?js|\.npmrc|\.yarnrc\.yml|bunfig\.toml)$/,
    text: "The settings of the package manager changed, so a package can have another version",
  },
  {
    pattern:
      /(^|\/)((vite|postcss|tailwind)\.config\.[cm]?[jt]s|\.postcssrc(\.[a-z]+)?)$/,
    text: "The config of Vite, PostCSS or Tailwind changed",
  },
  {
    pattern: PUBLIC_FILE,
    text: "A file in a public folder changed, and no component names its address as text. Only pages can show it, or code that puts the address together",
  },
];

/** `covered` has the paths of files that a review hash covers. */
export async function describeUncovered(
  folder: string,
  files: readonly ChangedFile[],
  covered: ReadonlySet<string>,
): Promise<string[]> {
  const isOpen = ({ path, oldPath }: ChangedFile) =>
    !covered.has(path) || (oldPath !== null && !covered.has(oldPath));
  const notes = KINDS.flatMap(({ pattern, text }) => {
    const paths = files
      .filter(
        (file) =>
          isOpen(file) &&
          [file.path, file.oldPath].some(
            (path) => path !== null && pattern.test(path),
          ),
      )
      .map(({ path }) => path);
    return paths.length === 0
      ? []
      : [`${text}. No review hash covers this: ${listNames(paths)}.`];
  });
  const named = files.filter(
    (file) => PUBLIC_FILE.test(file.path) && !isOpen(file),
  );
  if (named.length > 0)
    notes.push(
      `A file in a public folder changed, and each component with its address as text needs a review. A component that puts the whole address together in code is not among them: ${listNames(named.map(({ path }) => path))}.`,
    );
  for (const file of files) {
    if (posix.basename(file.path) !== "package.json") continue;
    const changes = compareVersions(...(await readTexts(folder, file)));
    if (changes.length > 0)
      notes.push(
        `${file.path} asks for other packages or versions. No review hash covers this: ${listNames(changes)}.`,
      );
  }
  return notes;
}

const MOST_NAMES = 10;

export const listNames = (names: readonly string[]): string =>
  names.length > MOST_NAMES
    ? `${names.slice(0, MOST_NAMES).join(", ")} and ${names.length - MOST_NAMES} more`
    : names.join(", ");

function compareVersions(
  before: string | null,
  after: string | null,
): string[] {
  const [old, now] = [readRanges(before), readRanges(after)];
  return [...new Set([...old.keys(), ...now.keys()])].sort().flatMap((name) => {
    const [from, to] = [old.get(name), now.get(name)];
    if (from === to) return [];
    if (from === undefined) return [`${name} ${to} is new`];
    return [
      to === undefined ? `${name} is gone` : `${name} from ${from} to ${to}`,
    ];
  });
}

/** Empty for a file that is no valid package.json. */
function readRanges(text: string | null): Map<string, string> {
  const ranges = new Map<string, string>();
  let manifest: unknown;
  try {
    manifest = JSON.parse(text ?? "");
  } catch {
    return ranges;
  }
  if (!isRecord(manifest)) return ranges;
  for (const section of SECTIONS) {
    const entries = manifest[section];
    if (!isRecord(entries)) continue;
    for (const [name, range] of Object.entries(entries)) {
      if (typeof range !== "string") continue;
      const known = ranges.get(name);
      ranges.set(
        name,
        known === undefined || known === range
          ? range
          : `${known} and ${range}`,
      );
    }
  }
  for (const key of ["overrides", "resolutions", "pnpm"]) {
    const value = manifest[key];
    if (value !== undefined) ranges.set(`"${key}"`, JSON.stringify(value));
  }
  return ranges;
}
