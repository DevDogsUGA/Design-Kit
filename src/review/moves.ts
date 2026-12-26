/**
 * An approval moves a draft, and the files that import it get a new import
 * path. The code stays the same, so the review of those items must stay too.
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  fileSpecifiers,
  MDX_FILE,
  SCRIPT_FILE,
  withoutQuery,
} from "../core/imports";
import { sha256 } from "../core/transaction";
import { hashSource } from "./approval-file";
import type { ReviewItem } from "./items";
import type { ItemFacts } from "./rules";

const STYLE_FILE = /\.css$/;

/** Where the source of an item was, and where it is now. */
export interface MovedSource {
  from: Pick<ItemFacts, "source" | "checkedSource">;
  to: Pick<ItemFacts, "source" | "checkedSource">;
}

/**
 * A hash of the item's files that leaves out the folder of each file and of
 * each import path. Null when a file is not the one that `facts` describe.
 */
export async function hashWithoutFolders(
  appDir: string,
  { file: story }: ReviewItem,
  facts: ItemFacts,
): Promise<string | null> {
  try {
    const files = await Promise.all(
      [...new Set([...Object.keys(facts.files), story])].map(async (path) => {
        const content = await readFile(join(appDir, path));
        const expected = facts.files[path];
        if (expected !== undefined && expected !== hashSource(content))
          throw new Error(`${path} changed.`);
        return `${posix.basename(path)} ${sha256(withoutFolders(content, path))}`;
      }),
    );
    return sha256(files.sort().join("\n"));
  } catch {
    return null;
  }
}

function withoutFolders(content: Buffer, path: string): string {
  if (![SCRIPT_FILE, MDX_FILE, STYLE_FILE].some((kind) => kind.test(path)))
    return content.toString("base64");
  const text = content.toString("utf8");
  let result = "";
  let end = 0;
  const specifiers = fileSpecifiers(text, path);
  for (const each of specifiers.sort((a, b) => a.start - b.start)) {
    const target = withoutQuery(each.text);
    result +=
      text.slice(end, each.start) +
      posix.basename(target) +
      each.text.slice(target.length);
    end = each.end;
  }
  return result + text.slice(end);
}
