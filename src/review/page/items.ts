/**
 * The items on the review page of a pull request: what `gate.json` says about
 * them, joined with what the bundles show. `gate.json` comes from the trusted
 * job and decides everything here. A bundle comes from the code of the pull
 * request, so it only adds names, previews and the links between items.
 */
import type {
  BundleItem,
  BundleReading,
  ReviewBundle,
} from "../../bundle/bundle-file";
import { plainText } from "../../gate/decide";
import type { GateApp, GateFile, GateItem } from "../../gate/gate-file";
import { formatRecord } from "../../gate/record";
import { createGraph } from "../graph";
import { countPaths, fewest } from "./shared-files";

export type BundleState =
  /** It shows the commit whose review hashes `gate.json` has. */
  | { kind: "current"; bundle: ReviewBundle }
  /** `reason` is a sentence that names the commit it shows. */
  | { kind: "old"; bundle: ReviewBundle; reason: string }
  | { kind: "none"; reason: string };

export type Approval =
  | { kind: "open"; hash: string }
  /** `reason` is a whole sentence. */
  | { kind: "closed"; reason: string };

export interface PageItem {
  /** The key, exactly as in `gate.json`. */
  story: string;
  /** The same path for the screen, on one line and without hidden characters. */
  path: string;
  /** From the bundle, so it can say anything. The page shows `path` next to it. */
  name: string;
  app: GateApp;
  gate: GateItem;
  place: "review" | "other" | "removed";
  /**
   * Names of what it imports that changed too. The gate counts every import, so
   * an item can be "changed" for this reason alone. Empty for one that did not
   * change, because then nothing that it imports did.
   */
  because: string[];
  /**
   * Where the change comes from when none of its changed files is its own code:
   * `.storybook`, the names in `because` that have a change of their own, or the
   * names of the public files. Empty for an own change.
   */
  through: string[];
  /**
   * Who approved the same content below in the stack, in whole sentences. Then
   * nobody has to review it here. The person still can.
   */
  approvedBelow: string[];
  /** Who asks for a change to it below, in whole sentences. */
  requestedBelow: string[];
  shown: BundleItem | null;
  approval: Approval;
  /** False when no record can hold the path. */
  canRequest: boolean;
}

export const shortCommit = (commit: string): string => commit.slice(0, 8);

const PATH_LENGTH = 300;
export const pathText = (path: string): string => plainText(path, PATH_LENGTH);

const NO_BUNDLE: BundleState = {
  kind: "none",
  reason:
    "There are no previews of this app yet. The build of the pull request writes them.",
};

export function bundleStateOf(
  { change }: Pick<GateFile, "change">,
  { folder }: Pick<GateApp, "folder">,
  reading: BundleReading,
): BundleState {
  if (reading.kind !== "read") return { kind: "none", reason: reading.error };
  const { bundle } = reading;
  // `design-kit publish` refuses such a bundle too.
  if (bundle.app.path !== (folder === "." ? "" : folder))
    return {
      kind: "none",
      reason: "The previews in this place are of another app.",
    };
  // Two local versions without a commit are the files of one working tree.
  if (bundle.head === change.head) return { kind: "current", bundle };
  const wanted =
    change.head === null
      ? "The pull request has files without a commit."
      : `The newest commit of the pull request is ${shortCommit(change.head)}.`;
  return {
    kind: "old",
    bundle,
    reason:
      bundle.head === null
        ? `The previews name no commit. ${wanted}`
        : `The previews show the commit ${shortCommit(bundle.head)}. ${wanted}`,
  };
}

/** In the order of the page: by place, then by app, then with own changes first. */
export function listPageItems(
  gate: GateFile,
  bundles: ReadonlyMap<string, BundleState>,
): PageItem[] {
  const items = gate.apps.flatMap((app) =>
    listAppItems(
      app,
      gate.items.filter((item) => item.app === app.id),
      bundles.get(app.id) ?? NO_BUNDLE,
    ),
  );
  return PLACES.flatMap((place) => items.filter((one) => one.place === place));
}

const PLACES = ["review", "other", "removed"] as const;
const STATES: readonly GateItem["state"][] = [
  ...(["changed", "added", "unknown", "unchanged", "removed"] as const),
];

