import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoadedFiles } from "../../src/addon/loaded";
import { sendPageLoads } from "../../src/addon/page-loads";
import { parsePageLoads, parseReport } from "../../src/review/preview-report";

const ORIGIN = "http://localhost:6006";

describe("the files that a page reports", () => {
  let look: (names: string[]) => void;
  let sent: unknown[];
  let location: { origin: string; href: string; search: string };

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    location = { origin: ORIGIN, href: "", search: "" };
    open("button--default");
    vi.stubGlobal("location", location);
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        constructor(see: (list: unknown) => void) {
          look = (names) =>
            see({ getEntries: () => names.map((name) => ({ name })) });
        }
        observe() {}
      },
    );
    vi.stubGlobal("fetch", (_: string, { body }: { body: string }) => {
      sent.push(JSON.parse(body));
      return Promise.resolve();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Storybook does this when the studio asks for another story. */
  function open(story: string) {
    location.search = `?viewMode=story&id=${story}`;
    location.href = `${ORIGIN}/iframe.html${location.search}`;
  }
  const stories = () =>
    sent.map((loads) => {
      const { story, addresses } = parsePageLoads(loads)!;
      return [story, addresses];
    });

  it("belong to the story that the page shows when they come", () => {
    sendPageLoads();
    look([`${ORIGIN}/button.ts?t=1`, "https://fonts.example/a.woff2"]);
    open("card--default");
    look([`${ORIGIN}/card.ts`]);
    vi.runAllTimers();
    expect(stories()).toEqual([
      ["button--default", ["/button.ts?t=1"]],
      ["card--default", ["/card.ts"]],
    ]);
    expect(new Set(sent.map((loads) => parsePageLoads(loads)!.page)).size).toBe(
      1,
    );
  });

  it("have another page name in another page", () => {
    sendPageLoads();
    look([`${ORIGIN}/button.ts`]);
    sendPageLoads();
    look([`${ORIGIN}/button.ts`]);
    vi.runAllTimers();
    expect(new Set(sent.map((loads) => parsePageLoads(loads)!.page)).size).toBe(
      2,
    );
  });

  it("wait for a story in a page that shows none", () => {
    location.search = "";
    sendPageLoads();
    look([`${ORIGIN}/button.ts`]);
    vi.runAllTimers();
    expect(sent).toEqual([]);
  });
});

describe("the report of the addon", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-loaded-")));
    for (const name of ["shared.ts", "button.ts", "card.ts"])
      writeFileSync(join(root, name), "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const loaded = () =>
    createLoadedFiles(root, {
      sourcesOf: (address) => [join(root, address)],
    });
  const inRoot = (name: string) => join(root, name);

  it("says which other stories a page has shown", () => {
    const list = loaded();
    const page = "1";
    list.name({ page, story: "button--a", addresses: ["/shared.ts"] });
    list.name({ page, story: "card--a", addresses: ["/card.ts"] });
    const report = list.report([]);
    expect(report.files).toEqual([
      {
        ...{ file: inRoot("shared.ts"), stories: ["button--a"] },
        nearStories: ["card--a"],
      },
      {
        ...{ file: inRoot("card.ts"), stories: ["card--a"] },
        nearStories: ["button--a"],
      },
    ]);
    expect(parseReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });

  it("keeps two pages apart", () => {
    const list = loaded();
    list.name({ page: "1", story: "button--a", addresses: ["/button.ts"] });
    list.name({ page: "2", story: "card--a", addresses: ["/card.ts"] });
    expect(list.report([]).files).toEqual([
      { file: inRoot("button.ts"), stories: ["button--a"] },
      { file: inRoot("card.ts"), stories: ["card--a"] },
    ]);
  });
});
