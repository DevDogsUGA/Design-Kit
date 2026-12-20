import { readdirSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrototypeBatch } from "../../src/prototype/batch";
import { copyText, resolveAgentation } from "../../src/prototype/canvas";
import {
  DEFAULT_PROTOTYPE_VIEWPORTS,
  formatPrototypeBatch,
  frameIdFor,
  groupAnnotationsByFrame,
  type PrototypeAnnotation,
  type PrototypeAnnotationFramePath,
  PrototypeCanvas,
  type PrototypeCanvasProps,
  type PrototypeVariant,
} from "../../src/prototype/index";

const HOST_URL = "http://localhost:5173/compare";
const viewports = DEFAULT_PROTOTYPE_VIEWPORTS;
const variants: PrototypeVariant[] = [
  {
    id: "a",
    label: "Variant A",
    src: "/iframe.html?id=signup--a",
    summary: "One column with a sticky button.",
    axes: { density: "compact", navigation: "tabs" },
  },
  { id: "b", label: "Variant B", src: "/iframe.html?id=signup--b" },
];

let nextId = 0;
const pin = (
  frame?: Partial<PrototypeAnnotationFramePath>,
  fields: Partial<PrototypeAnnotation> = {},
): PrototypeAnnotation => ({
  id: `pin-${nextId++}`,
  comment: "Make this larger",
  element: "button",
  url: HOST_URL,
  ...(frame && { frame: { path: [{ index: 0, ...frame }] } }),
  ...fields,
});

describe("frameIdFor", () => {
  it("is deterministic and keeps plain ids readable", () => {
    expect(frameIdFor("variant-a", "mobile")).toBe(
      "dk-frame-variant-a--mobile",
    );
    expect(frameIdFor("a b/c", "é")).toBe(frameIdFor("a b/c", "é"));
  });

  it("returns only characters that are safe in an id and a selector", () => {
    for (const id of ["a b", "a/b", 'a"><b', "a.b#c", "日本", "🎨", "_", ""]) {
      expect(frameIdFor(id, id)).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
    }
  });

  it("gives every pair of ids its own frame id", () => {
    const parts = [
      ...["", "-", "--", "---", "a", "b", "a-", "-a", "a--b", "a-b", "-b"],
      ...["a b", "a/b", "a_b", "a_20_b", "_20_", "a-/b", "a/-b", "A"],
    ];
    const ids = parts.flatMap((variant) =>
      parts.map((viewport) => frameIdFor(variant, viewport)),
    );
    expect(new Set(ids).size).toBe(parts.length ** 2);
  });
});

describe("groupAnnotationsByFrame", () => {
  const group = (annotations: PrototypeAnnotation[], list = variants) =>
    groupAnnotationsByFrame(annotations, list, viewports);

  it("returns no groups for no annotations", () => {
    expect(group([])).toEqual([]);
  });

  it("matches the frame id before the URL", () => {
    const annotation = pin({
      id: frameIdFor("b", "desktop"),
      url: "http://localhost:5173/iframe.html?id=signup--a",
    });
    expect(group([annotation])).toEqual([
      {
        frameId: "dk-frame-b--desktop",
        variant: variants[1],
        viewport: viewports[1],
        url: "http://localhost:5173/iframe.html?id=signup--a",
        annotations: [annotation],
      },
    ]);
  });

  it("falls back to the URL, including its query string", () => {
    const [found, ...rest] = group([
      pin({ url: "http://localhost:5173/iframe.html?id=signup--b" }),
    ]);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      frameId: "dk-frame-b",
      variant: { id: "b" },
    });
    expect(found?.viewport).toBeUndefined();
  });

  it.each([
    ["the exact src", "/proto/a", "/proto/a"],
    ["an absolute src", "http://x.test/a", "http://x.test/a"],
    ["a root-relative src", "/compare/a", "http://localhost:5173/compare/a"],
    ["a src relative to the host", "a.html", "http://localhost:5173/a.html"],
  ])("matches %s", (_name, src, url) => {
    const variant = { id: "x", label: "X", src };
    expect(group([pin({ url })], [variant])[0]?.variant).toBe(variant);
  });

  it("matches a relative src when the host URL is missing", () => {
    const annotation = pin(
      { url: "http://localhost:5173/iframe.html?id=signup--b" },
      { url: undefined },
    );
    expect(group([annotation])[0]?.variant?.id).toBe("b");
  });

  it("tells apart variants that differ only in the hash", () => {
    const hashed = ["one", "two"].map((id) => ({
      id,
      label: id,
      src: `/proto#/${id}`,
    }));
    const url = "http://localhost:5173/proto#/two";
    expect(group([pin({ url })], hashed)[0]?.variant?.id).toBe("two");
    const unknown = "http://localhost:5173/proto#/three";
    expect(group([pin({ url: unknown })], hashed)[0]?.variant).toBeUndefined();
    expect(
      group([pin({ url: unknown })], hashed.slice(0, 1))[0]?.variant?.id,
    ).toBe("one");
  });

  it.each([
    ["another origin", "https://other.test/iframe.html?id=signup--a"],
    ["another query string", "http://localhost:5173/iframe.html?id=other"],
    ["an invalid URL", "http://"],
  ])("does not match %s", (_name, url) => {
    const [found] = group([pin({ url })]);
    expect(found?.variant).toBeUndefined();
    expect(found?.frameId).toBe(url);
  });

  it("orders by variant, then viewport, then unknown frames, then host", () => {
    const annotations = [
      pin(),
      pin({ id: "other" }),
      pin({ id: frameIdFor("b", "mobile") }),
      pin({ url: "http://localhost:5173/iframe.html?id=signup--a" }),
      pin({ id: frameIdFor("a", "desktop") }),
      pin({ id: frameIdFor("a", "mobile") }, { comment: "first" }),
      pin({ id: frameIdFor("a", "mobile") }, { comment: "second" }),
    ];
    const groups = group(annotations);
    expect(groups.map(({ frameId }) => frameId)).toEqual([
      "dk-frame-a--mobile",
      "dk-frame-a--desktop",
      "dk-frame-a",
      "dk-frame-b--mobile",
      "other",
      "host",
    ]);
    expect(groups[0]?.annotations.map(({ comment }) => comment)).toEqual([
      "first",
      "second",
    ]);
    expect(groups.flatMap((item) => item.annotations)).toHaveLength(
      annotations.length,
    );
    expect(groups.at(-1)?.url).toBe(HOST_URL);
  });

  it("keeps a frame named host apart from the host page", () => {
    expect(group([pin({ id: "host" }), pin()])).toHaveLength(2);
  });
});

