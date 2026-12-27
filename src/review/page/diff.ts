/**
 * The diffs of `gate.json` for the screen, and the links to the same lines on
 * the host. Every line comes from the pull request, so the page shows it as text.
 */
import type { GateFile } from "../../gate/gate-file";

export type DiffLine =
  /** Lines that the diff leaves out. `text` is what Git found above them. */
  | { kind: "gap"; text: string }
  | { kind: "same"; old: number; new: number; text: string }
  | { kind: "added"; new: number; text: string }
  | { kind: "removed"; old: number; text: string }
  /** A remark of Git, such as a missing line break at the end. */
  | { kind: "note"; text: string };

export function parseDiff(diff: string): DiffLine[] {
  const lines = diff.split("\n");
  // The text ends with a line break, and nothing comes after it.
  if (lines.at(-1) === "") lines.pop();
  let before = 0;
  let after = 0;
  return lines.map((line): DiffLine => {
    const text = line.slice(1);
    switch (line[0]) {
      // Each line of a file has a sign before it, so this is always a header.
      case "@": {
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/s.exec(
          line,
        );
        before = Number(header?.[1] ?? 0);
        after = Number(header?.[2] ?? 0);
        return { kind: "gap", text: header?.[3] ?? "" };
      }
      case "+":
        return { kind: "added", new: after++, text };
      case "-":
        return { kind: "removed", old: before++, text };
      case "\\":
        return { kind: "note", text: text.trimStart() };
      default:
        return { kind: "same", old: before++, new: after++, text };
    }
  });
}

/**
 * Some characters turn the direction of the text or take no space, so code can
 * look like other code. They get their number instead.
 */
export const visibleText = (text: string): string =>
  text.replace(/[^\P{C}\t]/gu, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`;
  });

export interface FileLinks {
  file: string;
  /** True when a line number can follow `file`. */
  hasLines: boolean;
}

/** GitHub names a file in its list by this hash. */
export async function hashOfPath(path: string): Promise<string | null> {
  try {
    const bytes = new TextEncoder().encode(path);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch {
    // Without https, a browser has no "crypto.subtle".
    return null;
  }
}

/** Null when the change has no address. The parser takes only https ones. */
export function fileLinks(
  { host, change }: { host: GateFile["host"]; change: { url: string | null } },
  hash: string | null,
): FileLinks | null {
  if (change.url === null) return null;
  const url = new URL(change.url);
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/$/, "");
  switch (host) {
    case "github":
      return {
        file: `${url.href}/files${hash === null ? "" : `#diff-${hash}`}`,
        hasLines: hash !== null,
      };
    case "gitlab":
      return { file: `${url.href}/diffs`, hasLines: false };
    case "local":
      return null;
  }
}

export function lineLink(
  links: FileLinks | null,
  line: DiffLine,
): string | null {
  if (!links?.hasLines) return null;
  switch (line.kind) {
    case "added":
    case "same":
      return `${links.file}R${line.new}`;
    case "removed":
      return `${links.file}L${line.old}`;
    case "gap":
    case "note":
      return null;
  }
}
