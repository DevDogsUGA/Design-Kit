import { describe, expect, it } from "vitest";
import type { FileDiff } from "../../src/gate/gate-file";
import {
  fileLinks,
  hashOfPath,
  lineLink,
  openAtFirst,
  parseDiff,
  shareFiles,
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

  it("leaves out the line endings of Windows, but shows a change of them", () => {
    expect(parseDiff("@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+c\r\n")).toEqual([
      { kind: "gap", text: "" },
      { kind: "same", old: 1, new: 1, text: "a" },
      { kind: "removed", old: 2, text: "b" },
      { kind: "added", new: 2, text: "c" },
    ]);
    expect(parseDiff("@@ -1 +1 @@\n-a\r\n+a\n")).toEqual([
      { kind: "gap", text: "" },
      { kind: "removed", old: 1, text: "a\r" },
      { kind: "added", new: 1, text: "a" },
    ]);
  });

  it("opens at first only as much as a browser shows quickly", () => {
    const file = (path: string, lines: number): FileDiff => ({
      ...{ path, oldPath: path, isRemoved: false, kind: "text" },
      diff: `@@ -1 +1 @@\n${"+x\n".repeat(lines - 1)}`,
    });
    const item = (story: string, files: FileDiff[]) => ({
      story,
      gate: { files },
    });
    const items = [
      item("long", [file("long.tsx", 401), file("short.tsx", 400)]),
      item(
        "many",
        [1, 2, 3, 4].map((n) => file(`${n}.tsx`, 400)),
      ),
      item("wanted", [file("wanted.tsx", 400)]),
    ];
    const open = (story: string | null) =>
      [...openAtFirst(items, story)].map(({ path }) => path);
    expect(open(null)).toEqual([
      "short.tsx",
      "1.tsx",
      "2.tsx",
      "3.tsx",
      "4.tsx",
    ]);
    expect(open("wanted")).toEqual([
      ...["wanted.tsx", "short.tsx", "1.tsx", "2.tsx", "3.tsx"],
    ]);
  });

  it("shows a shared file once, with the item that the person asked for", () => {
    const of = (story: string, ...paths: string[]) => ({
      story,
      gate: {
        files: paths.map((path) => ({
          ...{ path, oldPath: null, isRemoved: false },
          ...{ kind: "text" as const, diff: "" },
        })),
      },
    });
    const items = [
      of("card", "card.tsx", "theme.css"),
      of("tag", "tag.tsx", "theme.css"),
      of("page", "theme.css"),
    ];
    const read = (wanted: string | null) =>
      shareFiles(items, wanted).map(({ item, files, elsewhere }) => [
        item.story,
        files.map(({ path }) => path),
        elsewhere.map((one) => [one.item.story, one.paths]),
      ]);
    expect(read(null)).toEqual([
      ["card", ["card.tsx", "theme.css"], []],
      ["tag", ["tag.tsx"], [["card", ["theme.css"]]]],
      ["page", [], [["card", ["theme.css"]]]],
    ]);
    expect(read("tag")).toEqual([
      ["card", ["card.tsx"], [["tag", ["theme.css"]]]],
      ["tag", ["tag.tsx", "theme.css"], []],
      ["page", [], [["tag", ["theme.css"]]]],
    ]);
  });

  it("shows the lines when another copy of the file lacks them", () => {
    const place = { path: "theme.css", oldPath: null, isRemoved: false };
    const text = { ...place, kind: "text" as const, diff: "+a" };
    const large = {
      ...place,
      ...{ kind: "left-out" as const, reason: "too-large" as const },
    };
    const items = [
      { story: "card", gate: { files: [text] } },
      { story: "tag", gate: { files: [large] } },
    ];
    const [card, tag] = shareFiles(items, "tag");
    expect(card?.files).toEqual([]);
    expect(tag?.files).toEqual([text]);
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
