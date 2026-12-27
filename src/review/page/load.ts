/** Reads the files next to the page. It asks no other site. */
import { readBundle, STORYBOOK_FOLDER } from "../../bundle/bundle-file";
import {
  type GateApp,
  type GateFile,
  readGateFile,
} from "../../gate/gate-file";
import { type BundleState, bundleStateOf } from "./items";

export interface PageData {
  gate: GateFile;
  /** By the id of the app. */
  bundles: ReadonlyMap<string, BundleState>;
}

export type Loading =
  | { kind: "read"; data: PageData }
  /** `error` is a whole sentence. */
  | { kind: "failed"; error: string };

type Fetch = (address: string) => Promise<Response>;

/** `base` is the address of the page. Its folder has all the files. */
export async function loadPage(base: string, get: Fetch): Promise<Loading> {
  const file = await readText(new URL("gate.json", base).href, get);
  if (file.kind !== "text")
    return {
      kind: "failed",
      error:
        file.kind === "absent"
          ? "There is no gate.json next to this page. The check of the pull request writes it."
          : `The browser could not load gate.json. ${file.error}`,
    };
  const reading = readGateFile(file.text);
  if (reading.kind !== "read") return { kind: "failed", error: reading.error };
  const { gate } = reading;
  // One app without a bundle must not hide the others.
  const bundles = await Promise.all(
    gate.apps.map(
      async (app) => [app.id, await loadBundle(gate, app, base, get)] as const,
    ),
  );
  return { kind: "read", data: { gate, bundles: new Map(bundles) } };
}

async function loadBundle(
  gate: GateFile,
  app: GateApp,
  base: string,
  get: Fetch,
): Promise<BundleState> {
  const file = await readText(
    new URL("review.json", bundleFolder(app, base)).href,
    get,
  );
  switch (file.kind) {
    case "text":
      return bundleStateOf(gate, readBundle(file.text));
    case "absent":
      return {
        kind: "none",
        reason:
          "There are no previews of this app yet. The build of the pull request writes them, so look again when it has ended.",
      };
    case "failed":
      return {
        kind: "none",
        reason: `The browser could not load the previews of this app. ${file.error}`,
      };
  }
}

/** The parser of `gate.json` allows no slash or dot at the start of an id. */
const bundleFolder = ({ id }: GateApp, base: string): string =>
  new URL(`bundle/${id}/`, base).href;

/** The folder of the built Storybook, with a slash at the end. */
export const storybookOf = (app: GateApp, base: string): string =>
  new URL(`${STORYBOOK_FOLDER}/`, bundleFolder(app, base)).href;

async function readText(
  address: string,
  get: Fetch,
): Promise<
  | { kind: "text"; text: string }
  | { kind: "absent" }
  | { kind: "failed"; error: string }
> {
  try {
    const response = await get(address);
    if (response.status === 404) return { kind: "absent" };
    if (!response.ok)
      return {
        kind: "failed",
        error: `The server answered with the status ${response.status}.`,
      };
    return { kind: "text", text: await response.text() };
  } catch {
    return { kind: "failed", error: "The server did not answer." };
  }
}
