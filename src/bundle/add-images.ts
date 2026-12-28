/** Adds the images before and after to a bundle that is almost complete. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { BrowserType } from "playwright";
import type { Diagnostic } from "../core/cli-types";
import { formatLocalCommand } from "../core/paths";
import type { DeviceSize } from "../review/project";
import {
  BUNDLE_FILE_NAME,
  readBundle,
  type ReviewBundle,
  STORYBOOK_FOLDER,
} from "./bundle-file";
import { CameraError, findPlaywright, openCamera } from "./camera";
import {
  type BundleImages,
  IMAGE_LIMITS,
  IMAGES_FILE_NAME,
  IMAGES_FOLDER,
  IMAGES_VERSION,
} from "./images-file";
import { measureFolder } from "./output-folder";
import { selectImages, type WantedImages } from "./select-images";
import { IMAGES_TIME_MS, takeImages } from "./take-images";

/**
 * A bundle without images still shows every preview, so nothing here is an
 * error. The caller writes `review.json` after this.
 */
export async function addImages({
  appDir,
  out,
  bundle,
  baseBundle,
  signal,
}: {
  appDir: string;
  /** The folder of the bundle, with its Storybook. */
  out: string;
  bundle: ReviewBundle;
  /** The folder of the bundle of the base. */
  baseBundle: string;
  signal: AbortSignal;
}): Promise<{ isWritten: boolean; diagnostics: Diagnostic[] }> {
  const folder = join(out, IMAGES_FOLDER);
  const without = (message: string, fix?: string) => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(join(out, IMAGES_FILE_NAME), { force: true });
    return {
      isWritten: false,
      diagnostics: [warning("bundle.no-images", message, fix)],
    };
  };
  try {
    const base = readBase(baseBundle, bundle);
    if (typeof base === "string")
      return without(
        `The bundle has no images before and after. ${base}`,
        "Build the bundle of the base with design-kit bundle, and pass its folder as --base-bundle.",
      );
    const wanted = selectImages(bundle, base);
    const chromium = findPlaywright(appDir);
    if (!chromium && wanted.wanted.length > 0)
      return without(
        "The bundle has no images before and after, because the app has no Playwright.",
        "Install the package playwright in the app, and then its Chromium.",
      );
    mkdirSync(folder);
    const taken = chromium
      ? await takeAll(wanted, chromium, { out, folder, baseBundle }, signal, {
          ...bundle.devices.desktop,
        })
      : { images: [], leftOut: 0 };
    const file: BundleImages = {
      designKitImages: IMAGES_VERSION,
      head: bundle.head,
      base: base.head,
      ...taken,
      folder: measureFolder(folder) ?? { files: 0, bytes: 0 },
    };
    writeFileSync(join(out, IMAGES_FILE_NAME), `${JSON.stringify(file)}\n`);
    return { isWritten: true, diagnostics: describe(file) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return without(
      `The bundle has no images before and after. ${message}`,
      error instanceof CameraError
        ? `Run "${formatLocalCommand(appDir, "playwright", "install chromium")}".`
        : undefined,
    );
  }
}

async function takeAll(
  wanted: WantedImages,
  chromium: BrowserType,
  place: { out: string; folder: string; baseBundle: string },
  signal: AbortSignal,
  size: DeviceSize,
): Promise<Pick<BundleImages, "images" | "leftOut">> {
  // Most pull requests change no component, and those need no browser.
  if (wanted.wanted.length === 0) return { images: [], leftOut: 0 };
  const camera = await openCamera({
    chromium,
    storybooks: {
      base: join(place.baseBundle, STORYBOOK_FOLDER),
      head: join(place.out, STORYBOOK_FOLDER),
    },
    size,
  });
  try {
    return await takeImages({
      ...{ wanted, camera, size, signal },
      write: (name, file) => writeFileSync(join(place.folder, name), file),
    });
  } finally {
    await camera.close();
  }
}

/** The bundle of the base, or a sentence about what is wrong with it. */
function readBase(folder: string, head: ReviewBundle): ReviewBundle | string {
  const file = join(folder, BUNDLE_FILE_NAME);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile())
    return "There is no bundle of the base.";
  const reading = readBundle(readFileSync(file, "utf8"));
  if (reading.kind !== "read") return `In the base: ${reading.error}`;
  const { bundle } = reading;
  if (!existsSync(join(folder, STORYBOOK_FOLDER, "iframe.html")))
    return "The bundle of the base has no built Storybook.";
  if (!measureFolder(join(folder, STORYBOOK_FOLDER)))
    return "The Storybook of the base has a link in it.";
  if (bundle.app.path !== head.app.path)
    return "The bundle of the base is for another app.";
  return head.base !== null && bundle.head !== head.base
    ? "The bundle of the base is for another commit than --base."
    : bundle;
}

function describe({ images, leftOut }: BundleImages): Diagnostic[] {
  const failed = images.flatMap((image) =>
    image.state === "failed"
      ? [`${image.story}, ${image.variation}, ${image.theme}: ${image.reason}`]
      : [],
  );
  const parts = [
    ...(failed.length > 0
      ? [`These variations have no images.\n${failed.join("\n")}`]
      : []),
    ...(leftOut > 0
      ? [
          `${leftOut} more variations of changed components have no images, because the command takes at most ${IMAGE_LIMITS.pairs} pairs in ${IMAGES_TIME_MS / 60_000} minutes.`,
        ]
      : []),
  ];
  return parts.map((text) => warning("bundle.images-incomplete", text));
}

const warning = (id: string, message: string, fix?: string): Diagnostic => ({
  ...{ id, severity: "warning", message },
  ...(fix !== undefined && { fix }),
});
