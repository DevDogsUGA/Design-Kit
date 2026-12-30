import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  ADDRESS_SCRIPT,
  fixScripts,
} from "../../src/storybook/frame-addresses";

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

// No test here covers the elements of a page, because they need a browser.
describe("the addresses in a preview below the root of a site", () => {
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
    const data = "data:image/jpeg;base64,/9j/4AAx,/9";
    expect(load(PAGE, "srcset", `${data} 1x`)).toBe(`${data} 1x`);
    expect(load(PAGE, "srcset", `${data} 1x, /b.png 2x`)).toBe(
      `${data} 1x, ${FOLDER}b.png 2x`,
    );
    expect(load(PAGE, "srcset", " /a.png, /b.png 2x")).toBe(
      ` ${FOLDER}a.png, ${FOLDER}b.png 2x`,
    );
  });

  it("changes the scripts of the page before the browser reads them", () => {
    expect(
      fixScripts(
        `<script src="/a.js"></script><script async src='/b.js'></script><script src="//c.d/e.js"></script><script src="./f.js"></script><a href="/g">`,
      ),
    ).toBe(
      `<script src="./a.js"></script><script async src='./b.js'></script><script src="//c.d/e.js"></script><script src="./f.js"></script><a href="/g">`,
    );
  });

  it.each([
    [
      '<script data-note="1 > 0" src="/a.js"></script>',
      '<script data-note="1 > 0" src="./a.js"></script>',
    ],
    ['<script src=" /a.js "></script>', '<script src="./a.js "></script>'],
    ["<SCRIPT SRC=/a.js></SCRIPT>", "<SCRIPT SRC=./a.js></SCRIPT>"],
    [
      '<noscript><script src="/a.js"></noscript><script src="/b.js"></script>',
      '<noscript><script src="/a.js"></noscript><script src="./b.js"></script>',
    ],
    [
      "<script>a('<b>');</script>\n<script\n  src = '/a.js'\n></script>",
      "<script>a('<b>');</script>\n<script\n  src = './a.js'\n></script>",
    ],
  ])("changes the script in %s", (html, expected) => {
    expect(fixScripts(html)).toBe(expected);
  });

  it.each([
    `<script>const text = '<script src="/a.js">';</script>`,
    '<!-- <script src="/a.js"></script> -->',
    `<style>/* <script src="/a.js"></script> */</style>`,
    `<meta content='<script src="/a.js"></script>'>`,
    '<script data-src="/a.js"></script>',
    `<script data-note=' src="/a.js"'></script>`,
    '<script src="./a.js" src="/b.js"></script>',
    '<script src="/\\example.com/a.js"></script>',
    '<script src="/\t/example.com/a.js"></script>',
    '<script src="/&#x2F;example.com/a.js"></script>',
    '<script src="&#47;/example.com/a.js"></script>',
    // A space that does not break the line is part of the address.
    '<script src="\u00a0/a.js"></script>',
    '<script async></script>\n<img src="/a.png">',
  ])("leaves %s alone", (html) => {
    expect(fixScripts(html)).toBe(html);
  });

  it("changes nothing at the root of a server", () => {
    expect(load("/iframe.html", "src", "/logo.png")).toBe("/logo.png");
  });
});
