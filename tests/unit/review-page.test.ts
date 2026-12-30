import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BundleItem, ReviewBundle } from "../../src/bundle/bundle-file";
import type { GateFile, GateItem } from "../../src/gate/gate-file";
import { formatRecord, readRecord } from "../../src/gate/record";
import { ItemList, ItemPanel } from "../../src/review/page/design";
import { Finish } from "../../src/review/page/finish";
import {
  type BundleState,
  bundleStateOf,
  closeApprovals,
  listPageItems,
  type PageItem,
} from "../../src/review/page/items";
import {
  addComment,
  approve,
  describePin,
  listOpen,
  type Marks,
  mergeRecord,
  readMarks,
  recordOf,
  removeComment,
  storageKey,
  withdraw,
  writeMarks,
} from "../../src/review/page/marks";
import type { VersionCheck } from "../../src/review/page/load";
import type * as Shortcuts from "../../src/review/ui/shortcuts";

// The real hook has no answer for a render without a browser.
vi.mock("../../src/review/ui/shortcuts", async (importOriginal) => ({
  ...(await importOriginal<typeof Shortcuts>()),
  useIsHeld: () => false,
}));

const HEAD = "1".repeat(40);
const OLD = "3".repeat(40);
const hash = (digit: string) => digit.repeat(64);

const gate = (items: GateItem[], change: Partial<GateFile> = {}): GateFile => ({
  designKitGate: 1,
  host: "github",
  repository: "acme/web",
  change: {
    id: "12",
    url: "https://github.com/acme/web/pull/12",
    head: HEAD,
    base: { branch: "main", commit: "2".repeat(40) },
    author: { id: "7", name: "ada" },
  },
  createdAt: "2026-12-27T10:00:00.000Z",
  authorCanApprove: false,
  apps: [{ folder: ".", id: "root" }],
  items,
  otherFiles: [],
  notes: [],
  ...change,
});
const gateItem = (
  story: string,
  state: "changed" | "added" | "unchanged",
  app = "root",
): GateItem => ({ story, app, state, hash: hash("a"), files: [] });

const item = (
  story: string,
  uses: string[] = [],
  name = story,
): BundleItem => ({
  ...{ story, name, uses, id: `x-${story}`, group: "Components" },
  ...{ kind: "component", status: null, props: null, files: {} },
  stories: [{ id: `x-${story}--plain`, slug: "plain", name: "Plain" }],
});
const bundle = (
  items: BundleItem[],
  head: string | null = HEAD,
  path = "",
): ReviewBundle => ({
  ...{ designKitBundle: 1, kitVersion: "0.6.0", head, base: null, items },
  app: { name: "web", path },
  colorSchemes: ["light", "dark"],
  devices: {
    desktop: { width: 1280, height: 800 },
    tablet: { width: 768, height: 1024 },
    phone: { width: 390, height: 844 },
  },
  ...{ design: null, storyTests: null, problems: [] },
  storybook: { files: 1, bytes: 1 },
  digests: { file: hash("d"), storybook: hash("e"), images: null },
});
const bundles = (
  file: GateFile,
  entries: Record<string, ReviewBundle>,
): Map<string, BundleState> =>
  new Map(
    Object.entries(entries).map(([id, one]) => {
      const folder = file.apps.find((app) => app.id === id)?.folder ?? ".";
      return [
        id,
        bundleStateOf(file, { folder }, { kind: "read", bundle: one }),
      ];
    }),
  );
const namesOf = (items: readonly PageItem[]) =>
  items.map(({ place, story }) => `${place} ${story}`);
const find = (items: readonly PageItem[], story: string): PageItem => {
  const found = items.find((one) => one.story === story);
  if (!found) throw new Error(`There is no ${story}.`);
  return found;
};

