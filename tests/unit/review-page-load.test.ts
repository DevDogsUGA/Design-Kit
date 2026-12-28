import { describe, expect, it } from "vitest";
import {
  checkVersion,
  loadPage,
  storybookOf,
} from "../../src/review/page/load";
import { formatShown } from "../../src/review/page/shown";

const BASE = "https://example.github.io/web/pr/12/";
const HEAD = "1".repeat(40);
const GATE = {
  ...{ designKitGate: 1, host: "github", repository: "acme/web" },
  change: {
    ...{ id: "12", url: null, head: HEAD, author: null },
    base: { branch: "main", commit: "2".repeat(40) },
  },
  ...{ createdAt: "2026-12-27T10:00:00.000Z", authorCanApprove: false },
  apps: [
    { folder: "apps/web", id: "apps--web" },
    { folder: "apps/docs", id: "apps--docs" },
    { folder: "apps/admin", id: "apps--admin" },
    { folder: "apps/kiosk", id: "apps--kiosk" },
  ],
  ...{ items: [], otherFiles: [], notes: [] },
};
const BUNDLE = {
  ...{ designKitBundle: 1, kitVersion: "0.6.0", head: HEAD, base: null },
  ...{ app: { name: "web", path: "apps/web" }, colorSchemes: ["light"] },
  devices: {
    desktop: { width: 1280, height: 800 },
    tablet: { width: 768, height: 1024 },
    phone: { width: 390, height: 844 },
  },
  ...{ items: [], design: null, storyTests: null, problems: [] },
  storybook: { files: 1, bytes: 1 },
  digests: { file: "d".repeat(64), storybook: "e".repeat(64), images: null },
};

const serve = (files: Record<string, string | number>) => {
  const asked: string[] = [];
  const get = (address: string): Promise<Response> => {
    asked.push(address);
    const file = files[address.replace(BASE, "")] ?? 404;
    if (file === 0) return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(
      typeof file === "number"
        ? new Response("", { status: file })
        : new Response(file),
    );
  };
  return { asked, get };
};

it("opens each version of the previews at an address of its own", () => {
  const app = { folder: ".", id: "root" };
  const at = (digest: string | null) =>
    storybookOf(app, "https://a.b/pr/1/", digest);
  expect(at("1".repeat(64))).toBe(
    `https://a.b/pr/1/bundle/root/storybook-${"1".repeat(16)}/`,
  );
  expect(at("2".repeat(64))).not.toBe(at("1".repeat(64)));
  expect(at(null)).toBe("https://a.b/pr/1/bundle/root/storybook/");
});

