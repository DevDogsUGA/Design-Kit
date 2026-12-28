/**
 * The folder that GitHub Pages shows. `pr/<number>/` has the page, gate.json and
 * shown.json, which are trusted, and `bundle/`, which is not. Everything else in
 * the folder belongs to people, and stays as it is.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digestOfStorybook } from "../bundle/output-folder";
import { type GateFile, readGateFile } from "../gate/gate-file";
import { formatShown, SHOWN_FILE_NAME } from "../review/page/shown";
import type { CheckedBundle } from "./bundle-check";
import { PublishError } from "./errors";
import { formatSize, type PublishLimits, type SizedFile, walk } from "./files";

export const PULLS_FOLDER = "pr";
export const GATE_FILE_NAME = "gate.json";
const BUNDLES_FOLDER = "bundle";
/** A killed run can leave it. It is on the same disk, so a rename works. */
const STAGING_FOLDER = ".design-kit-publish";
/**
 * Without this file, GitHub builds the site with Jekyll, which leaves out names
 * that start with "_" and reads templates in the files.
 */
const NO_JEKYLL = ".nojekyll";

export type CheckedGate = GateFile & {
  change: GateFile["change"] & { head: string };
};

export interface Page {
  folder: string;
  files: SizedFile[];
}

/** The gate.json of the trusted job. */
export function readGate(file: string): { gate: CheckedGate; text: string } {
  const invalid = (message: string) =>
    new PublishError(
      "gate-invalid",
      message,
      "Pass the file that design-kit gate --out wrote.",
    );
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw invalid(
      `Nobody can read gate.json. ${error instanceof Error ? error.message : ""}`.trim(),
    );
  }
  const reading = readGateFile(text);
  if (reading.kind !== "read") throw invalid(reading.error);
  const { gate } = reading;
  const { head } = gate.change;
  if (head === null) throw invalid("This gate.json names no commit.");
  return { gate: { ...gate, change: { ...gate.change, head } }, text };
}

/** The built review page. It comes from the package, so its names are trusted. */
export function readPage(folder: string): Page {
  const invalid = (message: string) =>
    new PublishError(
      "page-invalid",
      message,
      "Pass the folder of the built review page with --page.",
    );
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw invalid(`There is no review page in ${folder}.`);
  const files: SizedFile[] = [];
  for (const { path, kind } of walk(folder)) {
    if ([GATE_FILE_NAME, SHOWN_FILE_NAME, BUNDLES_FOLDER].includes(path))
      throw invalid(`The review page has a ${path} of its own.`);
    if (kind === "other")
      throw invalid(`${path} in the review page is a link.`);
    if (kind === "file")
      files.push({ path, bytes: lstatSync(join(folder, path)).size });
  }
  if (!files.some(({ path }) => path === "index.html"))
    throw invalid(`The review page in ${folder} has no index.html.`);
  return { folder, files };
}

/** Refuses a site whose `pr` leads somewhere else, and removes an old staging. */
export function openSite(site: string): void {
  for (const folder of [site, join(site, PULLS_FOLDER)]) {
    const found = lstatSync(folder, { throwIfNoEntry: false });
    if (found ? !found.isDirectory() : folder === site)
      throw new PublishError(
        "site-invalid",
        `${folder} is ${found ? "no folder" : "missing"}.`,
        "Pass the folder of the site with --site.",
      );
  }
  rmSync(join(site, STAGING_FOLDER), { recursive: true, force: true });
}

/** The pull requests that have a folder, with the lowest number first. */
export function listPulls(site: string): number[] {
  const folder = join(site, PULLS_FOLDER);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => /^[1-9]\d{0,9}$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
}

