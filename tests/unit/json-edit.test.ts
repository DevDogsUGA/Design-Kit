import { parse } from "jsonc-parser";
import { check } from "prettier";
import { describe, expect, it } from "vitest";
import {
  addItem,
  filterItems,
  hasCommentAt,
  losesComment,
  removeKey,
  removeValue,
  setValue,
} from "../../src/core/json-edit";

const phone = { width: 402, height: 874 };
const phonePath = ["review", "breakpoints", "phone"] as const;
const isPretty = (text: string) => check(text, { filepath: "design-kit.json" });

describe("setValue", () => {
  it("changes one value and no other text", () => {
    const text = `{
  // Where drafts are.
  "paths": { "draft": "src/draft", /* old */ "ui":   "src/ui" }, // both
  "disableTelemetry": true
}
`;
    expect(setValue(text, ["paths", "ui"], "src/kit")).toBe(
      text.replace('"src/ui"', '"src/kit"'),
    );
    expect(setValue(text, ["disableTelemetry"], false)).toBe(
      text.replace("true", "false"),
    );
  });

  it("changes nothing for the value that is there", () => {
    const text = '{ "a": [ "x",  "y" ] }';
    expect(setValue(text, ["a"], ["x", "y"])).toBe(text);
  });

  it("creates the objects above a new value", async () => {
    const text = '{\n  "a": 1\n}\n';
    const next = setValue(text, phonePath, phone);
    expect(next).toBe(`{
  "a": 1,
  "review": {
    "breakpoints": {
      "phone": {
        "width": 402,
        "height": 874
      }
    }
  }
}
`);
    expect(await isPretty(next)).toBe(true);
  });

  it("keeps the comment of the last property with that property", () => {
    expect(setValue('{\n  "a": 1 // one\n}\n', ["b"], 2)).toBe(
      '{\n  "a": 1, // one\n  "b": 2\n}\n',
    );
    expect(setValue('{\n  "a": 1, // one\n}\n', ["b"], 2)).toBe(
      '{\n  "a": 1, // one\n  "b": 2,\n}\n',
    );
  });

  it("uses the indentation and the line breaks of the file", () => {
    expect(setValue('{\r\n\t"a": 1\r\n}\r\n', ["b", "c"], 2)).toBe(
      '{\r\n\t"a": 1,\r\n\t"b": {\r\n\t\t"c": 2\r\n\t}\r\n}\r\n',
    );
    expect(setValue('{\n    "a": 1\n}', ["b", "c"], 2)).toBe(
      '{\n    "a": 1,\n    "b": {\n        "c": 2\n    }\n}',
    );
  });

  it("writes into an empty object, and keeps a comment in it", () => {
    expect(setValue("{}", ["a"], 1)).toBe('{\n  "a": 1\n}');
    expect(setValue("{\n  // Nothing yet.\n}", ["a"], 1)).toBe(
      '{\n  // Nothing yet.\n  "a": 1\n}',
    );
  });

  it("changes only the given keys of an object", () => {
    const text = '{ "s": { "width": 1, /* tall */ "height": 2 } }';
    expect(setValue(text, ["s"], { width: 5, height: 2 })).toBe(
      text.replace("1", "5"),
    );
  });

  it("breaks a line that becomes too long as Prettier does", async () => {
    const text = `{
  "review": { "breakpoints": { "desktop": { "width": 1440, "height": 900 } } }
}
`;
    expect(await isPretty(text)).toBe(true);
    const next = setValue(text, phonePath, phone);
    expect(await isPretty(next)).toBe(true);
    expect(parse(next)).toEqual({
      review: {
        breakpoints: { desktop: { width: 1440, height: 900 }, phone },
      },
    });
  });
});