describe("formatPrototypeBatch", () => {
  const format = (annotations: PrototypeAnnotation[], output?: string) =>
    createPrototypeBatch({
      output,
      annotations,
      variants,
      viewports,
      createdAt: new Date("2026-12-19T12:00:00Z"),
    });

  it("formats the variant, the frame, and every pin", () => {
    const { report, markdown } = format([
      pin(
        { id: frameIdFor("a", "mobile"), url: "http://localhost/a" },
        {
          comment: "Make this larger\nand darker",
          element: 'button "Sign up"',
          elementPath: "main > .cta",
          reactComponents: "<App> <VariantA> <SignupButton>",
          selectedText: "Sign `up`",
          nearbyText: "Already a member?",
        },
      ),
      pin({ id: frameIdFor("a", "mobile") }, { comment: " " }),
    ]);
    expect(report).toMatchObject({
      createdAt: "2026-12-19T12:00:00.000Z",
      totalAnnotations: 2,
    });
    expect(markdown).toBe(formatPrototypeBatch(report));
    expect(markdown).toBe(`# Prototype feedback batch

2 pins, sent 2026-12-19T12:00:00.000Z

## Variant A (Mobile, 375px)

- Summary: One column with a sticky button.
- Axes:
  - density: compact
  - navigation: tabs
- Frame id: \`dk-frame-a--mobile\`
- Frame URL: \`http://localhost/a\`

1. Make this larger
   and darker
   - Components: \`<App> <VariantA> <SignupButton>\`
   - Element: \`button "Sign up"\`
   - Path: \`main > .cta\`
   - Selected text: \`\` Sign \`up\` \`\`
   - Nearby text: \`Already a member?\`
2. No comment.
   - Element: \`button\`

## Synthesis

1. Lock one token layer. Do not mix tokens from two variants.
2. Build the 3-layer synthesis table before you write code.
`);
  });

  it("has a heading for a group without a variant or a viewport", () => {
    const { markdown } = format([
      pin({ url: "http://localhost:5173/iframe.html?id=signup--b" }),
      pin({ id: "other" }),
      pin(),
    ]);
    expect(markdown.match(/^## .*/gm)).toEqual([
      "## Variant B",
      "## Unknown frame",
      "## Host page",
      "## Synthesis",
    ]);
    expect(markdown).toContain("Viewport: unknown");
  });

  it("keeps layout changes, which are not in the annotations", () => {
    const { report, markdown } = format(
      [],
      "## Page Feedback: /compare\n\n### 1. button\n\n## Suggested Layout Changes\n\nMove the nav.\n",
    );
    expect(report.rawOutput).toContain("Page Feedback");
    expect(markdown).not.toContain("Page Feedback");
    expect(markdown).toContain("## Suggested Layout Changes\n\nMove the nav.");
  });

  it("adds no dashes or curly quotes of its own", () => {
    const { markdown } = format([pin(), pin({ id: "other" })], "## Other\n");
    expect(markdown).not.toMatch(/[\u2013\u2014\u2018\u2019\u201c\u201d]/);
  });
});

