/** Reads the files next to the page. It asks no other site. */
import {
  BUNDLE_FILE_NAME,
  BUNDLE_LIMITS,
  readBundle,
  type ReviewBundle,
} from "../../bundle/bundle-file";
import {
  IMAGE_LIMITS,
  IMAGES_FILE_NAME,
  IMAGES_FOLDER,
  readImages,
} from "../../bundle/images-file";
import {
  GATE_FILE_LIMITS,
  type GateApp,
  type GateFile,
  type GateItem,
  readGateFile,
} from "../../gate/gate-file";
import type { ImagesState } from "./images";
import {
  type BundleState,
  bundleStateOf,
  hashOf,
  type PageItem,
  shortCommit,
} from "./items";
import {
  LONGEST_SHOWN,
  readShown,
  SHOWN_FILE_NAME,
  shownFolder,
  type ShownDigests,
} from "./shown";

export interface PageData {
  gate: GateFile;
  /** By the id of the app. */
  bundles: ReadonlyMap<string, BundleState>;
  /** By the id of the app. */
  images: ReadonlyMap<string, ImagesState>;
  /** Has no entry for an app when nobody can tell which files the page shows. */
  shown: ShownDigests;
}

export type Loading =
  | { kind: "read"; data: PageData }
  /** `error` is a whole sentence. */
  | { kind: "failed"; error: string };

/** `signal` also stops the body of the answer. */
type Fetch = (address: string, signal?: AbortSignal) => Promise<Response>;

/** `base` is the address of the page. Its folder has all the files. */
export async function loadPage(base: string, get: Fetch): Promise<Loading> {
  const file = await fetchGate(base, get);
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
  const [shown, loaded] = await Promise.all([
    fetchShown(base, get),
    Promise.all(
      gate.apps.map(async (app) => {
        const bundle = await loadBundle(gate, app, base, get);
        const images = await loadImages(gate, bundle, app, base, get);
        return { id: app.id, bundle, images };
      }),
    ),
  ]);
  return {
    kind: "read",
    data: {
      gate,
      bundles: new Map(loaded.map(({ id, bundle }) => [id, bundle])),
      images: new Map(loaded.map(({ id, images }) => [id, images])),
      shown: shown.kind === "text" ? readShown(shown.text) : new Map(),
    },
  };
}

