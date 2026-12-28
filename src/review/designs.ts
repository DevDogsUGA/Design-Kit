/** Places the designs of design-review.json in Storybook's list of items. */
import type { Decision, Design, DesignFile } from "./contract";
import {
  type ItemGroup,
  type ItemVersion,
  type ReviewItem,
  sortItems,
} from "./items";
import { own } from "./values";

export interface PlacedDesigns {
  items: ReviewItem[];
  designs: Design[];
  /** Only with items and options that exist. */
  decisions: Decision[];
  /** Ids in the file that name nothing. */
  problems: string[];
  /**
   * By item id. The problems with an option of a decision about the item, which
   * the reviewer cannot answer as it was asked, and with a design whose stories
   * are in several files. That design blocks every item of a decision that shows
   * it. Nobody can approve a blocked item.
   */
  blocked: Record<string, string[]>;
}

/** The app uses these components, so each one needs a review of its own. */
const OWN_GROUPS: readonly ItemGroup[] = [
  "UI components",
  "Components",
  "Pages",
];

/**
 * A draft that shows a design of an item leaves the list, and appears in the
 * item's `versions`. A component of the app can be a design too, and stays. An
 * item that has only designs so far joins the list.
 */
export function placeDesigns(
  listed: readonly ReviewItem[],
  file: DesignFile,
): PlacedDesigns {
  const problems: string[] = [];
  const blocked: Record<string, string[]> = {};
  const report = (where: string, text: string): string => {
    const problem = `In design-review.json, ${where} ${text}`;
    problems.push(problem);
    return problem;
  };
  const components = new Map(listed.map((item) => [item.id, item]));
  const designIds = new Set(file.designs.map(({ id }) => id));
  const planned = new Set(file.items.map(({ id }) => id));
  /** By item id. The problems with designs whose stories are in several files. */
  const split = new Map<string, string[]>();
  const items = new Map(components);

  for (const { id, name, versions: named } of file.items) {
    const where = `the item "${id}"`;
    for (const design of Object.keys(named))
      if (!designIds.has(design))
        report(
          where,
          `has a version for "${design}", which is not in designs. Add the design or remove the version.`,
        );
    const versions: ItemVersion[] = [];
    let first: ReviewItem | null = null;
    for (const { id: design } of file.designs) {
      const component = own(named, design);
      if (component === undefined) continue;
      const shown = components.get(component);
      if (!shown) {
        report(
          where,
          `names "${component}" for "${design}", but Storybook has no stories for it. Write the stories or remove the version.`,
        );
        continue;
      }
      if (shown.otherFiles.length > 0) {
        const problem = report(
          where,
          `names "${component}" for "${design}", and its stories are in ${new Intl.ListFormat("en").format([shown.file, ...shown.otherFiles])}. Put them in one file, or give each file its own title.`,
        );
        split.set(id, [...(split.get(id) ?? []), problem]);
      }
      first ??= shown;
      versions.push({ design, file: shown.file, stories: shown.stories });
      if (!planned.has(component) && !OWN_GROUPS.includes(shown.group))
        items.delete(component);
    }
    const built = components.get(id);
    if (built) items.set(id, { ...built, versions });
    else if (first)
      items.set(id, { ...first, id, name, isBuilt: false, versions });
    else
      report(
        where,
        "has no stories in Storybook, and neither has a design of it. Fix the id or write the stories.",
      );
  }

  const decisions = file.decisions.flatMap((decision): Decision[] => {
    const where = `the decision "${decision.id}"`;
    const named = decision.items.filter((id) => {
      if (items.has(id)) return true;
      report(where, `names the item "${id}", which does not exist.`);
      return false;
    });
    const options = Object.entries(decision.options).filter(([design]) => {
      if (designIds.has(design)) return true;
      const problem = report(
        where,
        `has an option for "${design}", which is not in designs. Add the design or remove the option.`,
      );
      for (const id of named) (blocked[id] ??= []).push(problem);
      return false;
    });
    const [firstItem, ...otherItems] = named;
    if (firstItem === undefined || options.length === 0) return [];
    return [
      {
        ...decision,
        items: [firstItem, ...otherItems],
        options: Object.fromEntries(options),
      },
    ];
  });

  // An approval covers the designs of every item in its decisions.
  for (const [id, texts] of split) {
    const shownIn = decisions.filter((decision) => decision.items.includes(id));
    const affected = [id, ...shownIn.flatMap((decision) => decision.items)];
    for (const other of new Set(affected))
      (blocked[other] ??= []).push(...texts);
  }

  return {
    items: sortItems([...items.values()]),
    designs: file.designs,
    decisions,
    problems,
    blocked,
  };
}
