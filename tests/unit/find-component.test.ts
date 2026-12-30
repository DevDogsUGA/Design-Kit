import { describe, expect, it } from "vitest";
import {
  isComponentType,
  isPlainFile,
  pickComponent,
  storyNameFor,
} from "../../src/core/find-component";

const LIST = ["button.tsx", "button.jsx", "button.vue", "button.svelte"];

describe("the component of a name", () => {
  it.each([...LIST, "button.astro"])("is %s, also without a story", (name) => {
    const names = ["button.css", "button.ts", "button.dart", name];
    expect(isComponentType(name)).toBe(true);
    expect(pickComponent(names, "button")).toEqual({ kind: "file", name });
    expect(pickComponent([...names, "button.stories.ts"], "button")).toEqual({
      kind: "file",
      name,
    });
  });

  it.each(["ts", "tsx", "js", "jsx"])(
    "is a file of another type only beside a .stories.%s",
    (ending) => {
      const story = `button.stories.${ending}`;
      for (const name of ["button.ts", "button.js", "button.dart"]) {
        expect(isComponentType(name)).toBe(false);
        expect(pickComponent([name], "button")).toEqual({ kind: "none" });
        expect(pickComponent([name, story], "button")).toEqual({
          kind: "file",
          name,
        });
      }
    },
  );

  it("is a script before a file of a type that nobody knows", () => {
    const names = ["button.dart", "button.js", "button.stories.js"];
    expect(pickComponent(names, "button")).toEqual({
      kind: "file",
      name: "button.js",
    });
  });

  it.each([
    [["button.vue", "button.tsx"]],
    [["button.ts", "button.js"]],
    [["button.swift", "button.dart"]],
  ])("is not chosen between %j", (names) => {
    expect(pickComponent([...names, "button.stories.ts"], "button")).toEqual({
      kind: "several",
      names: names.toSorted(),
    });
  });

  it.each([
    ...["button.css", "button.scss", "button.module.css", "button.json"],
    ...["button.png", "button.svg", "button.woff2", "button.mdx", "button.md"],
    ...["button.test.tsx", "button.spec.jsx", "button.stories.tsx"],
    ...["button.d.ts", ".button", "button"],
  ])("is never %s", (name) => {
    expect(isComponentType(name)).toBe(false);
    expect(pickComponent([name, "button.stories.ts"], "button")).toEqual({
      kind: "none",
    });
  });
});

it("gives a story the type that fits its component", () => {
  expect([...LIST, "a.b.astro"].map(storyNameFor)).toEqual([
    ...["button.stories.tsx", "button.stories.jsx", "button.stories.ts"],
    ...["button.stories.ts", "a.b.stories.ts"],
  ]);
});

it("keeps plain files out of component selection", () => {
  const story = "a.stories.ts";
  for (const extension of ["dart", "swift", "kt", "hbs", "tsx", "vue", "zig"]) {
    const name = `a.${extension}`;
    expect(isPlainFile(name)).toBe(false);
    expect(pickComponent([name, story], "a")).toEqual({ kind: "file", name });
  }
  for (const extension of [
    "png",
    "csv",
    "woff2",
    "css",
    "glsl",
    "riv",
    "wasm",
  ]) {
    const name = `a.${extension}`;
    expect(isPlainFile(name)).toBe(true);
    expect(pickComponent([name, story], "a")).toEqual({ kind: "none" });
  }
});
