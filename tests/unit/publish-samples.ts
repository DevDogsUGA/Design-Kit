/** Files for the tests of publishing. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReviewBundle } from "../../src/bundle/bundle-file";
import { type GateFile, idOfApp } from "../../src/gate/gate-file";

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
