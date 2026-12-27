import { describe, expect, it } from "vitest";
import {
  canJoin,
  codeNames,
  listPieces,
  settableNames,
} from "../../src/review/code-names";

describe("a name that code joins", () => {
  it.each([
    ["btn-shadow", '`btn-${tone}`; tone = "shadow"'],
    ["btn-shadow", '["btn", "shadow"].join("-")'],
    ["btn-shadow", '"btn-" + (isFlat ? "flat" : "shadow")'],
    ["btn-shadow", 'kebab("btnShadow")'],
    ["btn-shadow", "`btn-${key}`; const all = { shadow: 1 }"],
    ["btn-shadow", '`btn-${tone}`; type Tone = "shadow"'],
    ["btn-shadow-lg", '`btn-${tone}-${size}`; ["shadow", "lg"]'],
    ["badgeLarge", '`badge${size}`; size = "Large"'],
    ["tier-3", "`tier-${index}`"],
    ["size-s", '`size-${size}`; size = "s"'],
    ["wave", '"animate-[wave_1s]"'],
    ["data-kind", '{ [`data-${key}`]: 1 }; key = "kind"'],
  ])("is %s for %s", (name, code) => {
    expect(canJoin(name, codeNames(code, "a.tsx").pieces)).toBe(true);
  });

  it.each([
    ["btn-shadow", '".btn"; "shadow-secondary"; "-"'],
    ["btn-shadow", '"btn"; "shadow"'],
    ["btn-shadow", '"btn-"; // shadow'],
    ["btn-shadow", 'const a = <p title="btn-">shadow</p>'],
    ["btn-shadow", '"btn-"; import "shadow"; import("shadow")'],
    ["btn-shadow", '"btn-"; const SHADOW = 1'],
    ["btn-shadow", '["b", "t", "n", "-", "shadow"]'],
  ])("is not %s for %s", (name, code) => {
    expect(canJoin(name, codeNames(code, "a.tsx").pieces)).toBe(false);
  });

  it("asks only about the pieces that listPieces gives", () => {
    expect([...listPieces(["aB"])].sort()).toEqual(["a", "ab", "b"]);
  });
});

describe("the names that a page can set", () => {
  it.each([
    ['<p className="hero md:wide" data-kind="x" />', "hero wide data-kind"],
    ['cn(isOpen ? "hero" : `wide ${more}`)', "hero wide"],
    ["`hero-${size}`; `${size}-hero`; `${a}hero${b}`", ""],
    ['"hero" + size; "x " + (a + "hero"); "wide " + b', "wide"],
    ['type A = "hero"; import "hero"; export * from "hero"', ""],
    ['".hero [data-kind] #wide"; // hero', ""],
    ["const hero = <p>hero</p>;", ""],
    ['clsx("wide", { hero: isOpen })', "hero wide"],
    ["cn({ hero, [wide]: 1 })", "hero"],
    ["save({ hero: 1 })", ""],
    ["node.dataset.kind = kind", "data-kind"],
    ["read(node.dataset.kind)", ""],
  ])("in %s are %s", (code, names) => {
    const found = settableNames(code, "a.tsx");
    expect(
      ["hero", "wide", "data-kind"].filter((name) => found.has(name)),
    ).toEqual(names.split(" ").filter(Boolean));
  });
});
