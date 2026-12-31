import type { Edit } from "../review/frame-messages";
import { isScript, pathOf, type PreviewFiles } from "./preview-files";

const KEPT_EDITS = 500;

/** Tells open previews which files the watcher saw. */
export function createEdits(files: PreviewFiles, tell: (edit: Edit) => void) {
  const edits: Edit[] = [];
  let page = 0;
  return {
    page: () => page,
    report(path: string) {
      const file = pathOf(path);
      if (file.includes("/node_modules/")) return;
      const addresses = files.addressesOf(file);
      // A script has its own address. Another kind of file can be inlined.
      if (addresses.length === 0 && (isScript(file) || !files.isNamed(file)))
        return;
      page += 1;
      const edit: Edit = { page, urls: addresses.length ? addresses : null };
      edits.push(edit);
      if (edits.length > KEPT_EDITS) edits.shift();
      tell(edit);
    },
    since(number: number): Edit[] | null {
      const [first] = edits;
      if (number < page && (!first || first.page > number + 1)) return null;
      return edits.filter(({ page }) => page > number);
    },
  };
}
