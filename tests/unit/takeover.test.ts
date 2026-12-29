import { describe, expect, it } from "vitest";
import { canTakeOver, listExtensions } from "../../src/addon/takeover";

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
    ["src/card.web.js", "src/card.js", false, "the app does not set .web.js"],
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
  ])("%s and %s: %s, %s", (file, other, expected) => {
    expect(canTakeOver(file, other, VITE)).toBe(expected);
  });
  it.each([
    ["src/card.web.js", "src/card.js", true],
    ["src/card.web.js", "src/card/index.js", true],
    ["src/card/index.web.js", "src/card/index.js", true],
    ["src/card.web.test.js", "src/card.js", false],
    // The app sets its own list, so Vite does not try .ts.
    ["src/card.ts", "src/card.js", false],
  ])("follows the extensions of the app: %s and %s: %s", (file, other, is) => {
    expect(canTakeOver(file, other, WEB)).toBe(is);
  });
});
