import type {
  PrototypeAnnotation,
  PrototypeBatchGroup,
  PrototypeBatchReport,
  PrototypeVariant,
  PrototypeViewport,
} from "./types";

const FRAME_PREFIX = "dk-frame-";
const HOST_FRAME_ID = "host";

/**
 * Escapes every character outside `[A-Za-z0-9-]` as `_<hex code point>_`, and
 * every hyphen that has no letter or digit on both sides. The result never
 * contains `--`, so two different inputs never produce the same frame id.
 */
function sanitizeIdPart(value: string): string {
  return value.replace(
    /[^A-Za-z0-9-]|(?<![A-Za-z0-9])-|-(?![A-Za-z0-9])/gu,
    (character) => `_${character.codePointAt(0)!.toString(16)}_`,
  );
}

/** The DOM id of the `<iframe>` that shows a variant at a viewport. */
export function frameIdFor(variantId: string, viewportId: string): string {
  return `${FRAME_PREFIX}${sanitizeIdPart(variantId)}--${sanitizeIdPart(viewportId)}`;
}

/** Throws if two items share an id, which would give two frames one DOM id. */
export function assertUniqueIds(
  kind: "variant" | "viewport",
  items: readonly { id: string }[],
): void {
  const seen = new Set<string>();
  for (const { id } of items) {
    if (seen.has(id)) {
      throw new Error(
        `Two prototype ${kind}s have the id ${JSON.stringify(id)}. Give each ${kind} its own id.`,
      );
    }
    seen.add(id);
  }
}

/**
 * Groups annotations by the outermost frame that holds them. The frame's DOM id
 * identifies the variant and the viewport. If no id matches, the frame's URL
 * identifies only the variant. Groups follow variant order, then viewport order,
 * then unknown frames, then the host page. Empty groups are left out. Throws if
 * two variants or two viewports have the same id.
 */
export function groupAnnotationsByFrame(
  annotations: readonly PrototypeAnnotation[],
  variants: readonly PrototypeVariant[],
  viewports: readonly PrototypeViewport[],
): PrototypeBatchGroup[] {
  assertUniqueIds("variant", variants);
  assertUniqueIds("viewport", viewports);
  const known = new Map<string, PrototypeBatchGroup>();
  const byVariant = new Map<PrototypeVariant, PrototypeBatchGroup>();
  for (const variant of variants) {
    for (const viewport of viewports) {
      const frameId = frameIdFor(variant.id, viewport.id);
      known.set(frameId, { frameId, variant, viewport, annotations: [] });
    }
    byVariant.set(variant, {
      frameId: `${FRAME_PREFIX}${sanitizeIdPart(variant.id)}`,
      variant,
      annotations: [],
    });
  }
  const unknown = new Map<string, PrototypeBatchGroup>();
  const host: PrototypeBatchGroup = {
    frameId: HOST_FRAME_ID,
    isHost: true,
    annotations: [],
  };

  for (const annotation of annotations) {
    const frame = annotation.frame?.path?.[0];
    let group: PrototypeBatchGroup | undefined;
    if (!frame) {
      group = host;
    } else {
      if (frame.id) group = known.get(frame.id);
      if (!group && frame.url) {
        const variant = findVariantByUrl(frame.url, annotation.url, variants);
        if (variant) group = byVariant.get(variant);
      }
      if (!group) {
        const frameId = frame.id || frame.url || `frame-${frame.index}`;
        group = unknown.get(frameId) ?? { frameId, annotations: [] };
        unknown.set(frameId, group);
      }
    }
    group.url ??= (frame ? frame.url : annotation.url) || group.variant?.src;
    group.annotations.push(annotation);
  }

  return [
    ...variants.flatMap((variant) => [
      ...[...known.values()].filter((group) => group.variant === variant),
      byVariant.get(variant)!,
    ]),
    ...unknown.values(),
    host,
  ].filter((group) => group.annotations.length > 0);
}

/**
 * Prefers a match that includes the hash, because a hash router can serve every
 * variant from one path. The query string always counts, because Storybook
 * serves every story from `/iframe.html`.
 */
function findVariantByUrl(
  frameUrl: string,
  hostUrl: string | undefined,
  variants: readonly PrototypeVariant[],
): PrototypeVariant | undefined {
  const exact = variants.find((variant) => variant.src === frameUrl);
  if (exact) return exact;

  // Without the host URL, only the path can match a relative `src`.
  const base =
    parseUrl(hostUrl) ?? parseUrl(frameUrl) ?? new URL("http://localhost");
  const frame = parseUrl(frameUrl, base);
  if (!frame) return undefined;
  const sameDocument = variants.filter((variant) => {
    const src = parseUrl(variant.src, base);
    return (
      src !== undefined &&
      src.origin === frame.origin &&
      src.pathname === frame.pathname &&
      src.search === frame.search
    );
  });
  // With several candidates and no equal hash, any choice would be a guess.
  return (
    sameDocument.find(
      (variant) => parseUrl(variant.src, base)?.hash === frame.hash,
    ) ?? (sameDocument.length === 1 ? sameDocument[0] : undefined)
  );
}