async function loadImages(
  gate: GateFile,
  bundle: BundleState,
  app: GateApp,
  base: string,
  get: Fetch,
): Promise<ImagesState> {
  if (bundle.kind === "none") return { kind: "none" };
  const file = await readText(
    new URL(IMAGES_FILE_NAME, bundleFolder(app, base)).href,
    IMAGE_LIMITS.characters,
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
  const { images } = reading;
  if (images.head !== bundle.bundle.head)
    return failed("They are of another commit than the previews.");
  // The target branch can move on while the commit of the pull request stays.
  return images.base === gate.change.base.commit
    ? { kind: "read", images }
    : failed(
        images.base === null
          ? "They do not name the commit that they show as Before."
          : `They show the commit ${shortCommit(images.base)} as Before, and the check compared with ${shortCommit(gate.change.base.commit)}.`,
      );
}

async function loadBundle(
  gate: GateFile,
  app: GateApp,
  base: string,
  get: Fetch,
): Promise<BundleState> {
  const file = await fetchBundle(app, base, get);
  switch (file.kind) {
    case "text":
      return bundleStateOf(gate, app, readBundle(file.text));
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

// ---- A newer version

export type VersionCheck =
  | { kind: "same" }
  | { kind: "newer" }
  /** `error` has whole sentences. */
  | { kind: "failed"; error: string };

/**
 * Reads `gate.json`, the bundle of the item and `shown.json` again. A new build
 * goes to the same addresses, so a preview can show it while the page still has
 * the older hash. One file that names another version is enough, also when
 * another one cannot be read or has no end.
 */
export async function checkVersion(
  { gate, bundles, shown }: Pick<PageData, "gate" | "bundles" | "shown">,
  { story, app }: Pick<PageItem, "story" | "app">,
  base: string,
  get: Fetch,
  /** A test passes its own. */
  milliseconds = 30_000,
): Promise<VersionCheck> {
  const stopping = new AbortController();
  const getNow: Fetch = (address) => get(address, stopping.signal);
  const checks = [
    checkGate(gate, story, base, getNow),
    checkBundle(gate, bundles.get(app.id), app, base, getNow),
    checkShown(shown, app, base, getNow),
  ];
  const together = Promise.all(checks).then(
    (all): VersionCheck =>
      all.find(({ kind }) => kind === "newer") ??
      all.find(({ kind }) => kind === "failed") ?? { kind: "same" },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<VersionCheck>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          unreadable(
            `The server did not send everything within ${milliseconds / 1000} seconds.`,
          ),
        ),
      milliseconds,
    );
  });
  try {
    return await Promise.race([
      ...checks.map((check) =>
        check.then((found) => (found.kind === "newer" ? found : together)),
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
    // The browser then stops to load what nobody needs any more.
    stopping.abort();
  }
}

const unreadable = (error: string): VersionCheck => ({
  kind: "failed",
  error: `The page could not find out whether there is a newer version. ${error}`,
});

async function checkGate(
  { change, items }: GateFile,
  story: string,
  base: string,
  get: Fetch,
): Promise<VersionCheck> {
  const file = await fetchGate(base, get);
  if (file.kind === "absent") return unreadable("gate.json is gone.");
  if (file.kind === "failed") return unreadable(file.error);
  const reading = readGateFile(file.text);
  if (reading.kind === "newer") return { kind: "newer" };
  if (reading.kind === "invalid") return unreadable(reading.error);
  const { gate } = reading;
  const hashIn = (all: readonly GateItem[]) =>
    hashOf(all.find((item) => item.story === story));
  return gate.change.head === change.head &&
    hashIn(gate.items) === hashIn(items)
    ? { kind: "same" }
    : { kind: "newer" };
}

async function checkBundle(
  gate: GateFile,
  before: BundleState | undefined,
  app: GateApp,
  base: string,
  get: Fetch,
): Promise<VersionCheck> {
  const file = await fetchBundle(app, base, get);
  if (file.kind === "absent") return unreadable("The previews are gone.");
  if (file.kind === "failed") return unreadable(file.error);
  const state = bundleStateOf(gate, app, readBundle(file.text));
  if (state.kind === "none") return unreadable(state.reason);
  return before &&
    before.kind !== "none" &&
    isSameBuild(before.bundle, state.bundle)
    ? { kind: "same" }
    : { kind: "newer" };
}

/** Someone can edit the files of a bundle, and `review.json` stays the same. */
async function checkShown(
  before: ShownDigests,
  { id }: GateApp,
  base: string,
  get: Fetch,
): Promise<VersionCheck> {
  const file = await fetchShown(base, get);
  if (file.kind === "failed") return unreadable(file.error);
  const now = file.kind === "text" ? readShown(file.text).get(id) : undefined;
  return { kind: now === before.get(id) ? "same" : "newer" };
}

/** One commit can have two builds, and the later one can show something else. */
const isSameBuild = (a: ReviewBundle, b: ReviewBundle): boolean =>
  a.head === b.head &&
  a.digests.file === b.digests.file &&
  a.digests.storybook === b.digests.storybook &&
  a.digests.images === b.digests.images;

// ---- Addresses

/** The parser of `gate.json` allows no slash or dot at the start of an id. */
const bundleFolder = ({ id }: GateApp, base: string): string =>
  new URL(`bundle/${id}/`, base).href;

/** The folder of the built Storybook, with a slash at the end. */
export const storybookOf = (
  app: GateApp,
  base: string,
  shownDigest: string | null,
): string =>
  new URL(`${shownFolder(shownDigest)}/`, bundleFolder(app, base)).href;

/** The folder of the images before and after, with a slash at the end. */
export const imageFolderOf = (app: GateApp, base: string): string =>
  new URL(`${IMAGES_FOLDER}/`, bundleFolder(app, base)).href;

const fetchGate = (base: string, get: Fetch) =>
  readText(new URL("gate.json", base).href, GATE_FILE_LIMITS.characters, get);

const fetchShown = (base: string, get: Fetch) =>
  readText(new URL(SHOWN_FILE_NAME, base).href, LONGEST_SHOWN, get);

const fetchBundle = (app: GateApp, base: string, get: Fetch) =>
  readText(
    new URL(BUNDLE_FILE_NAME, bundleFolder(app, base)).href,
    BUNDLE_LIMITS.characters,
    get,
  );

/** Stops at `most` characters, because a server can send without an end. */
async function readText(
  address: string,
  most: number,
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
    const text = await readUpTo(response, most);
    return text === null
      ? {
          kind: "failed",
          error: `The file has more than ${most.toLocaleString("en")} characters.`,
        }
      : { kind: "text", text };
  } catch {
    return { kind: "failed", error: "The server did not answer." };
  }
}

/** Null when the body has more than `most` characters. */
async function readUpTo(
  { body }: Response,
  most: number,
): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    text += done ? decoder.decode() : decoder.decode(value, { stream: true });
    if (text.length > most) {
      await reader.cancel();
      return null;
    }
    if (done) return text;
  }
}