describe("removeValue", () => {
  it("removes the objects that it empties", () => {
    const text = `{
  "a": 1,
  "review": { "breakpoints": { "phone": { "width": 1, "height": 2 } } },
  "b": 2
}`;
    expect(removeValue(text, phonePath)).toBe('{\n  "a": 1,\n  "b": 2\n}');
  });

  it("keeps an object with another key or a comment", () => {
    expect(
      removeValue('{ "r": { "x": 1, "y": 2 }, "z": {} }', ["r", "x"]),
    ).toBe('{ "r": { "y": 2 }, "z": {} }');
    const text =
      '{\n  "r": {\n    // Sizes of the club phone.\n    "x": 1\n  }\n}';
    const next = removeValue(text, ["r", "x"]);
    expect(next).toContain("// Sizes of the club phone.");
    expect(parse(next)).toEqual({ r: {} });
  });

  it("keeps an empty object with a comment behind it", () => {
    expect(
      removeValue('{ "r": { "s": { "x": 1 } }, // sizes\n "z": 1 }', [
        ...(["r", "s", "x"] as const),
      ]),
    ).toBe('{ "r": { }, // sizes\n "z": 1 }');
  });

  it("removes every property with the key", () => {
    const text = '{ "a": 1, "r": { "x": 1, "x": 2, "y": 3 } }';
    expect(removeValue(text, ["r", "x"])).toBe('{ "a": 1, "r": { "y": 3 } }');
    // The first "r" hides behind the last one, and must not come back.
    const twice = '{ "r": { "x": 1 }, "r": { "x": 2 } }';
    expect(parse(removeValue(twice, ["r", "x"]))).toEqual({ r: {} });
  });

  it("changes nothing for a missing key", () => {
    expect(removeValue('{ "a": 1 }', phonePath)).toBe('{ "a": 1 }');
  });
});

describe("removeKey", () => {
  it("keeps the comment behind the key", () => {
    expect(removeKey('{\n  "a": "yarn", // For CI.\n  "b": true\n}', "a")).toBe(
      '{\n  // For CI.\n  "b": true\n}',
    );
    expect(removeKey('{\n  "b": true,\n  "a": 1 /* one */\n}', "a")).toBe(
      '{\n  "b": true\n  /* one */\n}',
    );
  });
  it("removes the key without a comment as removeValue does", () => {
    for (const text of ['{ "a": 1, "b": 2 }', '{\n  "b": 2,\n  "a": 1\n}\n'])
      expect(removeKey(text, "a")).toBe(removeValue(text, ["a"]));
  });
});

describe("a key that is there twice", () => {
  it("gets the edit where the kit reads it", () => {
    const text = '{ "a": { "b": true }, "a": { "b": true, "c": 1 } }';
    const next = setValue(text, ["a", "b"], false);
    expect(next).toBe('{ "a": { "b": true }, "a": { "b": false, "c": 1 } }');
    expect(parse(next)).toEqual({ a: { b: false, c: 1 } });
  });
});

describe("the items of an array", () => {
  it("get added and removed with the comments of the others", () => {
    const text = `{
  "colorSchemes": [
    "dark" // for the night
  ]
}`;
    expect(hasCommentAt(text, ["colorSchemes"])).toBe(true);
    const both = addItem(text, ["colorSchemes"], "light");
    expect(both).toBe(`{
  "colorSchemes": [
    "dark", // for the night
    "light"
  ]
}`);
    expect(
      filterItems(both, ["colorSchemes"], (item) => item !== "light"),
    ).toBe(text);
  });

  it.each([
    [
      '[\n  "light", // One stays.\n  "dark"\n]',
      '[\n  // One stays.\n  "dark"\n]',
    ],
    ['["light" /* day */, "dark"]', '[/* day */ "dark"]'],
    ['["dark", "light" /* day */]', '["dark" /* day */]'],
    [
      '[\n  "dark", // Night.\n  "light" // Day.\n]',
      '[\n  "dark" // Night.\n  // Day.\n]',
    ],
  ])("leave their own comments in %s", (list, expected) => {
    const text = `{ "colorSchemes": ${list} }`;
    const next = filterItems(text, ["colorSchemes"], (item) => item === "dark");
    expect(next).toBe(`{ "colorSchemes": ${expected} }`);
    expect(losesComment(text, next)).toBe(false);
  });
});
