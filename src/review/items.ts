/** The studio's list of items, from Storybook's index. */
import type { DesignKitPaths } from "../core/config";
import { STATUS_TAGS, type StatusTag } from "../core/status-tags";

export const ITEM_GROUPS = [
  "Foundations",
  "Drafts",
  "UI components",
  "Components",
  "Pages",
  "Other",
] as const;
export type ItemGroup = (typeof ITEM_GROUPS)[number];

export interface ReviewStory {
  /** Storybook's id, such as "ui-button--outline". */
  id: string;
  /** The part of the id after the item. The address uses it. */
  slug: string;
  name: string;
}

export interface ReviewItem {
  /** Storybook's component id, such as "ui-button". */
  id: string;
  name: string;
  group: ItemGroup;
  /** A docs item is an MDX page. It has one entry and no props. */
  kind: "component" | "docs";
  /** Path of the story or MDX file, relative to the app directory. */
  file: string;
  /** Other story files with the same component id, sorted. They block Approve. */
  otherFiles: string[];
  status: StatusTag | null;
  stories: [ReviewStory, ...ReviewStory[]];
  /**
   * False while only designs of the item exist. Then `file` and `stories` are
   * those of its first design.
   */
  isBuilt: boolean;
  /** How each design in design-review.json shows this item. */
  versions: ItemVersion[];
}

export interface ItemVersion {
  /** Design id. */
  design: string;
  file: string;
  stories: [ReviewStory, ...ReviewStory[]];
}

interface IndexEntry {
  id: string;
  type: "story" | "docs";
  title: string;
  name: string;
  importPath: string;
  tags: string[];
  /** "test" for a test that belongs to a story. */
  subtype?: unknown;
}

/** Storybook's tags for a page that a person wrote in MDX. */
const WRITTEN_TAGS = ["attached-mdx", "unattached-mdx"];

function isEntry(value: unknown): value is IndexEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    (entry.type === "story" || entry.type === "docs") &&
    (["id", "title", "name", "importPath"] as const).every(
      (key) => typeof entry[key] === "string",
    ) &&
    Array.isArray(entry.tags) &&
    entry.tags.every((tag) => typeof tag === "string")
  );
}

/**
 * Groups the entries of Storybook's index.json by component. It leaves out the
 * docs page that Storybook writes for each component, because that page repeats
 * the component's stories. Throws when `index` is not a Storybook index.
 */
export function listItems(
  index: unknown,
  paths: Pick<
    DesignKitPaths,
    "draft" | "ui" | "components" | "routes" | "foundations"
  >,
): ReviewItem[] {
  const entries =
    typeof index === "object" && index !== null && "entries" in index
      ? index.entries
      : null;
  if (typeof entries !== "object" || entries === null)
    throw new Error("Storybook's index.json has no entries.");

  const items = new Map<string, ReviewItem>();
  for (const entry of Object.values(entries).filter(isEntry)) {
    // A written page can have the "autodocs" tag too, from its component or from
    // the project.
    const written =
      entry.type === "docs" &&
      (!entry.tags.includes("autodocs") ||
        WRITTEN_TAGS.some((tag) => entry.tags.includes(tag)));
    if (entry.type === "docs" && !written) continue;
    if (entry.subtype === "test") continue;
    const split = entry.id.lastIndexOf("--");
    if (split < 1) continue;
    const story = {
      id: entry.id,
      slug: entry.id.slice(split + 2),
      name: entry.name,
    };
    // A written docs page can share its title with a component.
    const component = entry.id.slice(0, split);
    const id = written ? entry.id : component;
    const file = entry.importPath.replace(/^\.\//, "");
    const item = items.get(id);
    if (item) {
      item.stories.push(story);
      if (file !== item.file && !item.otherFiles.includes(file)) {
        item.otherFiles.push(file);
        item.otherFiles.sort();
      }
      continue;
    }
    const title = entry.title.split("/").at(-1)?.trim() || entry.title;
    items.set(id, {
      id,
      // A page of a component has the component's title.
      name: entry.tags.includes("attached-mdx")
        ? `${title}: ${entry.name}`
        : title,
      group: groupOf(file, paths),
      kind: written ? "docs" : "component",
      file,
      otherFiles: [],
      status: STATUS_TAGS.find((tag) => entry.tags.includes(tag)) ?? null,
      stories: [story],
      isBuilt: true,
      versions: [],
    });
  }
  return sortItems([...items.values()]);
}

/** By group, then by name. */
export function sortItems(items: readonly ReviewItem[]): ReviewItem[] {
  return items.toSorted(
    (a, b) =>
      ITEM_GROUPS.indexOf(a.group) - ITEM_GROUPS.indexOf(b.group) ||
      a.name.localeCompare(b.name, "en"),
  );
}

/** The folder that is deepest wins, because `components` often holds the rest. */
function groupOf(
  file: string,
  paths: Parameters<typeof listItems>[1],
): ItemGroup {
  const folders: [folder: string, group: ItemGroup][] = [
    [paths.foundations, "Foundations"],
    [paths.draft, "Drafts"],
    [paths.ui, "UI components"],
    [paths.components, "Components"],
    [paths.routes, "Pages"],
  ];
  const found = folders
    .map(([folder, group]) => ({
      folder: folder.replace(/^\.\//, "").replace(/\/+$/, ""),
      group,
    }))
    .filter(({ folder }) => file.startsWith(`${folder}/`))
    .sort((a, b) => b.folder.length - a.folder.length);
  return found[0]?.group ?? "Other";
}
