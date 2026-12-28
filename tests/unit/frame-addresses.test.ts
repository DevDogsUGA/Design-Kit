import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ADDRESS_SCRIPT } from "../../src/storybook/frame-addresses";

/** What an image that never gets into the page gets as its address. */
const load = (page: string, name: "src" | "srcset", text: string): unknown =>
  runInNewContext(
    `class MutationObserver { observe() {} }
     class HTMLImageElement {
       set src(text) { this.given = text; }
       set srcset(text) { this.given = text; }
     }
     ${ADDRESS_SCRIPT}
     const image = new HTMLImageElement();
     image[name] = text;
     image.given;`,
    { document: {}, location: { pathname: page }, name, text },
  );
const PAGE = "/kit/pr-12/storybook-1a/iframe.html";
const FOLDER = "/kit/pr-12/storybook-1a/";

// The check of the review page in a browser covers the elements of a page.
describe("the addresses in a published preview", () => {
  it.each([
    ["/logo.png", `${FOLDER}logo.png`],
    [`${FOLDER}logo.png`, `${FOLDER}logo.png`],
    ["./logo.png", "./logo.png"],
    ["//example.com/logo.png", "//example.com/logo.png"],
    ["https://example.com/logo.png", "https://example.com/logo.png"],
    ["data:image/jpeg;base64,/9j/4AAQ", "data:image/jpeg;base64,/9j/4AAQ"],
  ])("leads %s to %s", (text, expected) => {
    expect(load(PAGE, "src", text)).toBe(expected);
  });

  it("changes each address of a list", () => {
    expect(
      load(PAGE, "srcset", "/a.png 1x, /b.png 2x,/c.png 3x, d.png 4x"),
    ).toBe(`${FOLDER}a.png 1x, ${FOLDER}b.png 2x,${FOLDER}c.png 3x, d.png 4x`);
    const data = "data:image/jpeg;base64,/9j/4AAx,/9 1x";
    expect(load(PAGE, "srcset", data)).toBe(data);
  });

  it("changes nothing at the root of a server", () => {
    expect(load("/iframe.html", "src", "/logo.png")).toBe("/logo.png");
  });
});
