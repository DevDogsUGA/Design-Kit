/**
 * Storybook makes a component id from the folder of the story, so a move can
 * change it. Then design-review.json has to name the new id.
 */
import {
  findNodeAtLocation,
  type Node as JsonNode,
  parseTree,
} from "jsonc-parser";
import { removeChild } from "../core/json-edit";
import { applyTextEdits } from "../core/stories";
import { DESIGN_FILE_NAME, type DesignFile } from "./contract";
import { parseDesignFile } from "./design-file";

/** Folders relative to the app directory, with forward slashes. */
interface Folders {
  draft: string;
  ui: string;
}

/**
 * The likely id after a draft moved to the `ui` folder. Storybook makes an id
 * from the path unless the story sets a title or an id. Only its next index has
 * the real one.
 */
export function idAfterMove(id: string, folders: Folders): string {
  const { draft, ui } = differentParts(folders);
  const from = `${slug(draft)}-`;
  const at = `-${id}`.indexOf(`-${from}`);
  return from === "-" || at === -1
    ? id
    : id.slice(0, at) +
        (slug(ui) && `${slug(ui)}-`) +
        id.slice(at + from.length);
}

/**
 * The ids that Storybook may give to a draft. Its main file decides which part
 * of the path is in the id.
 */
export function possibleDraftIds(name: string, folders: Folders): string[] {
  const { shared, draft } = differentParts(folders);
  return Array.from({ length: shared.length + 1 }, (_, start) =>
    slug([...shared.slice(start), ...draft, name]),
  );
}

/**
 * An id for the story of a component, without Storybook. It is the one that
 * Storybook gives to a story below `src` that sets no title and no id.
 */
export const idOfStory = (file: string): string =>
  slug(
    file
      .replace(/^(\.\/)?(src\/)?/, "")
      .replace(/\.stories\.\w+$/, "")
      .split("/"),
  ).replaceAll(/^-|-$/g, "");

function differentParts({ draft, ui }: Folders) {
  const from = draft.split("/");
  const to = ui.split("/");
  let count = 0;
  while (from[count] !== undefined && from[count] === to[count]) count += 1;
  return {
    shared: from.slice(0, count),
    draft: from.slice(count),
    ui: to.slice(count),
  };
}

const slug = (parts: readonly string[]): string =>
  parts
    .join("-")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-");

/** Every item id and component id that design-review.json names. */
export function designFileIds({ items, decisions }: DesignFile): Set<string> {
  return new Set([
    ...items.flatMap(({ id, versions }) => [id, ...Object.values(versions)]),
    ...decisions.flatMap((decision) => decision.items),
  ]);
}

/**
 * Replaces an id in the text of design-review.json, and keeps its comments and
 * its layout. When the file has an entry for the new id too, the two become one.
 */
export function renameInDesignFile(
  text: string,
  from: string,
  to: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const fail = (reason: string) => ({
    ok: false as const,
    error: `The id "${from}" becomes "${to}" with the move, and ${DESIGN_FILE_NAME} cannot follow. ${reason}`,
  });
  const parsed = parseDesignFile(text);
  if (!parsed.ok) return fail(parsed.errors.join(" "));
  const { items, decisions } = parsed.file;
  if (from === to || !designFileIds(parsed.file).has(from))
    return { ok: true, text };

  let result = text;
  decisions.forEach((decision, index) => {
    // A decision must not list an item twice.
    if (decision.items.includes(from) && decision.items.includes(to))
      result = removeChild(
        result,
        childrenAt(result, ["decisions", index, "items"]),
        decision.items.indexOf(from),
      );
  });

  const kept = items.findIndex(({ id }) => id === from);
  const other = items.findIndex(({ id }) => id === to);
  if (kept !== -1 && other !== -1) {
    const versions = items[kept]!.versions;
    const added = Object.entries(items[other]!.versions).filter(
      ([design]) => !Object.hasOwn(versions, design),
    );
    const conflict = Object.entries(items[other]!.versions).find(
      ([design, id]) =>
        Object.hasOwn(versions, design) &&
        versions[design] !== id &&
        // Both are the item itself after the move.
        !(versions[design] === from && id === to),
    );
    if (conflict)
      return fail(
        `Both items have a version for "${conflict[0]}", and the versions differ. Keep only one of the two items.`,
      );
    result = addVersions(result, kept, added);
    result = removeChild(result, childrenAt(result, ["items"]), other);
  }

  result = applyTextEdits(
    result,
    idNodes(result)
      .filter(({ value }) => value === from)
      .map(({ offset, length }) => ({
        start: offset,
        end: offset + length,
        text: JSON.stringify(to),
      })),
  );
  const renamed = parseDesignFile(result);
  return renamed.ok
    ? { ok: true, text: result }
    : fail(renamed.errors.join(" "));
}

function childrenAt(
  text: string,
  path: (string | number)[],
): readonly JsonNode[] {
  const root = parseTree(text, [], { allowTrailingComma: true });
  return (root && findNodeAtLocation(root, path)?.children) ?? [];
}

/** Adds versions after the last one of an item, in the layout of that one. */
function addVersions(
  text: string,
  item: number,
  versions: readonly [design: string, id: string][],
): string {
  if (versions.length === 0) return text;
  const entries = versions.map(
    ([design, id]) => `${JSON.stringify(design)}: ${JSON.stringify(id)}`,
  );
  const last = childrenAt(text, ["items", item, "versions"]).at(-1);
  if (!last) {
    const root = parseTree(text, [], { allowTrailingComma: true })!;
    const { offset, length } = findNodeAtLocation(root, [
      "items",
      item,
      "versions",
    ])!;
    return `${text.slice(0, offset)}{ ${entries.join(", ")} }${text.slice(offset + length)}`;
  }
  const space = /\r?\n[ \t]*$/.exec(text.slice(0, last.offset))?.[0] ?? " ";
  const end = last.offset + last.length;
  return (
    text.slice(0, end) +
    entries.map((entry) => `,${space}${entry}`).join("") +
    text.slice(end)
  );
}

/** The nodes of every id that `designFileIds` returns. */
function idNodes(text: string): JsonNode[] {
  const items = childrenAt(text, ["items"]);
  const decisions = childrenAt(text, ["decisions"]);
  return [
    ...items.flatMap((item) => [
      findNodeAtLocation(item, ["id"]),
      ...(findNodeAtLocation(item, ["versions"])?.children ?? []).map(
        ({ children }) => children?.[1],
      ),
    ]),
    ...decisions.flatMap(
      (decision) => findNodeAtLocation(decision, ["items"])?.children ?? [],
    ),
  ].filter((node) => node !== undefined);
}
