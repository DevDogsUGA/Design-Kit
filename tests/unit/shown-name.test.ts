import { expect, it } from "vitest";
import { shownName } from "../../src/bundle/shown-name";

it("cannot give a command to the log of GitHub", () => {
  expect(shownName("::error::x")).toBe('"::error::x"');
  expect(shownName("a\n::error::x")).toBe('"a ::error::x"');
  expect(shownName("a##[add-mask]x")).not.toContain("##[");
});
