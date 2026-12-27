/**
 * The comment with links to the images before and after. A trusted job would post
 * it, and the code of the pull request wrote `images.json`. So every text from
 * that file is in a code span, where it cannot make a link, a mention or a row.
 */
import {
  type BundleImage,
  type BundleImages,
  IMAGE_LIMITS,
  IMAGES_FOLDER,
} from "../bundle/images-file";
import type { GateApp } from "../gate/gate-file";

/** The first line. The job finds its own comment by it. */
export const IMAGE_COMMENT_MARKER = "<!-- design-kit-images -->";

const TEXT_LENGTH = 200;

/** Null when no app has an image to speak of. */
export function formatImageComment({
  page,
  apps,
}: {
  /** The address of the published review page, with a slash at the end. */
  page: string;
  apps: readonly { app: GateApp; images: BundleImages }[];
}): string | null {
  const all = apps.flatMap(({ app, images }) =>
    images.images.map((image) => ({ app, image })),
  );
  const different = all.filter(({ image }) => image.state !== "same");
  const rows = different.slice(0, IMAGE_LIMITS.pairs);
  const same = all.length - different.length;
  const rest =
    different.length -
    rows.length +
    apps.reduce((sum, { images }) => sum + images.leftOut, 0);
  if (all.length + rest === 0) return null;
  const parts = [
    `${IMAGE_COMMENT_MARKER}\n### Images before and after`,
    ...(rows.length > 0
      ? [
          [
            "| Component | Story | Theme | Result | Images |",
            "| :-- | :-- | :-- | :-- | :-- |",
            ...rows.map(({ app, image }) => rowOf(page, app, image)),
          ].join("\n"),
        ]
      : []),
    ...(same > 0 ? [`Stories without a visible difference: ${same}.`] : []),
    ...(rest > 0 ? [`Stories that are not in this list: ${rest}.`] : []),
    `Look at the live previews on the [review page](${new URL(page).href}). The images decide nothing about the design review.`,
  ];
  return `${parts.join("\n\n")}\n`;
}

function rowOf(page: string, app: GateApp, image: BundleImage): string {
  const folder = `bundle/${encodeURIComponent(app.id)}/${IMAGES_FOLDER}/`;
  const link = (title: string, name: string) =>
    `[${title}](${new URL(folder + encodeURIComponent(name), page).href})`;
  const cells = [
    ...[asCode(image.story), asCode(image.variation), image.theme],
    ...cellsOf(image, link),
  ];
  return `| ${cells.join(" | ")} |`;
}

function cellsOf(
  image: BundleImage,
  link: (title: string, name: string) => string,
): [result: string, images: string] {
  switch (image.state) {
    case "changed":
      return [
        "Changed",
        `${link("Before", image.before)}, ${link("After", image.after)}`,
      ];
    case "same":
      return [
        "No difference",
        `${link("Before", image.before)}, ${link("After", image.after)}`,
      ];
    case "added":
      return ["New", link("After", image.after)];
    case "failed":
      return [`No image: ${asCode(image.reason)}`, ""];
  }
}

/**
 * A backtick would end the span, and a bar would end the cell even in a span, so
 * other characters take their places. A line break would end the row.
 */
function asCode(text: string): string {
  const line = text
    .replaceAll("`", "'")
    .replaceAll("|", "¦")
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
  const characters = [...line];
  const short =
    characters.length > TEXT_LENGTH
      ? `${characters.slice(0, TEXT_LENGTH).join("")}...`
      : line;
  return `\`${short || "?"}\``;
}