describe("the files of the page", () => {
  it("still show the other apps when the bundle of one is missing", async () => {
    const { asked, get } = serve({
      "gate.json": JSON.stringify(GATE),
      "bundle/apps--web/review.json": JSON.stringify(BUNDLE),
      "bundle/apps--admin/review.json": "<html>",
      "bundle/apps--kiosk/review.json": 0,
    });
    const loading = await loadPage(`${BASE}index.html`, get);
    if (loading.kind !== "read") throw new Error(loading.error);
    const { bundles } = loading.data;
    expect([...bundles].map(([id, { kind }]) => [id, kind])).toEqual([
      ["apps--web", "current"],
      ["apps--docs", "none"],
      ["apps--admin", "none"],
      ["apps--kiosk", "none"],
    ]);
    expect(bundles.get("apps--docs")).toMatchObject({
      reason: expect.stringContaining("There are no previews of this app yet."),
    });
    expect(bundles.get("apps--kiosk")).toMatchObject({
      reason: expect.stringContaining("The server did not answer."),
    });
    expect(asked.every((address) => address.startsWith(BASE))).toBe(true);
  });

  it("have the images of an app, or say what is wrong with them", async () => {
    const images = {
      ...{ designKitImages: 1, head: HEAD, base: GATE.change.base.commit },
      ...{ images: [], leftOut: 0, folder: { files: 0, bytes: 0 } },
    };
    const load = async (file: string | number) => {
      const { get } = serve({
        "gate.json": JSON.stringify(GATE),
        "bundle/apps--web/review.json": JSON.stringify(BUNDLE),
        "bundle/apps--web/images.json": file,
        // The app has no bundle, so nobody asks for its images.
        "bundle/apps--docs/images.json": JSON.stringify(images),
      });
      const loading = await loadPage(BASE, get);
      if (loading.kind !== "read") throw new Error(loading.error);
      expect(loading.data.bundles.get("apps--web")?.kind).toBe("current");
      expect(loading.data.images.get("apps--docs")).toEqual({ kind: "none" });
      return loading.data.images.get("apps--web");
    };
    expect(await load(JSON.stringify(images))).toEqual({
      kind: "read",
      images,
    });
    expect(await load(404)).toEqual({ kind: "none" });
    const other = JSON.stringify({ ...images, head: "9".repeat(40) });
    const otherBase = JSON.stringify({ ...images, base: "9".repeat(40) });
    for (const [file, reason] of [
      [otherBase, "commit 99999999 as Before, and the check compared with 222"],
      [JSON.stringify({ ...images, base: null }), "do not name the commit"],
      ["{}", "Design-Kit did not write it."],
      [500, "The server answered with the status 500."],
      [other, "another commit"],
    ] as const)
      expect(await load(file)).toEqual({
        kind: "failed",
        reason: expect.stringContaining(reason),
      });
  });

  it("are read only up to the limit of their parser", async () => {
    const { get } = serve({
      "gate.json": JSON.stringify(GATE),
      "bundle/apps--web/review.json": JSON.stringify(BUNDLE),
    });
    let chunks = 0;
    let isCancelled = false;
    const chunk = new TextEncoder().encode("ü".repeat(10_000));
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        isCancelled = true;
      },
    });
    const loading = await loadPage(BASE, (address) =>
      address.endsWith("apps--web/images.json")
        ? Promise.resolve(new Response(endless))
        : get(address),
    );
    if (loading.kind !== "read") throw new Error(loading.error);
    expect(loading.data.images.get("apps--web")).toEqual({
      kind: "failed",
      reason: expect.stringContaining("more than 200,000 characters"),
    });
    expect(isCancelled).toBe(true);
    expect(chunks).toBeLessThan(25);
  });

  describe("read again", () => {
    const STORY = "apps/web/a.tsx";
    const OTHER = "9".repeat(40);
    const gateWith = (hash: string, head = HEAD) => ({
      ...GATE,
      change: { ...GATE.change, head },
      items: [
        ...[{ story: STORY, app: "apps--web", state: "changed", files: [] }],
      ].map((item) => ({ ...item, hash: hash.repeat(64) })),
    });
    const shownWith = (digit: string, id = "apps--web") =>
      formatShown(new Map([[id, digit.repeat(64)]]));
    const check = async (
      gate: object | number,
      bundle: object | number,
      shown: { before?: string | number; now?: string | number } = {},
    ): Promise<unknown> => {
      const filesOf = (
        one: object | number,
        two: object | number,
        three: string | number = shownWith("f"),
      ) => ({
        "gate.json": typeof one === "number" ? one : JSON.stringify(one),
        "bundle/apps--web/review.json":
          typeof two === "number" ? two : JSON.stringify(two),
        "shown.json": three,
      });
      const loading = await loadPage(
        BASE,
        serve(filesOf(gateWith("a"), BUNDLE, shown.before)).get,
      );
      if (loading.kind !== "read") throw new Error(loading.error);
      const { data } = loading;
      const [app] = data.gate.apps;
      if (!app) throw new Error("There is no app.");
      const { get, asked } = serve(filesOf(gate, bundle, shown.now));
      const found = await checkVersion(data, { story: STORY, app }, BASE, get);
      expect(asked).toHaveLength(3);
      return found;
    };

    it("are the same", async () => {
      expect(await check(gateWith("a"), BUNDLE)).toEqual({ kind: "same" });
      // Without the file nobody can draw a pin, and everybody can approve.
      for (const text of [404, "<html>", shownWith("f", "root")])
        expect(
          await check(gateWith("a"), BUNDLE, { before: text, now: text }),
        ).toEqual({ kind: "same" });
    });

    it.each<[string, { before?: string | number; now?: string | number }]>([
      ["edited files", { now: shownWith("7") }],
      ["files that nobody can tell any more", { now: 404 }],
      ["files that nobody could tell before", { before: 500 }],
    ])(
      "say that there is a newer version when review.json is the same: %s",
      async (_, shown) => {
        expect(await check(gateWith("a"), BUNDLE, shown)).toEqual({
          kind: "newer",
        });
      },
    );

    it.each<[string, object | number, object | number]>([
      ["a new commit in gate.json", gateWith("a", OTHER), BUNDLE],
      ["a new hash of the item", gateWith("b"), BUNDLE],
      ["no such item", { ...gateWith("a"), items: [] }, BUNDLE],
      [
        "a new commit in review.json",
        gateWith("a"),
        { ...BUNDLE, head: OTHER },
      ],
      ...(["file", "storybook", "images"] as const).map(
        (part): [string, object, object] => [
          `another build of the same commit, by its digest "${part}"`,
          gateWith("a"),
          {
            ...BUNDLE,
            digests: { ...BUNDLE.digests, [part]: "7".repeat(64) },
          },
        ],
      ),
      ["a new commit next to a damaged file", gateWith("a", OTHER), 500],
      ["a later version of the file", { designKitGate: 2 }, BUNDLE],
    ])("say that there is a newer version: %s", async (_, gate, bundle) => {
      expect(await check(gate, bundle)).toEqual({ kind: "newer" });
    });

    describe("while one of them has no end", () => {
      /** The server starts to answer, and then sends nothing more. */
      const checkStalled = async (stalled: string, gate: object) => {
        const files = {
          "gate.json": JSON.stringify(gateWith("a")),
          "bundle/apps--web/review.json": JSON.stringify(BUNDLE),
        };
        const loading = await loadPage(BASE, serve(files).get);
        if (loading.kind !== "read") throw new Error(loading.error);
        const { data } = loading;
        const [app] = data.gate.apps;
        if (!app) throw new Error("There is no app.");
        const later = serve({ ...files, "gate.json": JSON.stringify(gate) });
        const signals: (AbortSignal | undefined)[] = [];
        const found = await checkVersion(
          data,
          { story: STORY, app },
          BASE,
          (address, signal) => {
            signals.push(signal);
            return address.endsWith(stalled)
              ? Promise.resolve(new Response(new ReadableStream()))
              : later.get(address);
          },
          50,
        );
        // Without this the browser keeps the connection open.
        expect(signals.map((signal) => signal?.aborted)).toEqual([
          ...[true, true, true],
        ]);
        return found;
      };

      it.each(["gate.json", "review.json", "shown.json"])(
        "stop after a time, and say so: %s",
        async (stalled) => {
          expect(await checkStalled(stalled, gateWith("a"))).toEqual({
            kind: "failed",
            error: expect.stringContaining("did not send everything within"),
          });
        },
      );

      it("say that there is a newer version when the other one does", async () => {
        expect(await checkStalled("review.json", gateWith("b"))).toEqual({
          kind: "newer",
        });
      });
    });

    it.each<[string, object | number, object | number]>([
      ["did not answer", 0, BUNDLE],
      ["status 500", gateWith("a"), 500],
      ["gate.json is gone", 404, BUNDLE],
      ["previews are gone", gateWith("a"), 404],
      [
        "another app",
        gateWith("a"),
        { ...BUNDLE, app: { name: "x", path: "" } },
      ],
    ])("say what is wrong: %s", async (error, gate, bundle) => {
      expect(await check(gate, bundle)).toEqual({
        kind: "failed",
        error: expect.stringContaining(error),
      });
    });

    it("say what is wrong with shown.json", async () => {
      expect(await check(gateWith("a"), BUNDLE, { now: 500 })).toEqual({
        kind: "failed",
        error: expect.stringContaining("status 500"),
      });
    });
  });

  it.each([
    [404, "There is no gate.json next to this page."],
    [500, "The server answered with the status 500."],
    [0, "The server did not answer."],
    ["{}", "This gate.json cannot be used."],
  ])("say what is wrong with gate.json: %s", async (file, error) => {
    const { asked, get } = serve({ "gate.json": file });
    expect(await loadPage(BASE, get)).toEqual({
      kind: "failed",
      error: expect.stringContaining(error),
    });
    expect(asked).toHaveLength(1);
  });
});