describe("listPageItems", () => {
  it("puts changed, new and unknown items first, then the rest", () => {
    const file = gate([
      gateItem("rest.tsx", "unchanged"),
      gateItem("page.tsx", "unchanged"),
      gateItem("card.tsx", "unchanged"),
      {
        story: "odd.tsx",
        app: "root",
        state: "unknown",
        reasons: ["No."],
        files: [],
      },
      { story: "gone.tsx", app: "root", state: "removed", files: [] },
      gateItem("new.tsx", "added"),
      gateItem("button.tsx", "changed"),
    ]);
    const items = listPageItems(
      file,
      bundles(file, {
        root: bundle([
          item("rest.tsx"),
          item("page.tsx", ["card.tsx"]),
          item("card.tsx", ["button.tsx"], "Card"),
          item("button.tsx", [], "Button"),
          item("odd.tsx"),
          item("new.tsx"),
        ]),
      }),
    );
    expect(namesOf(items)).toEqual([
      "review button.tsx",
      "review new.tsx",
      "review odd.tsx",
      "other card.tsx",
      "other page.tsx",
      "other rest.tsx",
      "removed gone.tsx",
    ]);
    // Its hash covers Button, so the gate knows that Button cannot affect it.
    expect(find(items, "card.tsx").because).toEqual([]);
    expect(find(items, "button.tsx").because).toEqual([]);
  });

  it("names the changed items that a changed item uses, and keeps its place", () => {
    // A hash covers every import, so the gate says "changed" for both.
    const file = gate([
      gateItem("card.tsx", "changed"),
      gateItem("button.tsx", "changed"),
    ]);
    const items = listPageItems(
      file,
      bundles(file, {
        root: bundle([
          item("card.tsx", ["button.tsx"], "Card"),
          item("button.tsx", [], "Button"),
        ]),
      }),
    );
    expect(find(items, "card.tsx")).toMatchObject({
      place: "review",
      because: ["Button"],
      approval: { kind: "open" },
    });
    expect(find(items, "button.tsx").because).toEqual([]);
  });

  const changed = (story: string, ...paths: string[]) => ({
    ...gateItem(story, "changed"),
    files: paths.map((path) => ({
      ...{ path, oldPath: null, isRemoved: false },
      ...{ kind: "text" as const, diff: "" },
    })),
  });

  it("puts items with an own change before those that changed through another", () => {
    const file = gate([
      changed("card.tsx", "button.css"),
      changed("form.tsx", "button.css", "form.css"),
      changed("odd.tsx"),
      changed("button.tsx", "button.css"),
    ]);
    const items = listPageItems(
      file,
      bundles(file, {
        root: bundle([
          item("card.tsx", ["button.tsx"], "A card"),
          item("form.tsx", ["button.tsx"], "Form"),
          item("odd.tsx", ["button.tsx"], "Odd"),
          item("button.tsx", [], "Button"),
        ]),
      }),
    );
    // Nothing says which file of Odd changed, so it counts as its own.
    expect(items.map(({ story, through }) => [story, ...through])).toEqual([
      ["odd.tsx"],
      // Nobody else has form.css, and three have button.css.
      ["form.tsx"],
      ["button.tsx"],
      ["card.tsx", "Button"],
    ]);
    expect(find(items, "card.tsx").because).toEqual(["Button"]);
  });

  it("names only the item with the change, and .storybook for a change there", () => {
    const uses = bundle([
      item("page.tsx", ["card.tsx", "button.tsx"], "Page"),
      // Only the story of Card imports Button.
      item("card.tsx", ["button.tsx"], "Card"),
      item("button.tsx", [], "Button"),
    ]);
    const throughOf = (...items: GateItem[]) => {
      const file = gate(items);
      const listed = listPageItems(file, bundles(file, { root: uses }));
      return Object.fromEntries(
        listed.map(({ story, through }) => [story, through]),
      );
    };
    expect(
      throughOf(
        changed("page.tsx", "button.css"),
        changed("card.tsx", "button.css"),
        changed("button.tsx", "button.css"),
      ),
    ).toEqual({
      "page.tsx": ["Button"],
      "card.tsx": ["Button"],
      "button.tsx": [],
    });
    const head = ".storybook/preview-head.html";
    expect(
      throughOf(
        changed("page.tsx", head, "button.css"),
        changed("card.tsx", head),
        changed("button.tsx", head, "button.css"),
      ),
    ).toEqual({
      "page.tsx": ["Button"],
      "card.tsx": [".storybook"],
      "button.tsx": [],
    });
    // Nobody edited the code of Button, and Card shows the same picture.
    const picture = "public/brand/logo.png";
    expect(
      throughOf(
        changed("page.tsx", picture, "page.css"),
        changed("card.tsx", picture),
        changed("button.tsx", picture),
      ),
    ).toEqual({
      "page.tsx": [],
      "card.tsx": ["Button"],
      "button.tsx": ["logo.png"],
    });
  });

  it("names a request for a change below in the list, and still asks for a review", () => {
    const requestedBelow = ["ada asks for a change to it in pull request 11."];
    const file = gate([
      {
        ...{ story: "card.tsx", app: "root", state: "changed", files: [] },
        ...{ hash: hash("a"), requestedBelow },
      },
    ]);
    const shown = bundle([item("card.tsx", [], "Card")]);
    const items = listPageItems(file, bundles(file, { root: shown }));
    expect(items).toMatchObject([
      { requestedBelow, approvedBelow: [], approval: { kind: "open" } },
    ]);
    const marks: Marks = new Map();
    expect(listOpen(items, marks)).toHaveLength(1);
    expect(
      renderToStaticMarkup(
        createElement(ItemList, { items, marks, selected: null }),
      ),
    ).toContain(requestedBelow[0]);
  });

  it("asks for no review of what someone approved below, and still offers it", () => {
    const approvedBelow = ["ada approved it in pull request 11."];
    const file = gate([
      {
        ...{ story: "card.tsx", app: "root", state: "changed", files: [] },
        ...{ hash: hash("a"), approvedBelow },
      },
      gateItem("button.tsx", "changed"),
    ]);
    const shown = bundle([
      item("card.tsx", [], "Card"),
      item("button.tsx", [], "Button"),
    ]);
    const items = listPageItems(file, bundles(file, { root: shown }));
    const card = find(items, "card.tsx");
    expect(card).toMatchObject({ approvedBelow, approval: { kind: "open" } });
    const none: Marks = new Map();
    expect(listOpen(items, none).map(({ name }) => name)).toEqual(["Button"]);
    expect(
      listOpen(items, approve(none, find(items, "button.tsx"))),
    ).toHaveLength(0);
    expect([...approve(none, card).keys()]).toEqual(["card.tsx"]);
    const list = renderToStaticMarkup(
      createElement(ItemList, { items, marks: none, selected: null }),
    );
    expect(list).toMatch(
      /Changed in this pull request.*Button.*Approved below in the stack.*Card.*ada approved it in pull request 11\./,
    );
  });

  it("keeps the items of each app together, in the order of the file", () => {
    const file = gate(
      [
        gateItem("b/one.tsx", "changed", "b"),
        gateItem("a/two.tsx", "changed", "a"),
        gateItem("b/three.tsx", "added", "b"),
      ],
      {
        apps: [
          { folder: "a", id: "a" },
          { folder: "b", id: "b" },
        ],
      },
    );
    expect(namesOf(listPageItems(file, new Map()))).toEqual([
      "review a/two.tsx",
      "review b/one.tsx",
      "review b/three.tsx",
    ]);
  });

  it("offers Approve only for a known item that the current bundle shows", () => {
    const file = gate([
      gateItem("ok.tsx", "changed"),
      gateItem("absent.tsx", "changed"),
      gateItem("same.tsx", "unchanged"),
      {
        story: "odd.tsx",
        app: "root",
        state: "unknown",
        reasons: ["A link."],
        files: [],
      },
    ]);
    const items = listPageItems(
      file,
      bundles(file, {
        root: bundle([item("ok.tsx"), item("same.tsx"), item("odd.tsx")]),
      }),
    );
    expect(find(items, "ok.tsx").approval).toEqual({
      kind: "open",
      hash: hash("a"),
    });
    for (const [story, reason] of [
      ["absent.tsx", "no preview"],
      ["same.tsx", "does not change"],
      ["odd.tsx", "A link."],
    ] as const)
      expect(find(items, story).approval).toEqual({
        kind: "closed",
        reason: expect.stringContaining(reason),
      });
  });

  it("offers no Approve for a bundle of another commit, and names the commit", () => {
    const file = gate([gateItem("a.tsx", "changed")]);
    for (const head of [OLD, null]) {
      const [only] = listPageItems(
        file,
        bundles(file, { root: bundle([item("a.tsx")], head) }),
      );
      expect(only?.shown?.story).toBe("a.tsx");
      expect(only?.approval).toEqual({
        kind: "closed",
        reason: expect.stringContaining(head ? "33333333" : "no commit"),
      });
    }
  });

  it("shows the other apps when one has no bundle", () => {
    const file = gate(
      [
        gateItem("a/x.tsx", "changed", "a"),
        gateItem("b/y.tsx", "changed", "b"),
      ],
      {
        apps: [
          { folder: "a", id: "a" },
          { folder: "b", id: "b" },
        ],
      },
    );
    const items = listPageItems(
      file,
      bundles(file, {
        // It names another app than the one in its place.
        a: bundle([item("a/x.tsx")], HEAD, "b"),
        b: bundle([item("b/y.tsx")], HEAD, "b"),
      }),
    );
    expect(find(items, "a/x.tsx")).toMatchObject({
      shown: null,
      approval: {
        kind: "closed",
        reason: expect.stringContaining("another app"),
      },
      canRequest: true,
    });
    expect(find(items, "b/y.tsx").approval.kind).toBe("open");
  });

  it("names an item after its file when no bundle does", () => {
    const file = gate([gateItem("src/ui/nav-link.stories.tsx", "changed")]);
    expect(listPageItems(file, new Map())[0]?.name).toBe("nav-link");
  });

  it("lets nobody mark an item whose path no record can hold", () => {
    const story = "a\n<img src=x>.tsx";
    const file = gate([
      gateItem(story, "changed"),
      gateItem("b.tsx", "changed"),
    ]);
    const items = listPageItems(
      file,
      bundles(file, { root: bundle([item("b.tsx")]) }),
    );
    expect(find(items, story)).toMatchObject({
      canRequest: false,
      approval: { kind: "closed", reason: expect.stringContaining("path") },
    });
    // The path on screen has no line break and no hidden character.
    expect(find(items, story).path).toBe("a <img src=x>.tsx");
  });
});

