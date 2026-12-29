/** Puts the result of the gate and the changed files into one `gate.json`. */
import type { Change, HostName } from "../host/types";
import type { AppItem, AppsReading } from "./apps";
import { type Decision, type DecisionLine, plainText } from "./decide";
import {
  type ChangedFile,
  type Commits,
  listChangedFiles,
  readDiffs,
  readTexts,
} from "./diff";
import {
  type FileDiff,
  GATE_FILE_LIMITS,
  GATE_FILE_VERSION,
  type GateFile,
  type GateItem,
  readGateFile,
} from "./gate-file";
import type { ReviewHash } from "./hashes";
import { describeUncovered, listNames } from "./uncovered";

/** The changed files, sorted into those of an item and the others. */
export interface Changes {
  files: ChangedFile[];
  /** By item. Paths of `files`. */
  byItem: Map<string, string[]>;
  /** What no hash covers. Whole sentences. */
  notes: string[];
}

/** `folder` is in a repository that has both commits. */
export async function readChanges(
  folder: string,
  commits: Commits,
  { items, before, after }: Pick<AppsReading, "items" | "before" | "after">,
): Promise<Changes> {
  const files = await listChangedFiles(folder, commits);
  const byPath = new Map<string, string>();
  for (const { path, oldPath } of files) {
    byPath.set(path, path);
    if (oldPath !== null && !byPath.has(oldPath)) byPath.set(oldPath, path);
  }
  const covered = new Set<string>();
  const byItem = new Map(
    items.map(({ story }) => {
      const old = filesOf(before, story);
      const now = filesOf(after, story);
      const paths = new Set<string>();
      for (const path of new Set([...old.keys(), ...now.keys()])) {
        const changed = byPath.get(path);
        if (changed === undefined) continue;
        covered.add(path);
        // A theme counts only with the parts that the item uses.
        if (old.get(path) !== now.get(path)) paths.add(changed);
      }
      return [story, [...paths].sort()] as const;
    }),
  );
  // A story that has another name now, and that the check still covers.
  const renamed = new Set(
    files.flatMap(({ path, oldPath }) =>
      oldPath !== null && Object.hasOwn(after, path) ? [oldPath] : [],
    ),
  );
  const gone = items.flatMap(({ story, state }) =>
    state === "removed" && !renamed.has(story) ? [story] : [],
  );
  return {
    files,
    byItem,
    notes: [
      // Someone can delete a story and keep the component.
      ...(gone.length > 0
        ? [
            `These stories are gone or moved out of the check: ${listNames(gone)}. Only a component with a story in a checked app needs a review, so look whether the component is gone too.`,
          ]
        : []),
      ...(await describeStatusChanges(folder, files, before, after)),
      ...(await describeUncovered(folder, files, covered)),
    ],
  };
}

/** The hash of a story leaves its status tag out, so nothing else names it. */
async function describeStatusChanges(
  folder: string,
  files: readonly ChangedFile[],
  before: Readonly<Record<string, ReviewHash>>,
  after: Readonly<Record<string, ReviewHash>>,
): Promise<string[]> {
  const stories: string[] = [];
  for (const file of files) {
    const hash = filesOf(before, file.path).get(file.path);
    if (!hash || hash !== filesOf(after, file.path).get(file.path)) continue;
    const [old, now] = await readTexts(folder, file);
    // The hash leaves out the kind of line ending too.
    const isSame =
      old?.replaceAll("\r\n", "\n") === now?.replaceAll("\r\n", "\n");
    if (!isSame) stories.push(file.path);
  }
  return stories.length > 0
    ? [
        `In these stories only the status tag changed, and that alone needs no review: ${listNames(stories)}.`,
      ]
    : [];
}

function filesOf(
  hashes: Readonly<Record<string, ReviewHash>>,
  story: string,
): Map<string, string> {
  const hash = Object.hasOwn(hashes, story) ? hashes[story] : undefined;
  return new Map(Object.entries(hash?.files ?? {}));
}

