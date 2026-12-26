/**
 * Tells `design-kit mcp` where the studio of an app runs. Each studio has a file
 * of its own in `.design-kit/`, so two studios of one app do not remove each
 * other's. The token in it is only for agents.
 */
import { randomBytes } from "node:crypto";
import { lstat, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareStateFolder, startOf } from "../core/recovery";
import { hasCode, isRunning, readText, retryBusy } from "./lock";
import { STATE_FOLDER } from "./store";
import { isRecord } from "./values";

export interface StudioAddress {
  /** The address for agents, on this computer. */
  url: string;
  token: string;
  startedAt: number;
}

const FILE = /^studio-(\d+)\.json$/;

async function listFiles(
  appDir: string,
): Promise<{ path: string; pid: number }[]> {
  const folder = join(appDir, STATE_FOLDER);
  if (await isLink(folder)) return [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return [];
      throw error;
    },
  );
  return entries.flatMap((entry) => {
    const pid = entry.isFile() ? FILE.exec(entry.name)?.[1] : undefined;
    return pid === undefined
      ? []
      : [{ path: join(folder, entry.name), pid: Number(pid) }];
  });
}

/** True when the review of this app would be the one of another folder. */
export const hasLinkedState = (appDir: string): Promise<boolean> =>
  isLink(join(appDir, STATE_FOLDER));

export async function hasOtherStudio(appDir: string): Promise<boolean> {
  const files = await listFiles(appDir);
  return files.some(({ pid }) => pid !== process.pid && isRunning(pid));
}

/** A link can lead to the studio of another app. */
const isLink = (path: string): Promise<boolean> =>
  lstat(path).then(
    (found) => found.isSymbolicLink(),
    () => false,
  );

/** Replaces the file at once. Only this user can read it. */
export async function writePrivate(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    await retryBusy(() => rename(temporary, path));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Returns a function that removes the file again. */
export async function writeStudioFile(
  appDir: string,
  { url, token }: Pick<StudioAddress, "url" | "token">,
): Promise<() => Promise<void>> {
  const folder = prepareStateFolder(appDir);
  if (await isLink(folder))
    throw new Error(`${STATE_FOLDER} is a link. Replace it with a folder.`);
  // A killed studio leaves its file. A client would try it for nothing.
  for (const { path, pid } of await listFiles(appDir))
    if (pid === process.pid || !isRunning(pid)) await rm(path, { force: true });
  const path = join(folder, `studio-${process.pid}.json`);
  const address: StudioAddress = { url, token, startedAt: Date.now() };
  const file = { ...address, process: startOf(process.pid) };
  await writePrivate(path, `${JSON.stringify(file)}\n`);
  return () => rm(path, { force: true });
}

/**
 * The studios of an app, the newest first. A killed one leaves its file, and
 * another program can have its port and its process id now. So the process has to
 * run, and it has to be the one that wrote the file, where the system says when a
 * process began.
 */
export async function findStudios(appDir: string): Promise<StudioAddress[]> {
  const files = await listFiles(appDir);
  const found = await Promise.all(
    files
      .filter(({ pid }) => isRunning(pid))
      .map(async ({ path, pid }) => readAddress(await readText(path), pid)),
  );
  return found
    .filter((address) => address !== null)
    .sort((a, b) => b.startedAt - a.startedAt);
}

function readAddress(text: string | null, pid: number): StudioAddress | null {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (!isRecord(value)) return null;
    const { url, token, startedAt } = value;
    if (typeof url !== "string" || typeof token !== "string") return null;
    if (typeof startedAt !== "number") return null;
    // Both are null where the system does not say it.
    if (value.process !== startOf(pid)) return null;
    // Someone could commit such a file, to get what the agent writes.
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" && hostname === "127.0.0.1"
      ? { url, token, startedAt }
      : null;
  } catch {
    return null;
  }
}