describe("the marks", () => {
  const file = gate([
    gateItem("b.tsx", "changed"),
    gateItem("a.tsx", "changed"),
    gateItem("same.tsx", "unchanged"),
  ]);
  const items = listPageItems(
    file,
    bundles(file, {
      root: bundle([item("a.tsx"), item("b.tsx"), item("same.tsx")]),
    }),
  );
  const [a, b] = [find(items, "a.tsx"), find(items, "b.tsx")];
  const none: Marks = new Map();

  it("become a record with the hash of gate.json", () => {
    const marks = addComment(approve(none, a), b, {
      text: "The border is too light.",
      variation: "plain/phone/dark",
    });
    const text = formatRecord(recordOf(file, items, marks));
    expect(text.kind).toBe("text");
    expect(readRecord(text.kind === "text" ? text.text : "")).toEqual({
      kind: "record",
      record: {
        head: HEAD,
        items: [
          { story: "a.tsx", verdict: "approved", hash: hash("a") },
          {
            story: "b.tsx",
            verdict: "changes",
            comments: [
              {
                text: "The border is too light.",
                variation: "plain/phone/dark",
              },
            ],
          },
        ],
      },
    });
  });

  it("have one verdict for each item", () => {
    const asked = addComment(approve(none, a), a, { text: "No." });
    expect(asked.get("a.tsx")?.verdict).toBe("changes");
    // An approval would throw the comment away.
    expect(approve(asked, a)).toBe(asked);
    expect(removeComment(asked, "a.tsx", 0).size).toBe(0);
    expect(withdraw(approve(none, a), "a.tsx").size).toBe(0);
  });

  it("hold no approval of an item that nobody can approve", () => {
    expect(approve(none, find(items, "same.tsx")).size).toBe(0);
  });

  it("come back from the storage of the tab", () => {
    const marks = addComment(approve(none, a), b, {
      text: "Why?",
      variation: "plain/phone/dark",
      pin: { path: "main > h2", name: "h2", version: "1" },
    });
    expect(readMarks(writeMarks(marks), items)).toEqual(marks);
  });

  it("keep the text of a comment whose pin names no version", () => {
    const said = { text: "On the element h2: Why?", variation: "plain/phone" };
    const pin = { path: "main > h2", name: "h2" };
    const kept = new Map([["b.tsx", { verdict: "changes", comments: [said] }]]);
    const stored = [
      ["b.tsx", { verdict: "changes", comments: [{ ...said, pin }] }],
    ];
    expect(readMarks(JSON.stringify(stored), items)).toEqual(kept);
  });

  it("drop what the storage must not say", () => {
    const readNow = (text: string | null) => readMarks(text, items);
    const stored = (value: unknown) => readNow(JSON.stringify(value));
    expect(readNow("{").size).toBe(0);
    expect(readNow(null).size).toBe(0);
    for (const mark of [
      ["a.tsx", { verdict: "approved", hash: hash("b") }],
      ["same.tsx", { verdict: "approved", hash: hash("a") }],
      ["other.tsx", { verdict: "approved", hash: hash("a") }],
      ["a.tsx", { verdict: "approved" }],
      ["a.tsx", { verdict: "changes", comments: [] }],
      ["a.tsx", { verdict: "changes", comments: [{ text: 1 }] }],
      ["../a.tsx", { verdict: "changes", comments: [{ text: "x" }] }],
      ["a.tsx", null],
      "a.tsx",
    ])
      expect(stored([mark]).size).toBe(0);
    expect(
      stored([["a.tsx", { verdict: "approved", hash: hash("a") }]]).size,
    ).toBe(1);
  });

  it("belong to one pull request, whatever its commit is", () => {
    const newer = { ...file, change: { ...file.change, head: OLD } };
    expect(storageKey(newer, "marks")).toBe(storageKey(file, "marks"));
    const keys = [
      storageKey(file, "marks"),
      storageKey(file, "drafts"),
      storageKey({ ...file, repository: "acme/other" }, "marks"),
      storageKey({ ...file, change: { ...file.change, id: "13" } }, "marks"),
    ];
    expect(new Set(keys).size).toBe(4);
  });

  it("outlive a new commit, except approvals of another version", () => {
    const newer = gate(
      [
        { ...gateItem("a.tsx", "changed"), state: "changed", hash: hash("a") },
        { ...gateItem("b.tsx", "changed"), state: "changed", hash: hash("9") },
        gateItem("same.tsx", "unchanged"),
      ],
      { change: { ...file.change, head: OLD } },
    );
    // The build of the new commit still runs.
    const now = listPageItems(
      newer,
      bundles(newer, { root: bundle([item("a.tsx"), item("b.tsx")]) }),
    );
    expect(find(now, "a.tsx").approval.kind).toBe("closed");
    const approved = approve(approve(none, a), b);
    const marks = addComment(approved, find(items, "same.tsx"), {
      text: "Hm.",
    });
    expect([...readMarks(writeMarks(marks), now)]).toEqual([
      ["a.tsx", { verdict: "approved", hash: hash("a") }],
      ["same.tsx", { verdict: "changes", comments: [{ text: "Hm." }] }],
    ]);
  });

  it("get no approval after the page found a newer version", () => {
    const closed = closeApprovals(items, "There is a newer version.");
    expect(approve(none, find(closed, "a.tsx")).size).toBe(0);
    expect(find(closed, "a.tsx").approval).toEqual({
      ...{ kind: "closed", reason: "There is a newer version." },
    });
    // It keeps the more exact reason of the others.
    expect(find(closed, "same.tsx")).toEqual(find(items, "same.tsx"));
    const older = mergeRecord(none, closed, {
      head: HEAD,
      items: [{ story: "a.tsx", verdict: "approved", hash: hash("a") }],
    });
    expect(older).toMatchObject({ added: 0, dropped: ["a.tsx"] });
  });

  it("give a review to copy only while the page is up to date", () => {
    const show = (isOutdated: boolean) =>
      renderToStaticMarkup(
        createElement(Finish, {
          ...{ gate: file, items, isOutdated },
          marks: approve(none, a),
          drafts: { get: () => null, set: () => {} },
          onChange: () => {},
          onReload: () => {},
        }),
      );
    const current = show(false);
    expect(current).toContain("Copy the review");
    expect(current).toContain(hash("a"));
    expect(current).not.toContain("Load the page again");
    const outdated = show(true);
    expect(current).toContain("You can post the review now");
    expect(outdated).not.toContain("You can post the review now");
    expect(outdated).not.toContain("Copy the review");
    // The text of the review is not there to select either.
    expect(outdated).not.toContain(hash("a"));
    expect(outdated).toContain("so you cannot copy this one");
    expect(outdated).toContain("Load the page again");
    // The person still sees what they decided.
    expect(outdated).toContain("You approve");
  });

  it("take no draft that lost its element, and the page says why", () => {
    const same: VersionCheck = { kind: "same" };
    const show = (version?: string) =>
      renderToStaticMarkup(
        createElement(ItemPanel, {
          ...{ item: b, bundle: null, images: { kind: "none" }, next: null },
          ...{ base: "https://example.com/", marks: none, shownDigest: null },
          version: { id: "2", isKnown: true },
          drafts: {
            get: () => ({
              ...{ text: "Why?", variation: null },
              element:
                version === undefined
                  ? null
                  : { path: "main > h2", name: "h2", text: "", version },
            }),
            set: () => {},
          },
          onChange: () => {},
          onRendered: () => Promise.resolve(same),
          onApprove: () => Promise.resolve(same),
        }),
      );
    const button = (html: string) =>
      /<button type="submit"[^>]*>Ask for this change/.exec(html)?.[0];
    for (const version of [undefined, "2"])
      expect(button(show(version))).not.toContain("disabled");
    const waiting = show("1");
    expect(button(waiting)).toContain("disabled");
    expect(button(waiting)).toContain('aria-describedby="why-comment-waits"');
    expect(waiting).toContain("You cannot add this comment yet.");
    expect(show()).not.toContain("You cannot add this comment yet.");
  });

  it("take over an older review, and keep the new marks", () => {
    const result = mergeRecord(approve(none, a), items, {
      head: OLD,
      items: [
        { story: "a.tsx", verdict: "changes", comments: [{ text: "Old." }] },
        { story: "b.tsx", verdict: "approved", hash: hash("a") },
        { story: "gone.tsx", verdict: "changes", comments: [{ text: "Hm." }] },
        { story: "same.tsx", verdict: "changes", comments: [] },
      ],
    });
    expect([...result.marks]).toEqual([
      ["a.tsx", { verdict: "approved", hash: hash("a") }],
      ["b.tsx", { verdict: "approved", hash: hash("a") }],
      ["gone.tsx", { verdict: "changes", comments: [{ text: "Hm." }] }],
      // The person asked for a change without a text. It still counts.
      ["same.tsx", { verdict: "changes", comments: [{ text: "No text." }] }],
    ]);
    expect(result).toMatchObject({ added: 3, kept: ["a.tsx"], dropped: [] });
  });

  it("leave out an older approval of another version, and name it", () => {
    const result = mergeRecord(none, items, {
      head: OLD,
      items: [{ story: "b.tsx", verdict: "approved", hash: hash("c") }],
    });
    expect(result.marks.size).toBe(0);
    expect(result.dropped).toEqual(["b.tsx"]);
  });

  it("keep a request for a component that is gone in the record", () => {
    const { marks } = mergeRecord(none, items, {
      head: null,
      items: [
        { story: "gone.tsx", verdict: "changes", comments: [{ text: "Hm." }] },
      ],
    });
    expect(recordOf(file, items, marks).items).toHaveLength(1);
  });
});

describe("describePin", () => {
  it("names the element in words", () => {
    expect(describePin({ name: "h2", text: " Hello\n world " })).toBe(
      'On the element h2 with the text "Hello world"',
    );
    expect(describePin({ name: "img", text: "" })).toBe("On the element img");
  });

  it("takes no long text and no hidden character from a preview", () => {
    const words = describePin({
      name: `b\u202e${"x".repeat(500)}`,
      text: `${"y".repeat(5000)}\u0000`,
    });
    expect(words.length).toBeLessThan(200);
    expect(words).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });
});
