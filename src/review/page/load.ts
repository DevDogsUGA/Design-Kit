/** Reads the files next to the page. It asks no other site. */
import { readBundle, STORYBOOK_FOLDER } from "../../bundle/bundle-file";
import {
  IMAGES_FILE_NAME,
  IMAGES_FOLDER,
  readImages,
} from "../../bundle/images-file";
import {
  type GateApp,
  type GateFile,
  readGateFile,
} from "../../gate/gate-file";
import type { ImagesState } from "./images";
import { type BundleState, bundleStateOf } from "./items";

export interface PageData {
  gate: GateFile;
  /** By the id of the app. */
  bundles: ReadonlyMap<string, BundleState>;
  /** By the id of the app. */
  images: ReadonlyMap<string, ImagesState>;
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
  const loaded = await Promise.all(
    gate.apps.map(async (app) => {
      const bundle = await loadBundle(gate, app, base, get);
      const images = await loadImages(bundle, app, base, get);
      return { id: app.id, bundle, images };
    }),
  );
  return {
    kind: "read",
    data: {
      gate,
      bundles: new Map(loaded.map(({ id, bundle }) => [id, bundle])),
      images: new Map(loaded.map(({ id, images }) => [id, images])),
    },
  };
}

async function loadImages(
  bundle: BundleState,
  app: GateApp,
  base: string,
  get: Fetch,
): Promise<ImagesState> {
  if (bundle.kind === "none") return { kind: "none" };
  const file = await readText(
    new URL(IMAGES_FILE_NAME, bundleFolder(app, base)).href,
    get,
  );
  if (file.kind === "absent") return { kind: "none" };
  const failed = (text: string): ImagesState => ({
    kind: "failed",
    reason: `The page cannot show the images before and after. ${text}`,
  });
  if (file.kind === "failed") return failed(file.error);
  const reading = readImages(file.text);
  if (reading.kind === "invalid") return failed(reading.error);
  return reading.images.head === bundle.bundle.head
    ? { kind: "read", images: reading.images }
    : failed("They are of another commit than the previews.");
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

/** The folder of the images before and after, with a slash at the end. */
export const imageFolderOf = (app: GateApp, base: string): string =>
  new URL(`${IMAGES_FOLDER}/`, bundleFolder(app, base)).href;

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