describe("PrototypeCanvas", () => {
  const render = (props: Partial<PrototypeCanvasProps> = {}) =>
    renderToStaticMarkup(
      createElement(PrototypeCanvas, { variants, isDev: false, ...props }),
    );
  const iframeIds = (html: string) =>
    [...html.matchAll(/<iframe id="([^"]*)"/g)].map(([, id]) => id);

  it("wraps everything in #app and gives every iframe its own id", () => {
    const html = render();
    expect(html).toMatch(/^<div id="app"/);
    expect(iframeIds(html)).toEqual([
      "dk-frame-a--mobile",
      "dk-frame-a--desktop",
      "dk-frame-b--mobile",
      "dk-frame-b--desktop",
    ]);
    expect(html).toContain('title="Variant A (Mobile)"');
    expect(html).toContain('src="/iframe.html?id=signup--a"');
  });

  it("scrolls the frames in an inner container", () => {
    expect(render()).toMatch(
      /^<div id="app".*<div style="width:100%;overflow-x:auto;overflow-y:visible">.*<iframe/,
    );
  });

  it("shows the title, the controls, and the variant details", () => {
    const html = render({ title: "Signup" });
    expect(html).toContain(">Signup</h1>");
    for (const text of [
      ...["Mobile 375", "Desktop 1280", "50%", "75%", "100%"],
      ...["Variant A · Mobile 375px", "Variant B · Desktop 1280px"],
      ...["One column with a sticky button.", "density: compact"],
    ]) {
      expect(html).toContain(`>${text}<`);
    }
    expect(html).not.toContain("Copy last batch");
  });

  it("scales a frame and reserves its scaled size", () => {
    const html = render({ initialZoom: 0.5, initialViewportIds: ["desktop"] });
    expect(html).toContain("width:640px;height:400px");
    expect(html).toContain(
      "width:1280px;height:800px;transform:scale(0.5);transform-origin:top left",
    );
  });

  it("uses a height of 800 for a viewport without one", () => {
    const html = render({
      viewports: [{ id: "tablet", label: "Tablet", width: 768 }],
    });
    expect(html).toContain('width="768" height="800"');
  });

  it("shows only the initial variants and viewports", () => {
    const html = render({
      initialVariantIds: ["b"],
      initialViewportIds: ["mobile"],
    });
    expect(iframeIds(html)).toEqual(["dk-frame-b--mobile"]);
  });

  it("explains an empty canvas", () => {
    expect(render({ variants: [] })).toContain("has no variants");
    const html = render({ initialVariantIds: [] });
    expect(html).toContain("Select at least one variant");
    expect(html).not.toContain("<iframe");
  });

  it("does not load or mention Agentation in production", () => {
    const loadAgentation = vi.fn();
    const html = render({ loadAgentation });
    expect(loadAgentation).not.toHaveBeenCalled();
    expect(html).not.toContain("agentation");
  });

  it("renders on the server in development without loading Agentation", () => {
    const loadAgentation = vi.fn();
    expect(render({ isDev: true, loadAgentation })).toBe(render());
    expect(loadAgentation).not.toHaveBeenCalled();
  });
});

describe("resolveAgentation", () => {
  it("returns the component", async () => {
    const Agentation = () => null;
    expect(await resolveAgentation(async () => ({ Agentation }))).toBe(
      Agentation,
    );
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("Cannot find package"))],
    ["resolves to null", () => Promise.resolve(null)],
    ["has no Agentation export", () => Promise.resolve({})],
    [
      "throws",
      () => {
        throw new Error("no loader");
      },
    ],
  ])("returns null when the loader %s", async (_name, load) => {
    expect(await resolveAgentation(load)).toBeNull();
  });
});

describe("copyText", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports whether the clipboard took the text", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    expect(await copyText("batch")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("batch");

    writeText.mockRejectedValueOnce(new Error("denied"));
    expect(await copyText("batch")).toBe(false);
    vi.stubGlobal("navigator", {});
    expect(await copyText("batch")).toBe(false);
  });
});

describe("browser safety", () => {
  const folder = new URL("../../src/prototype/", import.meta.url);

  it.each(readdirSync(folder))(
    "%s imports only React and its folder",
    (file) => {
      const source = readFileSync(new URL(file, folder), "utf8");
      const imported = [...source.matchAll(/\bfrom "([^"]+)"/g)].map(
        ([, specifier]) => specifier,
      );
      expect(
        imported.filter((specifier) => !/^(react$|\.\/)/.test(specifier!)),
      ).toEqual([]);
      expect(source).not.toMatch(/import "|require\(|["']node:/);
    },
  );
});
