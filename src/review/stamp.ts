import { statSync } from "node:fs";

/**
 * Changes with every write. The time of a change is part of it, because a copy
 * can keep the size and the modification time. Null when there is no file.
 */
export function stampOf(file: string): string | null {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.mtimeMs} ${stat.ctimeMs} ${stat.size}` : null;
}
