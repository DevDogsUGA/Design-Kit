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
  let hide: (event: { persisted: boolean }) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    location = { origin: ORIGIN, href: "", search: "" };
    open("button--default");
    vi.stubGlobal("location", location);
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", {
      addEventListener: (_: string, listen: typeof hide) => (hide = listen),
    });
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

  it("come with a goodbye when the page closes", () => {
    sendPageLoads();
    look([`${ORIGIN}/button.ts`]);
    hide({ persisted: false });
    expect(
      sent.map((loads) => {
        const { addresses, isGone } = parsePageLoads(loads)!;
        return [addresses, isGone];
      }),
    ).toEqual([
      [["/button.ts"], false],
      [[], true],
    ]);
  });

  it("come without a goodbye when the browser keeps the page", () => {
    sendPageLoads();
    look([`${ORIGIN}/button.ts`]);
    hide({ persisted: true });
    expect(sent.map((loads) => parsePageLoads(loads)!.isGone)).toEqual([false]);
  });
});

describe("the report of the addon", () => {
  let root: string;
  let looks: number;
  beforeEach(() => {
    vi.useFakeTimers();
    looks = 0;
    root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-loaded-")));
    for (const name of ["shared.ts", "button.ts", "card.ts"])
      writeFileSync(join(root, name), "");
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  const loaded = () =>
    createLoadedFiles(root, {
      sourcesOf: (address) => {
        looks += 1;
        return [join(root, address.split("?")[0] ?? "")];
      },
    });
  const inRoot = (name: string) => join(root, name);

  it("says which other stories a page has shown", () => {
    const list = loaded();
    const page = { page: "1", isGone: false };
    list.name({ ...page, story: "button--a", addresses: ["/shared.ts"] });
    list.name({ ...page, story: "card--a", addresses: ["/card.ts"] });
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
    const isGone = false;
    list.name({
      ...{ page: "1", story: "button--a", isGone },
      addresses: ["/button.ts"],
    });
    list.name({
      ...{ page: "2", story: "card--a", isGone },
      addresses: ["/card.ts"],
    });
    expect(list.report([]).files).toEqual([
      { file: inRoot("button.ts"), stories: ["button--a"] },
      { file: inRoot("card.ts"), stories: ["card--a"] },
    ]);
  });

  it("has each file once, however many times it was saved", () => {
    const list = loaded();
    for (let time = 1_000_000_000_000; time < 1_000_000_000_500; time += 1) {
      list.ask(`/button.ts?t=${time}`);
      list.name({
        ...{ page: "1", story: "button--a", isGone: false },
        addresses: [`/button.ts?t=${time}`],
      });
    }
    expect(list.report([]).files).toEqual([
      { file: inRoot("button.ts"), stories: ["button--a"] },
    ]);
    expect(looks).toBe(1);
  });

  it("says that nobody has named the newest code of a file", () => {
    const list = loaded();
    const [old, next] = ["/button.ts", "/button.ts?t=1000000000000"];
    const page = { page: "1", story: "button--a", isGone: false };
    list.ask(old);
    list.name({ ...page, addresses: [old] });
    list.ask(next);
    const file = inRoot("button.ts");
    expect(list.report([]).files).toEqual([
      { file, stories: ["button--a"] },
      { file, stories: null },
    ]);
    list.name({ ...page, addresses: [next] });
    expect(list.report([]).files).toEqual([{ file, stories: ["button--a"] }]);
  });

  it("says that a page asks for a file that another page has named (S3)", () => {
    const list = loaded();
    const file = inRoot("card.ts");
    const name = (page: string, story: string) =>
      list.name({ page, story, addresses: ["/card.ts"], isGone: false });
    list.ask("/card.ts")();
    name("1", "card--a");
    expect(list.report([]).asked).toEqual([]);
    vi.advanceTimersByTime(60_000);
    list.ask("/card.ts")();
    list.ask("/card.ts")();
    const asked = [{ file, at: Date.now() }];
    expect(list.report([]).asked).toEqual(asked);
    // One of the two pages has not said it yet.
    name("2", "card--a");
    expect(list.report([]).asked).toEqual(asked);
    name("3", "button--a");
    const report = list.report([]);
    expect(report).toMatchObject({
      files: [{ file, stories: ["card--a", "button--a"] }],
      asked: [],
    });
    expect(parseReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });

  it("can lack the list of the files that a page asks for (S3)", () => {
    const { asked: _, ...older } = loaded().report([]);
    expect(parseReport(older)).toEqual(older);
    expect(parseReport({ ...older, asked: [{ file: "a.ts" }] })).toBeNull();
  });

  it("forgets that a page has asked when it left without a word (S3)", () => {
    const list = loaded();
    list.ask("/card.ts")();
    vi.advanceTimersByTime(9000);
    expect(list.report([]).asked).toHaveLength(1);
    vi.advanceTimersByTime(2000);
    expect(list.report([]).asked).toEqual([]);
  });

  it("knows a request until its response has ended (B5)", () => {
    const list = loaded();
    const asked = [{ file: inRoot("card.ts"), at: Date.now() }];
    const end = list.ask("/card.ts?t=1");
    vi.advanceTimersByTime(60_000);
    expect(list.report([]).asked).toEqual(asked);
    // Another page loads the same file, and then a newer code of it.
    list.ask("/card.ts?t=1")();
    const name = (address: string) =>
      list.name({
        ...{ page: "1", story: "card--a", isGone: false },
        addresses: [address],
      });
    name("/card.ts?t=1");
    list.ask("/card.ts?t=2")();
    name("/card.ts?t=2");
    vi.advanceTimersByTime(60_000);
    expect(list.report([]).asked).toEqual(asked);
    end();
    vi.advanceTimersByTime(9000);
    expect(list.report([]).asked).toEqual(asked);
    vi.advanceTimersByTime(2000);
    expect(list.report([]).asked).toEqual([]);
  });

  it("says which response has not ended, and since when (S1)", () => {
    const list = loaded();
    const file = inRoot("card.ts");
    const endFirst = list.ask("/card.ts");
    vi.advanceTimersByTime(1000);
    const endSecond = list.ask("/card.ts");
    const second = Date.now();
    expect(list.report([]).open).toEqual([{ file, at: second - 1000 }]);
    endFirst();
    const report = list.report([]);
    expect(report.open).toEqual([{ file, at: second }]);
    expect(parseReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(parseReport({ ...report, open: [{ file }] })).toBeNull();
    // The page has left. It can no longer ask for more files.
    endSecond();
    expect(list.report([])).toMatchObject({ asked: [{ file }], open: [] });
  });

  it("keeps a request for an older address when a newer one comes", () => {
    const list = loaded();
    const asked = [{ file: inRoot("card.ts"), at: Date.now() }];
    const end = list.ask("/card.ts?t=1700000000001");
    // A hot update gives the file a new time, and only that code arrives.
    list.ask("/card.ts?t=1700000000002")();
    list.name({
      ...{ page: "1", story: "card--a", isGone: false },
      addresses: ["/card.ts?t=1700000000002"],
    });
    expect(list.report([]).asked).toEqual(asked);
    end();
    vi.advanceTimersByTime(11_000);
    expect(list.report([]).asked).toEqual([]);
  });

  it("keeps the request of a page when other pages name the file", () => {
    const list = loaded();
    const asked = [{ file: inRoot("card.ts"), at: Date.now() }];
    const end = list.ask("/card.ts");
    list.ask("/card.ts")();
    // The second of them had the file in its own cache.
    for (const page of ["1", "2"])
      list.name({
        ...{ page, story: "card--a", isGone: false },
        addresses: ["/card.ts"],
      });
    end();
    vi.advanceTimersByTime(5000);
    expect(list.report([]).asked).toEqual(asked);
  });

  it("keeps the files and the near stories of a page that is gone", () => {
    const list = loaded();
    const page = { page: "1", isGone: false };
    list.name({ ...page, story: "button--a", addresses: ["/shared.ts"] });
    list.name({ ...page, story: "card--a", addresses: ["/card.ts"] });
    const before = list.report([]).files;
    list.name({ page: "1", story: "card--a", addresses: [], isGone: true });
    vi.advanceTimersByTime(60_000);
    expect(list.report([]).files).toEqual(before);
    // The page is forgotten, so a story of the same name is another page now.
    list.name({ ...page, story: "chip--a", addresses: ["/button.ts"] });
    expect(list.report([]).files).toEqual([
      ...before,
      { file: inRoot("button.ts"), stories: ["chip--a"] },
    ]);
  });

  it("takes a list that arrives just after the goodbye of its page", () => {
    const list = loaded();
    const page = { page: "1", isGone: false };
    list.name({ ...page, story: "button--a", addresses: ["/shared.ts"] });
    list.name({ page: "1", story: "card--a", addresses: [], isGone: true });
    vi.advanceTimersByTime(1000);
    list.report([]);
    list.name({ ...page, story: "card--a", addresses: ["/card.ts"] });
    expect(list.report([]).files).toEqual([
      {
        ...{ file: inRoot("shared.ts"), stories: ["button--a"] },
        nearStories: ["card--a"],
      },
      {
        ...{ file: inRoot("card.ts"), stories: ["card--a"] },
        nearStories: ["button--a"],
      },
    ]);
  });
});
