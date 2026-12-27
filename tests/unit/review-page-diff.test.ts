import { describe, expect, it } from "vitest";
import {
  fileLinks,
  hashOfPath,
  lineLink,
  parseDiff,
  visibleText,
} from "../../src/review/page/diff";
import { placeLink, readPlace } from "../../src/review/page/place";

const GITHUB = {
  host: "github",
  change: { url: "https://github.com/acme/web/pull/12" },
} as const;

describe("the diff of a file", () => {
  it("numbers each line in the old and the new version", () => {
    const diff = [
      ...["@@ -1,3 +1,4 @@ export", " one", "-two", "+2", "+more", " three"],
      ...["@@ -20 +21,2 @@", " far", "+end", "\\ No newline at end of file"],
      "",
    ].join("\n");
    expect(parseDiff(diff)).toEqual([
      { kind: "gap", text: "export" },
      { kind: "same", old: 1, new: 1, text: "one" },
      { kind: "removed", old: 2, text: "two" },
      { kind: "added", new: 2, text: "2" },
      { kind: "added", new: 3, text: "more" },
      { kind: "same", old: 3, new: 4, text: "three" },
      { kind: "gap", text: "" },
      { kind: "same", old: 20, new: 21, text: "far" },
      { kind: "added", new: 22, text: "end" },
      { kind: "note", text: "No newline at end of file" },
    ]);
  });

  it("does not take a line of the file for a header", () => {
    expect(parseDiff("@@ -1 +1 @@\n-@@ -9 +9 @@\n+-- x\n")).toEqual([
      { kind: "gap", text: "" },
      { kind: "removed", old: 1, text: "@@ -9 +9 @@" },
      { kind: "added", new: 1, text: "-- x" },
    ]);
  });

  it("is empty when only the path changed", () => {
    expect(parseDiff("")).toEqual([]);
  });

  it("shows the characters that hide text or turn its direction", () => {
    expect(visibleText("a\u202Eb\u200Bc\rd\te")).toBe(
      "a<U+202E>b<U+200B>c<U+000D>d\te",
    );
  });
});

describe("the links to the host", () => {
  it("go to the file and the line on GitHub", async () => {
    // printf 'src/a.tsx' | sha256sum
    const anchor = await hashOfPath("src/a.tsx");
    expect(anchor).toBe(
      "633790c1e7c057a12df5a7538762364af1f0bb6fe22115be8b6a72db2c84d1d8",
    );
    const file = fileLinks(GITHUB, anchor);
    expect(file).toEqual({
      file: `https://github.com/acme/web/pull/12/files#diff-${anchor}`,
      hasLines: true,
    });
    expect(lineLink(file, { kind: "added", new: 4, text: "" })).toBe(
      `https://github.com/acme/web/pull/12/files#diff-${anchor}R4`,
    );
    expect(lineLink(file, { kind: "removed", old: 3, text: "" })).toBe(
      `https://github.com/acme/web/pull/12/files#diff-${anchor}L3`,
    );
    expect(lineLink(file, { kind: "gap", text: "" })).toBeNull();
  });

  it("go to all files when the browser gives no hash", () => {
    const file = fileLinks(GITHUB, null);
    expect(file).toEqual({
      file: "https://github.com/acme/web/pull/12/files",
      hasLines: false,
    });
    expect(lineLink(file, { kind: "added", new: 4, text: "" })).toBeNull();
  });

  it("go to the changes on GitLab, and nowhere without an address", () => {
    const url = "https://gitlab.example/group/web/-/merge_requests/3";
    expect(fileLinks({ host: "gitlab", change: { url } }, "ab")).toEqual({
      file: `${url}/diffs`,
      hasLines: false,
    });
    const local = { host: "local", change: { url: null } } as const;
    expect(fileLinks(local, "ab")).toBeNull();
    expect(lineLink(null, { kind: "added", new: 4, text: "" })).toBeNull();
  });
});

describe("the address of a place", () => {
  it("holds any path, and survives a damaged hash", () => {
    const story = "apps/a b/#1%/card.stories.tsx";
    expect(readPlace(placeLink("code", story))).toEqual({
      step: "code",
      story,
    });
    expect(readPlace("#/code/%E0%A4%A")).toEqual({ step: "code", story: null });
    expect(readPlace("#/other")).toEqual({ step: "design", story: null });
  });
});
