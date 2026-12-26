/** Reads design-review.json, which agents write and people commit. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, type ParseError, printParseErrorCode } from "jsonc-parser";
import {
  type Decision,
  type Design,
  DESIGN_FILE_NAME,
  type DesignFile,
  type PlannedItem,
} from "./contract";
import { isRecord } from "./values";

export type DesignFileValidation =
  { ok: true; file: DesignFile } | { ok: false; errors: string[] };

const DESIGN_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const EMPTY_DESIGN_FILE: DesignFile = {
  schemaVersion: 1,
  designs: [],
  items: [],
  decisions: [],
};

/**
 * Checks a parsed design-review.json against the rules in
 * design-review.schema.json, plus one rule that JSON Schema cannot state: an id
 * must not appear twice in a list. Ids that name nothing are not errors here,
 * because Storybook decides which items exist.
 */
export function validateDesignFile(value: unknown): DesignFileValidation {
  if (!isRecord(value))
    return { ok: false, errors: ["The file must hold a JSON object."] };
  const errors: string[] = [];
  checkKeys(value, "", errors, {
    required: ["schemaVersion", "designs", "items", "decisions"],
    optional: ["$schema"],
  });
  const { $schema } = value;
  if ($schema !== undefined && typeof $schema !== "string")
    errors.push("$schema must be a string.");
  if ("schemaVersion" in value && value.schemaVersion !== 1)
    errors.push(
      `schemaVersion must be 1, but it is ${JSON.stringify(value.schemaVersion)}.`,
    );
  const designs = readEntries(value, "designs", errors, readDesign);
  const items = readEntries(value, "items", errors, readPlannedItem);
  const decisions = readEntries(value, "decisions", errors, readDecision);
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    file: {
      ...(typeof $schema === "string" && { $schema }),
      schemaVersion: 1,
      designs,
      items,
      decisions,
    },
  };
}

type Read<T> = (
  value: Record<string, unknown>,
  label: string,
  errors: string[],
) => T | null;

/** Every reader adds an error when it returns null. */
function readEntries<T extends { id: string }>(
  value: Record<string, unknown>,
  key: string,
  errors: string[],
  read: Read<T>,
): T[] {
  // checkKeys reports a missing key.
  if (!(key in value)) return [];
  const list = value[key];
  if (!Array.isArray(list)) {
    errors.push(`${key} must be an array.`);
    return [];
  }
  const found = new Map<string, T>();
  list.forEach((entry: unknown, index) => {
    const label = `${key}[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object.`);
      return;
    }
    const result = read(entry, label, errors);
    if (!result) return;
    if (found.has(result.id))
      errors.push(
        `${label}.id is "${result.id}", which an earlier entry of ${key} has. Give each entry its own id.`,
      );
    found.set(result.id, result);
  });
  return [...found.values()];
}

const readDesign: Read<Design> = (value, label, errors) => {
  checkKeys(value, `${label}.`, errors, {
    required: ["id", "name"],
    optional: ["description"],
  });
  const id = readText(value, "id", label, errors);
  const name = readText(value, "name", label, errors);
  const description = readDescription(value, label, errors);
  if (id !== null && !DESIGN_ID.test(id)) {
    errors.push(
      `${label}.id must have only lowercase letters, digits and single hyphens, such as "field-notes".`,
    );
    return null;
  }
  return id !== null && name !== null ? { id, name, ...description } : null;
};

const readPlannedItem: Read<PlannedItem> = (value, label, errors) => {
  checkKeys(value, `${label}.`, errors, {
    required: ["id", "name", "versions"],
  });
  const id = readText(value, "id", label, errors);
  const name = readText(value, "name", label, errors);
  const versions = readTexts(value, "versions", label, errors, {
    what: "a Storybook component id",
    minimum: 0,
  });
  return id !== null && name !== null && versions
    ? { id, name, versions }
    : null;
};

const readDecision: Read<Decision> = (value, label, errors) => {
  checkKeys(value, `${label}.`, errors, {
    required: ["id", "name", "items", "options"],
    optional: ["description"],
  });
  const id = readText(value, "id", label, errors);
  const name = readText(value, "name", label, errors);
  const description = readDescription(value, label, errors);
  const items = readItemIds(value, label, errors);
  const options = readTexts(value, "options", label, errors, {
    what: "a short text for what the design does here",
    minimum: 1,
  });
  return id !== null && name !== null && items && options
    ? { id, name, ...description, items, options }
    : null;
};

function readText(
  value: Record<string, unknown>,
  key: string,
  label: string,
  errors: string[],
): string | null {
  if (!(key in value)) return null;
  const text = value[key];
  if (typeof text === "string" && text !== "") return text;
  errors.push(`${label}.${key} must be a text that is not empty.`);
  return null;
}

function readDescription(
  value: Record<string, unknown>,
  label: string,
  errors: string[],
): { description?: string } {
  if (!("description" in value)) return {};
  if (typeof value.description === "string")
    return { description: value.description };
  errors.push(`${label}.description must be a text.`);
  return {};
}

/** Reads an object that maps design ids to texts. */
function readTexts(
  value: Record<string, unknown>,
  key: string,
  label: string,
  errors: string[],
  { what, minimum }: { what: string; minimum: number },
): Record<string, string> | null {
  if (!(key in value)) return null;
  const record = value[key];
  if (!isRecord(record)) {
    errors.push(`${label}.${key} must be an object with design ids as keys.`);
    return null;
  }
  const entries: [string, string][] = [];
  for (const [design, text] of Object.entries(record)) {
    if (typeof text === "string" && text !== "") entries.push([design, text]);
    else
      errors.push(
        `${label}.${key}[${JSON.stringify(design)}] must be ${what}.`,
      );
  }
  if (Object.keys(record).length < minimum)
    errors.push(`${label}.${key} must have at least one design.`);
  return Object.fromEntries(entries);
}

function readItemIds(
  value: Record<string, unknown>,
  label: string,
  errors: string[],
): Decision["items"] | null {
  if (!("items" in value)) return null;
  const list = Array.isArray(value.items) ? value.items : [];
  const [first, ...rest] = list.filter(
    (id): id is string => typeof id === "string" && id !== "",
  );
  if (first === undefined || rest.length + 1 !== list.length) {
    errors.push(
      `${label}.items must be an array with at least one item id, such as "ui-button".`,
    );
    return null;
  }
  if (new Set(list).size !== list.length) {
    errors.push(`${label}.items must not list an item twice.`);
    return null;
  }
  return [first, ...rest];
}

function checkKeys(
  value: Record<string, unknown>,
  prefix: string,
  errors: string[],
  { required, optional = [] }: { required: string[]; optional?: string[] },
): void {
  for (const key of required)
    if (!(key in value)) errors.push(`${prefix}${key} is missing.`);
  for (const key of Object.keys(value))
    if (!required.includes(key) && !optional.includes(key))
      errors.push(`${prefix}${key} is not a known key.`);
}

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