function listAppItems(
  app: GateApp,
  items: readonly GateItem[],
  state: BundleState,
): PageItem[] {
  const shown = new Map(
    state.kind === "none"
      ? []
      : state.bundle.items.map((item) => [item.story, item] as const),
  );
  const nameOf = (story: string) =>
    plainText(shown.get(story)?.name ?? "", 100) || titleOf(story);
  const graph = createGraph(
    [...shown.keys()],
    (id) => shown.get(id)?.uses ?? [],
  );
  // One search for all of them, because a bundle can have millions of links.
  const affected = graph.withUsers(
    items
      .filter((item) => placeOf(item) === "review")
      .map(({ story }) => story)
      .filter((story) => shown.has(story)),
  );
  const counts = countPaths(
    items.map(({ files }) => files.map(({ path }) => path)),
  );
  // An edit of a shared file changes many items, and an own edit few.
  const sharedBy = ({ gate: { files } }: PageItem) =>
    files.length === 0
      ? 0
      : fewest(
          files.map(({ path }) => path),
          counts,
        );
  const changedIn = new Map(
    items.map(({ story, files }) => [
      story,
      new Set(files.map(({ path }) => path)),
    ]),
  );
  /** The changed items that each changed one uses. */
  const usesOf = new Map(
    items.map((gate) => [
      gate.story,
      placeOf(gate) === "review"
        ? graph.uses(gate.story).filter((one) => affected.has(one))
        : [],
    ]),
  );
  /** Those with a file that belongs to none of the items they use. */
  const withOwnChange = new Set(
    [...usesOf].flatMap(([story, used]) => {
      const files = [...(changedIn.get(story) ?? [])];
      const isOwn =
        used.length === 0 ||
        files.length === 0 ||
        files.some(
          (path) => !used.some((one) => changedIn.get(one)?.has(path)),
        );
      return isOwn ? [story] : [];
    }),
  );
  const inApp = app.folder === "." ? "" : `${app.folder}/`;
  const settings = `${inApp}.storybook/`;
  function throughOf({ story, files }: GateItem, used: readonly string[]) {
    // A change there counts for every item, so no other item is the reason.
    if (
      files.length > 0 &&
      files.every(({ path }) => path.startsWith(settings))
    )
      return [".storybook"];
    if (withOwnChange.has(story))
      return files.every(({ path }) => path.startsWith(`${inApp}public/`))
        ? files.map(({ path }) => plainText(path.split("/").at(-1) ?? "", 100))
        : [];
    // Two items can use each other, and then none of them has an own change.
    const first = used.filter((one) => withOwnChange.has(one));
    return (first.length > 0 ? first : used).map(nameOf);
  }
  return items
    .map((gate): PageItem => {
      const { story } = gate;
      const own = placeOf(gate);
      const used = usesOf.get(story) ?? [];
      const item = shown.get(story) ?? null;
      const canRequest = own !== "removed" && fitsRecord(story);
      return {
        ...{ story, app, gate, canRequest },
        because: used.map(nameOf),
        through: own === "review" ? throughOf(gate, used) : [],
        approvedBelow: textsOf(
          "approvedBelow" in gate ? gate.approvedBelow : undefined,
        ),
        requestedBelow: textsOf(
          "requestedBelow" in gate ? gate.requestedBelow : undefined,
        ),
        path: pathText(story),
        name: nameOf(story),
        place: own,
        shown: item,
        approval: approvalOf(gate, state, item !== null, canRequest),
      };
    })
    .toSorted(
      (a, b) =>
        STATES.indexOf(a.gate.state) - STATES.indexOf(b.gate.state) ||
        Number(a.through.length > 0) - Number(b.through.length > 0) ||
        sharedBy(a) - sharedBy(b) ||
        a.name.localeCompare(b.name, "en") ||
        (a.story < b.story ? -1 : 1),
    );
}

const textsOf = (texts: readonly string[] = []): string[] =>
  texts.map((text) => plainText(text, 500));

/** After this nobody can approve anything on the page. */
export const closeApprovals = (
  items: readonly PageItem[],
  reason: string,
): PageItem[] =>
  items.map((item) =>
    item.approval.kind === "open"
      ? { ...item, approval: { kind: "closed", reason } }
      : item,
  );

/** The review hash of an item, or null when nobody can approve it. */
export const hashOf = (item: GateItem | undefined): string | null =>
  item?.state === "changed" || item?.state === "added" ? item.hash : null;

function placeOf({ state }: GateItem): "review" | "other" | "removed" {
  switch (state) {
    case "changed":
    case "added":
    case "unknown":
      return "review";
    case "unchanged":
      return "other";
    case "removed":
      return "removed";
  }
}

/** Git takes names that a record refuses, and one of them would spoil it all. */
const fitsRecord = (story: string): boolean =>
  formatRecord({
    head: null,
    items: [{ story, verdict: "changes", comments: [] }],
  }).kind === "text";

function approvalOf(
  gate: GateItem,
  state: BundleState,
  isShown: boolean,
  isWritable: boolean,
): Approval {
  const closed = (reason: string): Approval => ({ kind: "closed", reason });
  switch (gate.state) {
    case "removed":
      return closed(
        "The pull request removes this component, so it needs no approval.",
      );
    case "unchanged":
      return closed(
        "The pull request does not change this component, so it needs no approval.",
      );
    case "unknown":
      return closed(
        `Design-Kit cannot check this component, so nobody can approve it. ${gate.reasons.map((reason) => plainText(reason, 500)).join(" ")}`,
      );
    case "changed":
    case "added":
      break;
  }
  if (!isWritable)
    return closed(
      "The path of this component has characters that a review cannot hold. Rename the file.",
    );
  if (state.kind === "none") return closed(state.reason);
  if (state.kind === "old")
    return closed(`${state.reason} You can approve after the next build.`);
  return isShown
    ? { kind: "open", hash: gate.hash }
    : closed(
        "The build has no preview of this component, so you cannot approve it here.",
      );
}

/** The name of the story file, when nothing else has a name. */
function titleOf(story: string): string {
  const file = story.split("/").at(-1) ?? story;
  return plainText(file.replace(/(\.stories)?\.[^.]+$/, ""), 100) || "a file";
}