export interface GateFileOptions {
  host: HostName;
  repository: string | null;
  change: Change;
  authorCanApprove: boolean;
  reading: AppsReading;
  changes: Changes;
  decision: Pick<Decision, "notes" | "lines">;
  createdAt: Date;
}

/** Returns text that `readGateFile` accepts. */
export async function writeGateFile(
  folder: string,
  { change, reading, changes, ...options }: GateFileOptions,
): Promise<string> {
  const diffs = await readDiffs(folder, changes.files);
  let characters = 0;
  let count = 0;
  let missing = 0;
  /** Keeps the whole file below its limits. The first entries win. */
  const take = (path: string): FileDiff[] => {
    const diff = diffs.get(path);
    if (!diff) return [];
    if (count === GATE_FILE_LIMITS.files) {
      missing++;
      return [];
    }
    count++;
    if (diff.kind !== "text") return [diff];
    if (characters + diff.diff.length > GATE_FILE_LIMITS.allDiffs) {
      const { oldPath, isRemoved } = diff;
      return [
        { path, oldPath, isRemoved, kind: "left-out", reason: "too-large" },
      ];
    }
    characters += diff.diff.length;
    return [diff];
  };

  const lines = new Map(
    options.decision.lines.map((line) => [line.story, line]),
  );
  const items = reading.items.map((item) =>
    describeItem(
      item,
      reading,
      (changes.byItem.get(item.story) ?? []).flatMap(take),
      lines.get(item.story),
    ),
  );
  const listed = new Set([...changes.byItem.values()].flat());
  const otherFiles = changes.files
    .filter(({ path }) => !listed.has(path))
    .flatMap(({ path }) => take(path));
  const notes = [
    ...changes.notes,
    ...reading.notes,
    ...options.decision.notes,
    ...(missing > 0
      ? [
          `The change is too large for this list. It leaves ${missing} files out.`,
        ]
      : []),
  ];
  const { author, base, id, url, head } = change;
  const file: GateFile = {
    designKitGate: GATE_FILE_VERSION,
    host: options.host,
    repository: options.repository,
    change: {
      ...{ id, url, head, base },
      author: author && { id: author.id, name: author.name },
    },
    createdAt: options.createdAt.toISOString(),
    authorCanApprove: options.authorCanApprove,
    apps: reading.apps,
    items,
    otherFiles,
    notes: cleanTexts(notes, GATE_FILE_LIMITS.notes),
  };
  const text = `${JSON.stringify(file)}\n`;
  const read = readGateFile(text);
  if (read.kind !== "read") throw new Error(read.error);
  return text;
}

function describeItem(
  item: AppItem,
  { after }: AppsReading,
  files: FileDiff[],
  line: DecisionLine | undefined,
): GateItem {
  const { story, app } = item;
  const approvedBelow = line?.isFromBelow ? line.reasons : [];
  const requestedBelow = line?.requestedBelow ?? [];
  switch (item.state) {
    case "changed":
    case "added":
      return {
        ...{ story, app, files, state: item.state, hash: item.hash },
        ...(approvedBelow.length > 0 && {
          approvedBelow: cleanTexts(approvedBelow, GATE_FILE_LIMITS.reasons),
        }),
        ...(requestedBelow.length > 0 && {
          requestedBelow: cleanTexts(requestedBelow, GATE_FILE_LIMITS.reasons),
        }),
      };
    case "removed":
      return { story, app, files, state: item.state };
    case "unknown":
      return {
        ...{ story, app, files, state: item.state },
        reasons: cleanTexts(item.reasons, GATE_FILE_LIMITS.reasons),
      };
    case "unchanged": {
      const hash = Object.hasOwn(after, story) ? after[story] : undefined;
      return {
        ...{ story, app, files, state: item.state },
        hash: hash?.kind === "known" ? hash.hash : null,
      };
    }
  }
}

const cleanTexts = (texts: readonly string[], most: number): string[] =>
  texts
    .slice(0, most)
    .map((text) => plainText(text, GATE_FILE_LIMITS.text) || "No text.");
