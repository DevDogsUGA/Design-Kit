/** Files for the tests of publishing. */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReviewBundle } from "../../src/bundle/bundle-file";
import type { BundleImages } from "../../src/bundle/images-file";
import { encodePng } from "../../src/bundle/png";
import { type GateFile, idOfApp } from "../../src/gate/gate-file";
import { pictureOf } from "./image-samples";

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);

export function write(folder: string, path: string, text: string | Buffer) {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
}

export const gateFile = (
  pull = 12,
  folders: string[] = ["."],
  head: string | null = HEAD,
): GateFile => ({
  designKitGate: 1,
  host: "github",
  repository: "DevDogsUGA/x",
  change: {
    id: String(pull),
    url: `https://github.com/DevDogsUGA/x/pull/${pull}`,
    head,
    base: { branch: "main", commit: BASE },
    author: { id: "7", name: "ada" },
  },
  createdAt: "2026-12-27T10:00:00.000Z",
  authorCanApprove: false,
  apps: folders.map((folder) => ({ folder, id: idOfApp(folder) })),
  items: [],
  otherFiles: [],
  notes: [],
});

export const reviewFile = (
  path = "",
  head: string | null = HEAD,
): ReviewBundle => ({
  designKitBundle: 1,
  kitVersion: "0.6.0",
  head,
  base: BASE,
  app: { name: "web", path },
  colorSchemes: ["light"],
  devices: {
    desktop: { width: 1280, height: 800 },
    tablet: { width: 768, height: 1024 },
    phone: { width: 390, height: 844 },
  },
  design: null,
  items: [],
  storyTests: null,
  problems: [],
  storybook: { files: 1, bytes: 5 },
  digests: { file: "d".repeat(64), storybook: "e".repeat(64), images: null },
});

/** The bundle of one app, as `design-kit bundle` writes it. */
export function writeBundle(
  folder: string,
  { app = ".", head = HEAD, text = "story" }: BundleSample = {},
) {
  const id = idOfApp(app);
  const review = reviewFile(app === "." ? "" : app, head);
  write(folder, `${id}/review.json`, JSON.stringify(review));
  write(folder, `${id}/storybook/iframe.html`, text);
}

/** `images.json` with one changed variation. */
export const imagesFile = (head: string | null = HEAD): BundleImages => ({
  designKitImages: 1,
  head,
  base: BASE,
  images: [
    {
      ...{ story: "src/a.stories.tsx", variation: "plain", theme: "light" },
      ...{ device: "desktop", width: 1280, height: 800, state: "changed" },
      ...{ before: "1-before.png", after: "1-after.png" },
    },
  ],
  leftOut: 0,
  folder: { files: 2, bytes: 200 },
});

/** The images of one app, as `design-kit bundle --images` writes them. */
export function writeImages(folder: string, id = "root", head = HEAD) {
  write(folder, `${id}/images.json`, JSON.stringify(imagesFile(head)));
  for (const name of ["1-before.png", "1-after.png"])
    write(folder, `${id}/images/${name}`, encodePng(pictureOf(20, 10)));
}

interface BundleSample {
  app?: string;
  head?: string | null;
  text?: string;
}

/** A stand-in for `dist/review-page/`. */
export function writePage(folder: string) {
  write(folder, "index.html", "trusted page");
  write(folder, "assets/page.js", "trusted script");
}

/** The folder of the Storybook files in a published bundle. Its name has a hash. */
export function publishedStorybook(bundle: string): string {
  const [name = "", ...others] = readdirSync(bundle).filter((entry) =>
    /^storybook-[0-9a-f]{16}$/.test(entry),
  );
  if (name === "" || others.length > 0)
    throw new Error(`Not one Storybook in ${bundle}`);
  return join(bundle, name);
}