function parseUrl(value: string | undefined, base?: URL): URL | undefined {
  if (value === undefined) return undefined;
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

/** Builds the report and the Markdown for one "Send" in Agentation. */
export function createPrototypeBatch({
  output,
  annotations,
  variants,
  viewports,
  createdAt = new Date(),
}: {
  output?: string;
  annotations: readonly PrototypeAnnotation[];
  variants: readonly PrototypeVariant[];
  viewports: readonly PrototypeViewport[];
  createdAt?: Date;
}): { report: PrototypeBatchReport; markdown: string } {
  const report: PrototypeBatchReport = {
    createdAt: createdAt.toISOString(),
    totalAnnotations: annotations.length,
    groups: groupAnnotationsByFrame(annotations, variants, viewports),
    ...(output ? { rawOutput: output } : {}),
  };
  return { report, markdown: formatPrototypeBatch(report) };
}

/** Formats a batch as Markdown for the agent that combines the variants. */
export function formatPrototypeBatch(report: PrototypeBatchReport): string {
  const sections = [
    "# Prototype feedback batch",
    `${countPins(report.totalAnnotations)}, sent ${report.createdAt}`,
    ...report.groups.map(formatGroup),
  ];
  const layoutChanges = findLayoutChanges(report.rawOutput);
  if (layoutChanges) sections.push(layoutChanges);
  sections.push(
    [
      "## Synthesis",
      "",
      "1. Lock one token layer. Do not mix tokens from two variants.",
      "2. Build the 3-layer synthesis table before you write code.",
    ].join("\n"),
  );
  return `${sections.join("\n\n")}\n`;
}

export function countPins(count: number): string {
  return `${count} ${count === 1 ? "pin" : "pins"}`;
}

/**
 * Agentation reports moved and placed elements only in its Markdown, after the
 * pins. They are not in the annotations.
 */
function findLayoutChanges(rawOutput: string | undefined): string | undefined {
  const start = rawOutput?.search(
    /^## (?:Design Layout|Wireframe: New Page|Suggested Layout Changes)/m,
  );
  return start === undefined || start < 0
    ? undefined
    : rawOutput?.slice(start).trim();
}

function formatGroup(group: PrototypeBatchGroup): string {
  const { variant, viewport } = group;
  const facts: string[] = [];
  if (variant?.summary) facts.push(`- Summary: ${oneLine(variant.summary)}`);
  const axes = Object.entries(variant?.axes ?? {});
  if (axes.length > 0) {
    facts.push(
      "- Axes:",
      ...axes.map(([axis, value]) => `  - ${oneLine(axis)}: ${oneLine(value)}`),
    );
  }
  facts.push(`- Frame id: ${code(group.frameId)}`);
  if (group.url) facts.push(`- Frame URL: ${code(group.url)}`);
  if (variant && !viewport) {
    facts.push("- Viewport: unknown. Only the URL matched this variant.");
  }

  return [
    `## ${groupHeading(group)}`,
    facts.join("\n"),
    group.annotations.map(formatPin).join("\n"),
  ].join("\n\n");
}

function groupHeading(group: PrototypeBatchGroup): string {
  const { frameId, isHost, variant, viewport } = group;
  if (variant && viewport) {
    return `${oneLine(variant.label)} (${oneLine(viewport.label)}, ${viewport.width}px)`;
  }
  if (variant) return oneLine(variant.label);
  return isHost ? "Host page" : `Unknown frame (${oneLine(frameId)})`;
}

function formatPin(annotation: PrototypeAnnotation, index: number): string {
  const marker = `${index + 1}. `;
  const indent = " ".repeat(marker.length);
  const comment = annotation.comment.trim() || "No comment.";
  const lines = [
    marker + comment.split(/\r?\n/).join(`\n${indent}`),
    annotation.reactComponents &&
      `${indent}- Components: ${code(annotation.reactComponents)}`,
    `${indent}- Element: ${code(annotation.element)}`,
    annotation.elementPath &&
      `${indent}- Path: ${code(annotation.elementPath)}`,
    annotation.selectedText &&
      `${indent}- Selected text: ${code(annotation.selectedText)}`,
    annotation.nearbyText &&
      `${indent}- Nearby text: ${code(annotation.nearbyText)}`,
  ];
  return lines.filter(Boolean).join("\n");
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** A code span whose fence is longer than any run of backticks in the text. */
function code(value: string): string {
  const text = oneLine(value);
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return fence + pad + text + pad + fence;
}
