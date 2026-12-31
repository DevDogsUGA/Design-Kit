import { describe, expect, it } from "vitest";
import { canTakeOver, listExtensions } from "../../src/review/takeover";

const VITE = listExtensions();
const WEB = listExtensions([".web.js", ".web.tsx", ".js", ".tsx"]);

describe("canTakeOver", () => {
  it.each([
    // The new or deleted file, the other file, the answer, and the reason.
    ["src/card.ts", "src/card/index.ts", true, "a file wins over a folder"],
    ["src/card/index.ts", "src/card.ts", true, "and gives the import back"],
    ["src/card.js", "src/card.ts", true, ".js comes before .ts"],
    ["src/card.ts", "src/card.js", true, "in doubt"],
    ["src/card.json", "src/card.ts", true, "Vite also tries .json"],
    ["src/card/index.js", "src/card/index.ts", true, "two index files"],
    ["src/card/package.json", "src/card/index.ts", true, "it names a file"],
    ["src/card/package.json", "src/card.ts", true, "in doubt"],
    ["src/card.test.tsx", "src/card.tsx", false, "a test"],
    ["src/card.stories.tsx", "src/card.tsx", false, "stories"],
    ["src/card.d.ts", "src/card.ts", false, "types"],
    [
      "src/card.web.js",
      "src/card.js",
      true,
      "the final config may add .web.js",
    ],
    ["src/card.css", "src/card.tsx", false, "an import names .css in full"],
    ["src/card.tsx", "src/card.css", false, "also the other way"],
    ["src/card/header.tsx", "src/card.tsx", false, "a part of the card"],
    ["src/card/index.test.ts", "src/card.ts", false, "a test of a folder"],
    ["src/.card.ts.tmp", "src/card.ts", false, "a file of an editor"],
    ["src/card.ts", "src/card.ts", false, "the same file"],
    ["src/a/index.ts", "src/b/index.ts", false, "two folders"],
    ["src/ui/card.tsx", "src/drafts/card.tsx", false, "a promoted draft"],
    ["first/card.js", "src/card/index.js", true, "an alias with two folders"],
    ["src/own/ui/card.tsx", "src/ui/card.tsx", true, "the same end of a path"],
    ["lib/ui/card.tsx", "src/ui/card.tsx", true, "the same end of a path"],
    ["index.ts", "src/index.ts", false, "two roots"],
    [
      "src/tokens.scss",
      "src/tokens/index.scss",
      true,
      "a Sass file wins over an index",
    ],
    [
      "src/_tokens.scss",
      "src/tokens.css",
      true,
      "a Sass partial matches a CSS file",
    ],
    ["src/tokens/_index.scss", "src/tokens.scss", true, "a Sass partial index"],
    [
      "src/tokens.less",
      "src/tokens/index.less",
      true,
      "a Less file wins over an index",
    ],
    [
      "src/card.ts",
      "src/card/entry.ts",
      true,
      "a file beside a folder with package.json main",
    ],
  ])("%s and %s: %s, %s", (file, other, expected) => {
    expect(canTakeOver(file, other, VITE)).toBe(expected);
  });
  it("ignores case on Windows only", () => {
    expect(
      canTakeOver("src/card.js", "src/Card.tsx", VITE, { ignoreCase: true }),
    ).toBe(true);
    expect(
      canTakeOver("src/card.js", "src/Card.tsx", VITE, { ignoreCase: false }),
    ).toBe(false);
  });
  it("never treats a draft and its approved component as rivals", () => {
    const nested = {
      separateFolders: [
        ["src/components/ui-draft", "src/components/ui"],
      ] as const,
    };
    const topLevel = { separateFolders: [["draft", "ui"]] as const };
    const childDraft = {
      separateFolders: [["src/ui/draft", "src/ui"]] as const,
    };
    expect(
      canTakeOver(
        "src/components/ui/card/part.tsx",
        "src/components/ui-draft/card/part.tsx",
        VITE,
        nested,
      ),
    ).toBe(false);
    expect(canTakeOver("ui/card.tsx", "draft/card.tsx", VITE, topLevel)).toBe(
      false,
    );
    expect(
      canTakeOver("src/ui/card.tsx", "src/ui/draft/card.tsx", VITE, childDraft),
    ).toBe(false);
    // Two files inside the same draft folder can still take over each other.
    expect(
      canTakeOver(
        "src/ui/draft/card.js",
        "src/ui/draft/card.tsx",
        VITE,
        childDraft,
      ),
    ).toBe(true);
    expect(
      canTakeOver(
        "src/components/ui/card.js",
        "src/components/ui/card.tsx",
        VITE,
        nested,
      ),
    ).toBe(true);
  });
  it.each([
    ["src/card.web.js", "src/card.js", true],
    ["src/card.web.js", "src/card/index.js", true],
    ["src/card/index.web.js", "src/card/index.js", true],
    ["src/card.web.test.js", "src/card.js", false],
    // The addon still counts extensions from Vite's default list.
    ["src/card.ts", "src/card.js", true],
  ])(
    "uses the app and default extensions: %s and %s: %s",
    (file, other, is) => {
      expect(canTakeOver(file, other, WEB)).toBe(is);
    },
  );
});

it("counts extensions that the last viteFinal may have added", () => {
  const exts = listExtensions([".jsx"]);
  expect(canTakeOver("src/card.web.tsx", "src/card.tsx", exts)).toBe(true);
  for (const middle of ["stories", "test", "spec", "d"])
    expect(canTakeOver(`src/card.${middle}.tsx`, "src/card.tsx", exts)).toBe(
      false,
    );
});
