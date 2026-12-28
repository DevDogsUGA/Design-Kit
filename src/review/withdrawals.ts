/**
 * What Withdraw changes besides the approval file. The tag `agreed` belongs to
 * an approval, so it goes with it. The component stays in its folder.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { addExclude } from "../cli/promote";
import { CONFIG_FILE_NAME, type DesignKitConfig } from "../core/config";
import { setStoryStatus } from "../core/stories";
import { LOADED_STORY } from "../vitest/story-coverage";
import { readMetaTags, StoryMetaError } from "../vitest/story-meta";
import {
  approvalPath,
  type FileChange,
  followChanges,
  hashSource,
  placeOf,
  readApprovalFiles,
  updateApproval,
} from "./approval-file";
import type { ApprovalFile } from "./contract";
import type { ReviewItem } from "./items";

/** The new text of a file, and the bytes that it replaces. */
export interface FileEdit {
  /** Relative to the app directory. */
  path: string;
  before: Buffer;
  text: string;
}

/**
 * Lists the edits and makes none. Throws when the story has the tag `agreed` in
 * a place where Design-Kit cannot change it.
 */
export async function planWithdrawalEdits(
  { appDir, config }: { appDir: string; config: DesignKitConfig },
  { file, kind }: Pick<ReviewItem, "file" | "kind">,
  approval: ApprovalFile,
): Promise<{ edits: FileEdit[]; changes: FileChange[] }> {
  // Approve changes no tag of a docs page either.
  if (kind === "docs" || !existsSync(join(appDir, file)))
    return { edits: [], changes: [] };
  const before = readFileSync(join(appDir, file));
  const content = before.toString("utf8");
  const tags = readTags(content, file);
  const isAgreed = tags.has("agreed");
  const text = isAgreed ? propose(content, file) : content;
  const listed =
    isAgreed || tags.has("proposed") || tags.has("open")
      ? listAsUnapproved(appDir, config, file)
      : [];
  if (text === content) return { edits: listed, changes: [] };

  const change: FileChange = {
    ...{ from: file, to: file },
    before: hashSource(before),
    after: hashSource(Buffer.from(text)),
  };
  return {
    edits: [
      { path: file, before, text },
      ...listed,
      ...(await followStory(appDir, approval, change)),
    ],
    changes: [change],
  };
}

/** Nobody can say that a story is agreed when its tags cannot be read. */
function readTags(content: string, file: string): ReadonlySet<string> {
  try {
    return readMetaTags(content, file);
  } catch (error) {
    if (error instanceof StoryMetaError) return new Set();
    throw error;
  }
}

function propose(content: string, file: string): string {
  try {
    return setStoryStatus(content, "proposed", file);
  } catch (error) {
    if (!(error instanceof StoryMetaError)) throw error;
    throw new Error(
      `Design-Kit cannot change the tag "agreed" of the story, so nothing was withdrawn. ${error.message} Set the tag in ${file} to "proposed" yourself, and withdraw the approval again.`,
      { cause: error },
    );
  }
}

/**
 * The story coverage test accepts a `ui` component with another tag than
 * `agreed` only when `storyCoverage.exclude` lists it.
 */
function listAsUnapproved(
  appDir: string,
  { paths }: DesignKitConfig,
  story: string,
): FileEdit[] {
  const component = story.replace(LOADED_STORY, ".tsx");
  const isInUi =
    posix.dirname(story) === posix.normalize(paths.ui).replace(/\/$/, "");
  const file = join(appDir, CONFIG_FILE_NAME);
  if (
    component === story ||
    !isInUi ||
    /\.(test|spec)\.tsx$/.test(basename(component)) ||
    !existsSync(join(appDir, component)) ||
    !existsSync(file)
  )
    return [];
  const before = readFileSync(file);
  const content = before.toString("utf8");
  const text = addExclude(content, component);
  return text === content ? [] : [{ path: CONFIG_FILE_NAME, before, text }];
}

/** Another item can import the story. Only its tag changed, so it stays valid. */
async function followStory(
  appDir: string,
  { item }: ApprovalFile,
  change: FileChange,
): Promise<FileEdit[]> {
  const { approvals, contents } = await readApprovalFiles(appDir);
  const place = placeOf(appDir);
  return Object.values(approvals).flatMap((approval) => {
    const files = followChanges(approval.files, [change]);
    const path = approvalPath(approval.item);
    const before = path === null ? undefined : contents.get(path);
    if (
      path === null ||
      before === undefined ||
      approval.item === item ||
      isDeepStrictEqual(files, approval.files)
    )
      return [];
    const text = updateApproval(
      before.toString("utf8"),
      { ...approval, files },
      place,
    );
    return [{ path, before, text }];
  });
}
