/**
 * The approval files of components that `design-kit promote` moves. They say
 * that nobody reviewed the component in the studio.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DesignKitConfig } from "../core/config";
import type { FileTransaction, RunCommand } from "../core/transaction";
import {
  approvalPath,
  formatApproval,
  isAbout,
  isReviewed,
  placeOf,
  readApprovalFiles,
} from "./approval-file";
import { idOfStory } from "./design-ids";
import { mergeDevices } from "./project";
import { readReviewer } from "./reviewer";
import { readStorySources } from "./story-files";

export interface PromotionFile {
  /** As the user typed it, such as "button". */
  name: string;
  /** After the move, relative to the app directory. */
  storyFile: string;
  item: string;
  /** Of the approval file, relative to the app directory. */
  path: string;
  /** The file of an earlier promotion. Null for a new file. */
  before: Buffer | null;
}

/**
 * Lists the files to write. A component with an approval keeps it. So does a
 * file with the same name that is damaged or about another component.
 */
export async function planPromotionFiles(
  appDir: string,
  components: readonly Pick<PromotionFile, "name" | "storyFile">[],
): Promise<PromotionFile[]> {
  const { approvals, contents } = await readApprovalFiles(appDir);
  return components.flatMap(({ name, storyFile }) => {
    const found = Object.values(approvals).filter((approval) =>
      isAbout(approval, storyFile),
    );
    if (found.some(isReviewed)) return [];
    const item = found[0]?.item ?? idOfStory(storyFile);
    const path = approvalPath(item);
    if (path === null) return [];
    const before = found[0] ? (contents.get(path) ?? null) : null;
    if (before === null && existsSync(join(appDir, path))) return [];
    return [{ name, storyFile, item, path, before }];
  });
}

/** Reads the files as they are now, so call it after the move. */
export async function writePromotionFiles(
  files: readonly PromotionFile[],
  {
    appDir,
    config,
    transaction,
    run,
  }: {
    appDir: string;
    config: DesignKitConfig;
    transaction: FileTransaction;
    run?: RunCommand;
  },
): Promise<void> {
  if (files.length === 0) return;
  const reviewer = await readReviewer(appDir, run);
  const sources = await readStorySources(appDir, config);
  const approvedAt = new Date().toISOString();
  const place = placeOf(appDir);
  for (const { name, storyFile, item, path, before } of files) {
    const file = join(appDir, path);
    const text = formatApproval(
      {
        schemaVersion: 1,
        item,
        name,
        // Without a name in Git, `promote` still has to work.
        proposedBy: reviewer.ok ? reviewer.name : "Unknown",
        approvedAt,
        reviewed: false,
        decisions: [],
        variations: [],
        devices: mergeDevices(config.review?.breakpoints),
        waived: [],
        storyFile,
        files: sources[storyFile]?.files ?? {},
      },
      place,
    );
    // The move may have changed the hashes in the old file.
    transaction.write(file, text, transaction.writes.get(file) ?? before);
  }
}
