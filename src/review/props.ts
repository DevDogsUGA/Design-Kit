/**
 * Editable props of a story. Storybook reads the prop types on the server and
 * reports a union as text, such as `"sm" | "lg" | undefined`. The story's own
 * argTypes and its first args reach the studio from the preview frame.
 */
export type PropValue = string | number | boolean;

export type PropField = { name: string; description: string } & (
  | { kind: "boolean"; initial: boolean | undefined }
  | { kind: "number"; initial: number | undefined }
  | { kind: "text"; initial: string | undefined }
  | {
      kind: "select";
      options: PropValue[];
      initial: PropValue | undefined;
    }
);

/** They change what a story is made of, so an edit would break it. */
const HIDDEN = new Set(["asChild", "className", "style", "ref", "key"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isPropValue(value: unknown): value is PropValue {
  return ["string", "number", "boolean"].includes(typeof value);
}

/** Members of a union of literals, or null when it has any other member. */
export function unionOptions(text: string): PropValue[] | null {
  const options: PropValue[] = [];
  const member = /\s*("(?:[^"\\]|\\.)*"|[^|"]+?)\s*(?:\||$)/y;
  while (member.lastIndex < text.length) {
    const found = member.exec(text)?.[1];
    if (found === undefined) return null;
    if (found === "undefined" || found === "null") continue;
    try {
      const value: unknown = JSON.parse(found);
      if (!isPropValue(value)) return null;
      options.push(value);
    } catch {
      return null;
    }
  }
  return options.length > 0 ? options : null;
}

function describeType(
  argType: Record<string, unknown>,
):
  | { kind: "select"; options: PropValue[] }
  | { kind: PropField["kind"] }
  | null {
  // A story can list its own options.
  if (Array.isArray(argType.options)) {
    const options = argType.options.filter(isPropValue);
    if (options.length > 0) return { kind: "select", options };
  }
  const type = isRecord(argType.type) ? argType.type : { name: argType.type };
  switch (type.name) {
    case "boolean":
      return { kind: "boolean" };
    case "number":
      return { kind: "number" };
    case "string":
      return { kind: "text" };
    case "enum":
      return Array.isArray(type.value)
        ? describeType({ options: type.value })
        : null;
    case "other":
    case "union": {
      if (typeof type.value !== "string") return null;
      const options = unionOptions(type.value);
      if (!options) return null;
      return options.every((option) => typeof option === "boolean")
        ? { kind: "boolean" }
        : { kind: "select", options };
    }
    default:
      return null;
  }
}

export function listFields({
  docgen,
  storyArgTypes,
  initialArgs,
}: {
  /** From the server. */
  docgen: unknown;
  /** From the story file. They win over the types. */
  storyArgTypes: unknown;
  initialArgs: unknown;
}): PropField[] {
  const args = isRecord(initialArgs) ? initialArgs : {};
  const types = isRecord(docgen) ? docgen : {};
  const own = isRecord(storyArgTypes) ? storyArgTypes : {};
  const names = new Set([...Object.keys(types), ...Object.keys(args)]);
  return [...names].flatMap((name): PropField[] => {
    if (HIDDEN.has(name)) return [];
    const argType = {
      ...(isRecord(types[name]) ? types[name] : {}),
      ...(isRecord(own[name]) ? own[name] : {}),
    };
    if (argType.control === false) return [];
    if (isRecord(argType.table) && argType.table.disable === true) return [];
    const arg = args[name];
    // A React element or an object cannot be edited as text.
    if (arg !== undefined && arg !== null && !isPropValue(arg)) return [];
    const initial = isPropValue(arg) ? arg : defaultOf(argType);
    const base = {
      name,
      description:
        typeof argType.description === "string" ? argType.description : "",
    };
    const found = describeType(argType);
    if (found && "options" in found) return [{ ...base, ...found, initial }];
    switch (found?.kind ?? typeof arg) {
      case "boolean":
        return [
          {
            ...base,
            kind: "boolean",
            initial: typeof initial === "boolean" ? initial : undefined,
          },
        ];
      case "number":
        return [
          {
            ...base,
            kind: "number",
            initial: typeof initial === "number" ? initial : undefined,
          },
        ];
      case "text":
      case "string":
        return [
          {
            ...base,
            kind: "text",
            initial: typeof initial === "string" ? initial : undefined,
          },
        ];
      default:
        return [];
    }
  });
}

/** Storybook reports a default as source text in `table.defaultValue`. */
function defaultOf(argType: Record<string, unknown>): PropValue | undefined {
  const table = isRecord(argType.table) ? argType.table : {};
  const value = isRecord(table.defaultValue) ? table.defaultValue : {};
  if (typeof value.summary !== "string") return undefined;
  // The source can use single quotes, which JSON does not have.
  const quoted = /^'([^'\\]*)'$/.exec(value.summary)?.[1];
  if (quoted !== undefined) return quoted;
  try {
    const parsed: unknown = JSON.parse(value.summary);
    return isPropValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
