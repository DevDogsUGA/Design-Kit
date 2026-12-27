/** Reads design-review.json, which agents write and people commit. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, type ParseError, printParseErrorCode } from "jsonc-parser";
import { DESIGN_FILE_NAME, type DesignFile } from "./contract";
import { type DesignFileValidation, validateDesignFile } from "./design-check";

export { type DesignFileValidation, validateDesignFile };

export const EMPTY_DESIGN_FILE: DesignFile = {
  schemaVersion: 1,
  designs: [],
  items: [],
  decisions: [],
};

export interface DesignFileResult {
  file: DesignFile;
  /** What is wrong with the file. The rules then block every approval. */
  problem: string | null;
}

/**
 * Returns a function that reads the file again on each call. While the file is
 * invalid, it keeps the last valid content, because an agent may be writing.
 */
export function createDesignFileReader(
  appDir: string,
): () => Promise<DesignFileResult> {
  const path = join(appDir, DESIGN_FILE_NAME);
  let lastText: string | null = null;
  let last: DesignFileResult = { file: EMPTY_DESIGN_FILE, problem: null };
  return async () => {
    let text: string | null;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      const isMissing =
        error instanceof Error && "code" in error && error.code === "ENOENT";
      if (!isMissing) throw error;
      text = null;
    }
    if (text === lastText) return last;
    lastText = text;
    if (text === null) {
      last = { file: EMPTY_DESIGN_FILE, problem: null };
      return last;
    }
    const result = parseDesignFile(text);
    last = result.ok
      ? { file: result.file, problem: null }
      : {
          file: last.file,
          problem: `${DESIGN_FILE_NAME} has errors. Until you fix them, the review uses the last valid content and approves nothing. ${result.errors.join(" ")}`,
        };
    return last;
  };
}

export function parseDesignFile(text: string): DesignFileValidation {
  const problems: ParseError[] = [];
  const value: unknown = parse(text, problems, { allowTrailingComma: true });
  const [problem] = problems;
  if (!problem) return validateDesignFile(value);
  const line = text.slice(0, problem.offset).split("\n").length;
  return {
    ok: false,
    errors: [
      `The file is not valid JSON: ${printParseErrorCode(problem.error)} on line ${line}.`,
    ],
  };
}
