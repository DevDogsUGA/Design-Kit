/**
 * Tells `design-kit mcp` where the studio of an app runs. Each studio has a file
 * of its own in `.design-kit/`, so two studios of one app do not remove each
 * other's. The token in it is only for agents.
 */
import { randomBytes } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareStateFolder } from "../core/recovery";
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
  const names = await readdir(folder).catch((error: unknown) => {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return [];
    throw error;
  });
  return names.flatMap((name) => {
    const pid = FILE.exec(name)?.[1];
    return pid === undefined
      ? []
      : [{ path: join(folder, name), pid: Number(pid) }];
  });
}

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
  // A killed studio leaves its file. A client would try it for nothing.
  for (const { path, pid } of await listFiles(appDir))
    if (pid === process.pid || !isRunning(pid)) await rm(path, { force: true });
  const path = join(folder, `studio-${process.pid}.json`);
  const address: StudioAddress = { url, token, startedAt: Date.now() };
  await writePrivate(path, `${JSON.stringify(address)}\n`);
  return () => rm(path, { force: true });
}

/**
 * The studios of an app, the newest first. A file can be left from a killed one,
 * so a caller has to try each address.
 */
export async function findStudios(appDir: string): Promise<StudioAddress[]> {
  const files = await listFiles(appDir);
  const found = await Promise.all(
    files.map(async ({ path }) => readAddress(await readText(path))),
  );
  return found
    .filter((address) => address !== null)
    .sort((a, b) => b.startedAt - a.startedAt);
}

function readAddress(text: string | null): StudioAddress | null {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (!isRecord(value)) return null;
    const { url, token, startedAt } = value;
    if (typeof url !== "string" || typeof token !== "string") return null;
    if (typeof startedAt !== "number") return null;
    // Someone could commit such a file, to get what the agent writes.
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" && hostname === "127.0.0.1"
      ? { url, token, startedAt }
      : null;
  } catch {
    return null;
  }
}