export function removePull(site: string, pull: number): void {
  rmSync(join(site, PULLS_FOLDER, String(pull)), {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
}

/** Removes the folder of each pull request that is not in `open`. */
export function sweepSite(site: string, open: ReadonlySet<number>): number[] {
  openSite(site);
  const closed = listPulls(site).filter((pull) => !open.has(pull));
  for (const pull of closed) removePull(site, pull);
  return closed;
}

export interface PullFiles {
  gate: CheckedGate;
  /** The text of gate.json. */
  gateText: string;
  page: Page;
  bundle: CheckedBundle;
}

/**
 * Replaces the whole folder of the pull request in gate.json. The old one stays
 * until the new one is complete. It returns whether there was an old one.
 */
export function writePull(
  site: string,
  { gate, gateText, page, bundle }: PullFiles,
  limits: PublishLimits,
): { pull: number; isNew: boolean } {
  openSite(site);
  const pull = pullOf(gate);
  const pageBytes = page.files.reduce((sum, { bytes }) => sum + bytes, 0);
  checkSize(
    site,
    { pull, bytes: pageBytes + Buffer.byteLength(gateText) + bundle.bytes },
    limits,
  );

  const staging = join(site, STAGING_FOLDER);
  const next = join(staging, "new");
  const old = join(staging, "old");
  const target = join(site, PULLS_FOLDER, String(pull));
  try {
    copyFiles(page.folder, page.files, next);
    copyFiles(bundle.folder, bundle.files, join(next, BUNDLES_FOLDER));
    writeFileSync(join(next, GATE_FILE_NAME), gateText, { flag: "wx" });
    // From the copy, because the bundle can have files that nothing copies.
    const shown = gate.apps.flatMap(({ id }): [string, string][] => {
      const digest = digestOfStorybook(join(next, BUNDLES_FOLDER, id));
      return digest === null ? [] : [[id, digest]];
    });
    writeFileSync(join(next, SHOWN_FILE_NAME), formatShown(new Map(shown)), {
      flag: "wx",
    });
    mkdirSync(dirname(target), { recursive: true });
    const isNew = !lstatSync(target, { throwIfNoEntry: false });
    if (!isNew) renameSync(target, old);
    try {
      renameSync(next, target);
    } catch (error) {
      if (!isNew) renameSync(old, target);
      throw error;
    }
    if (!existsSync(join(site, NO_JEKYLL)))
      writeFileSync(join(site, NO_JEKYLL), "");
    return { pull, isNew };
  } finally {
    rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The host names a pull request with a number, and a local change without one. */
export function pullOf(gate: GateFile): number {
  const { id } = gate.change;
  if (!/^[1-9]\d{0,9}$/.test(id))
    throw new PublishError(
      "gate-invalid",
      "This gate.json is for no pull request.",
      "Pass the file that design-kit gate --host github --out wrote.",
    );
  return Number(id);
}

function copyFiles(from: string, files: readonly SizedFile[], to: string) {
  mkdirSync(to, { recursive: true });
  for (const { path } of files) {
    mkdirSync(dirname(join(to, path)), { recursive: true });
    copyFileSync(join(from, path), join(to, path));
  }
}

const NAMED_PULLS = 5;

function checkSize(
  site: string,
  next: { pull: number; bytes: number },
  { siteBytes }: PublishLimits,
): void {
  const pulls = new Map<string, number>();
  let total = next.bytes;
  const own = `${PULLS_FOLDER}/${next.pull}`;
  for (const { path, kind } of walk(site, (folder) => folder === ".git")) {
    if (kind === "folder" || path === ".git" || path.startsWith(`${own}/`))
      continue;
    const { size } = lstatSync(join(site, path));
    total += size;
    const [parent, pull] = path.split("/");
    if (parent === PULLS_FOLDER && pull !== undefined)
      pulls.set(pull, (pulls.get(pull) ?? 0) + size);
  }
  if (total <= siteBytes) return;
  pulls.set(String(next.pull), next.bytes);
  const largest = [...pulls]
    .sort(([, a], [, b]) => b - a)
    .slice(0, NAMED_PULLS)
    .map(([pull, bytes]) => `${pull} (${formatSize(bytes)})`)
    .join(", ");
  throw new PublishError(
    "site-full",
    `With pull request ${next.pull}, the site would have ${formatSize(total)}, and Design-Kit stops at ${formatSize(siteBytes)}. The largest pull requests are ${largest}.`,
    "Close pull requests that nobody needs, or remove their previews. The next build then publishes this one.",
  );
}
