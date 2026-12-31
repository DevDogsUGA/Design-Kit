import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { takeLock } from "../../src/review/lock";
import { sortPageComments, strayComments } from "../../src/review/places";
import { mergeDevices } from "../../src/review/project";
import { EMPTY_REVIEW, type SavedReview } from "../../src/review/rules";
import { createReviewStore } from "../../src/review/store";

let app: string;
const path = (name: string) => join(app, ".design-kit", name);
const put = (name: string, text: string) => {
  mkdirSync(join(app, ".design-kit"), { recursive: true });
  writeFileSync(path(name), text);
};
/** Adds one ended approval, so each change has a trace of its own. */
const add =
  (id: string) =>
  (saved: SavedReview): SavedReview => ({
    ...saved,
    ended: { ...saved.ended, [id]: { approvedAt: "x", reason: id } },
  });

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-store-"));
});
afterEach(() => rmSync(app, { recursive: true, force: true, maxRetries: 5 }));

const full: SavedReview = {
  comments: [
    {
      id: "c1",
      number: 2,
      item: "button",
      place: {
        view: "library",
        item: "card",
        story: "default",
        design: null,
        device: "phone",
        theme: "dark",
        props: { size: "lg", wide: true, count: 2 },
      },
      element: {
        name: "button",
        path: "#root > button",
        text: "Save",
        html: "<button>Save</button>",
        sources: [{ component: "Card", file: "/src/card.tsx", line: 7 }],
      },
      text: "Too small.",
      severity: "blocking",
      by: { role: "human", name: "Ada" },
      at: 5,
      isSent: true,
      replies: [
        { id: "r1", by: { role: "agent", name: "Codex" }, text: "Yes.", at: 6 },
      ],
      addressed: { by: "Codex", text: "Larger.", at: 7 },
      isResolved: false,
      isAboutOldCode: false,
      earlierMoves: [],
    },
    {
      id: "c2",
      number: 3,
      item: null,
      place: {
        view: "site",
        path: "/about",
        device: "desktop",
        theme: "light",
      },
      element: null,
      text: "Nice page.",
      severity: "suggestion",
      by: { role: "human", name: "Ada" },
      at: 8,
      isSent: false,
      replies: [],
      addressed: null,
      isResolved: true,
      isAboutOldCode: true,
      earlierMoves: ["button 2026-01-01"],
    },
  ],
  moves: [
    {
      ...{ item: "ui-chip", movedFrom: "draft-chip" },
      movedAt: "2026-01-01T09:00:00.000Z",
    },
  ],
  // The newest one was deleted.
  lastNumber: 4,
  events: [
    {
      ...{
        id: 6,
        type: "comment.replied",
        at: 6,
        item: "button",
        comment: "c1",
      },
      by: { role: "agent", name: "Codex" },
    },
    {
      ...{ id: 7, type: "change.withdrawn", at: 7, change: "icon" },
      by: { role: "human", name: "Ada" },
    },
  ],
  lastEvent: 7,
  seen: {
    comments: {
      c1: { asked: "h", replies: 1, addressedAt: 7, isResolved: false },
    },
    changes: { banner: { state: "addressed", addressedAt: 4 } },
    items: { button: { approvedAt: "2026-01-10", isOutdated: true } },
  },
  decisions: {
    banner: {
      question: {
        name: "Banner",
        items: ["button"],
        options: { a: "Red", b: "Blue" },
        designs: { a: "Alpha", b: "Beta" },
      },
      choice: { keep: ["a", "b"], as: "test", split: { a: 40, b: 60 } },
      isSent: true,
      addressed: { by: "Codex", text: "Built.", at: 4 },
      isDone: false,
      at: 3,
    },
    icon: {
      question: {
        name: "Icon",
        items: ["button"],
        options: { a: "Star" },
        designs: { a: "Alpha" },
      },
      choice: null,
      isSent: false,
      addressed: null,
      isDone: false,
      at: 1,
    },
  },
  approved: {
    button: {
      source: "s",
      devices: mergeDevices(),
      isThemed: true,
      variations: ["default/phone/dark"],
      at: 2,
    },
  },
  checks: {
    button: {
      source: "s",
      devices: mergeDevices(),
      isThemed: true,
      results: {
        "default/phone/dark": [{ rule: "region", text: "x", target: "h1" }],
      },
    },
  },
  waived: { button: { rules: [{ story: "default", rule: "region" }], at: 1 } },
  ended: { button: { approvedAt: "2026-01-01", reason: "x" } },
  lists: { a1: { "src/app.css": "hash" } },
};

describe("the review store", () => {
  it("writes nothing until something changes", async () => {
    const store = createReviewStore(app);
    expect(await store.read()).toEqual({
      saved: EMPTY_REVIEW,
      problems: [],
      approvingElsewhere: null,
    });
    expect(existsSync(path(""))).toBe(false);
    await store.update((saved) => saved);
    expect(existsSync(path("review.json"))).toBe(false);
  });
  it("gives back every field after a restart", async () => {
    await createReviewStore(app).update(() => full);
    expect((await createReviewStore(app).read()).saved).toEqual(full);
    expect(readFileSync(path(".gitignore"), "utf8")).toBe("*\n");
    // No lock and no temporary file stays.
    expect(readdirSync(path("")).sort()).toEqual([".gitignore", "review.json"]);
  });
  it("shows what the last build saved on a page with that page", async () => {
    await createReviewStore(app).update(() => full);
    const { saved } = await createReviewStore(app).read();
    const comments = saved.comments.map((one) => ({ ...one, version: "1" }));
    const { here } = sortPageComments(comments, {
      ...{ pages: [], shown: ["/about"] },
    });
    expect(here.map(({ number }) => number)).toEqual([3]);
    expect(
      strayComments([], comments).map(({ number }) => number),
    ).not.toContain(3);
  });
  it.skipIf(process.platform === "win32")(
    "keeps the file private",
    async () => {
      await createReviewStore(app).update(() => full);
      expect(statSync(path("review.json")).mode & 0o777).toBe(0o600);
    },
  );
  it("keeps the changes of two studios in one process", async () => {
    const [one, two] = [createReviewStore(app), createReviewStore(app)];
    const ids = Array.from({ length: 20 }, (_, index) => `item-${index}`);
    await Promise.all(
      ids.map((id, index) => (index % 2 ? one : two).update(add(id))),
    );
    expect(Object.keys((await one.read()).saved.ended).sort()).toEqual(
      ids.sort(),
    );
  });
  it("sees what another studio wrote", async () => {
    const [one, two] = [createReviewStore(app), createReviewStore(app)];
    await one.update(add("a"));
    expect((await two.read()).saved.ended).toHaveProperty("a");
    await two.update(add("b"));
    expect(Object.keys((await one.read()).saved.ended)).toEqual(["a", "b"]);
  });

  it("still counts without its moves, or with a wrong one", async () => {
    const { moves: _, ...older } = full;
    const [move] = full.moves;
    for (const saved of [
      older,
      { ...older, moves: [{ ...move, movedAt: "yesterday" }] },
    ]) {
      put("review.json", JSON.stringify({ schemaVersion: 1, ...saved }));
      expect(await createReviewStore(app).read()).toMatchObject({
        saved: { ...full, moves: [] },
        problems: [],
      });
    }
  });

  it.each([
    ["text that is no JSON", '{ "schemaVersion": 1, '],
    ["another shape", '{ "schemaVersion": 1, "decisions": [] }'],
    ["a newer version", JSON.stringify({ ...full, schemaVersion: 2 })],
  ])("keeps a copy of %s, and says so", async (_, text) => {
    put("review.json", text);
    const store = createReviewStore(app);
    const { saved, problems } = await store.read();
    expect(saved).toEqual(EMPTY_REVIEW);
    expect(problems).toEqual([expect.stringContaining("was damaged")]);
    const [copy] = readdirSync(path("")).filter((name) =>
      name.startsWith("review-damaged-"),
    );
    expect(problems[0]).toContain(copy);
    expect(readFileSync(path(copy!), "utf8")).toBe(text);
    // The message stays while the copy exists, also after a restart.
    await store.update(add("a"));
    expect((await createReviewStore(app).read()).problems).toEqual(problems);
    rmSync(path(copy!));
    expect((await store.read()).problems).toEqual([]);
  });
  it("reads an answer without the names of its designs", async () => {
    const text = JSON.stringify({ schemaVersion: 1, ...full });
    put("review.json", text.replaceAll(/,"designs":\{[^}]*\}/g, ""));
    const { saved, problems } = await createReviewStore(app).read();
    expect(problems).toEqual([]);
    expect(saved.checks).toEqual(full.checks);
    expect(saved.decisions.banner!.question.designs).toEqual({});
  });
  it("drops only the checks that do not say whether the app had two themes", async () => {
    const { isThemed, ...old } = full.checks.button!;
    expect(isThemed).toBe(true);
    const checks = { button: old, card: full.checks.button };
    put("review.json", JSON.stringify({ schemaVersion: 1, ...full, checks }));
    const { saved, problems } = await createReviewStore(app).read();
    expect(problems).toEqual([]);
    expect(saved).toEqual({ ...full, checks: { card: full.checks.button } });
  });
  it("keeps the marks that do not say whether the app had two themes", async () => {
    const { isThemed, ...old } = full.approved.button!;
    expect(isThemed).toBe(true);
    const approved = { button: old, card: { ...old, isThemed: false } };
    put("review.json", JSON.stringify({ schemaVersion: 1, ...full, approved }));
    const { saved, problems } = await createReviewStore(app).read();
    expect(problems).toEqual([]);
    expect(saved).toEqual({ ...full, approved });
  });
  it("copies a damaged file before the first change too", async () => {
    put("review.json", "broken");
    const { saved, problems } = await createReviewStore(app).update(add("a"));
    expect(Object.keys(saved.ended)).toEqual(["a"]);
    expect(problems).toHaveLength(1);
  });
});

describe("the locks", () => {
  const lock = (name: string, owner: string, note = "") => {
    mkdirSync(path(name), { recursive: true });
    writeFileSync(path(`${name}/${owner}`), note);
  };
  /** A process that has ended, so no other process has its id. */
  const deadPid = () =>
    new Promise<number>((done, reject) => {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", () => done(child.pid ?? 0));
    });
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const isSettled = async (job: Promise<unknown>) => {
    let done = false;
    void job.then(() => (done = true));
    await pause(150);
    return done;
  };

  it("removes the lock of a studio that crashed", async () => {
    lock("review-lock", `${await deadPid()}-0a`);
    await createReviewStore(app).update(add("a"));
    expect(readdirSync(path("")).sort()).toEqual([".gitignore", "review.json"]);
  });
  it("removes the lock of an earlier process with the id of this one", async () => {
    lock("review-lock", `${process.pid}-0a`);
    await createReviewStore(app).update(add("a"));
  });
  it("waits for a live studio, however old its lock is", async () => {
    lock("review-lock", `${process.ppid}-0a`);
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(path(`review-lock/${process.ppid}-0a`), past, past);
    utimesSync(path("review-lock"), past, past);
    const change = createReviewStore(app).update(add("a"));
    expect(await isSettled(change)).toBe(false);
    rmSync(path("review-lock"), { recursive: true });
    await change;
  });
  it("gives a dead owner's lock to only one of several takers", async () => {
    const dead = await deadPid();
    for (let round = 0; round < 20; round++) {
      lock("x", `${dead}-0a`);
      const taken = await Promise.all(
        Array.from({ length: 6 }, () => takeLock(path("x"))),
      );
      const [winner, ...others] = taken.filter((entry) => entry !== null);
      expect(others).toEqual([]);
      expect(winner?.isHeld()).toBe(true);
      await winner?.release();
    }
    expect(existsSync(path("x"))).toBe(false);
  });
  it("writes nothing after it lost the lock", async () => {
    const store = createReviewStore(app);
    await store.update(add("a"));
    const before = readFileSync(path("review.json"), "utf8");
    await expect(
      store.update((saved) => {
        rmSync(path("review-lock"), { recursive: true });
        return add("b")(saved);
      }),
    ).rejects.toThrow("nothing was saved");
    expect(readFileSync(path("review.json"), "utf8")).toBe(before);
    expect(readdirSync(path("")).sort()).toEqual([".gitignore", "review.json"]);
  });
  it("lets one studio approve at a time, and the others see the item", async () => {
    const [one, two] = [createReviewStore(app), createReviewStore(app)];
    const lock = await one.lockApproval("button");
    expect(lock?.isHeld()).toBe(true);
    expect(await two.lockApproval("card")).toBeNull();
    expect((await one.read()).approvingElsewhere).toBeNull();
    expect((await two.read()).approvingElsewhere).toBe("button");
    // The review itself stays open for changes, and each one knows about it.
    const seen: (string | null)[] = [];
    await two.update((saved, elsewhere) => {
      seen.push(elsewhere);
      return add("a")(saved);
    });
    expect(seen).toEqual(["button"]);
    await lock?.release();
    expect(lock?.isHeld()).toBe(false);
    expect((await two.read()).approvingElsewhere).toBeNull();
    expect(await two.lockApproval(null)).not.toBeNull();
    // A lock without an item is only for a moment.
    expect((await one.read()).approvingElsewhere).toBeNull();
  });

  describe("between processes", () => {
    let folder: string;
    /** Adds one entry for each id. With a gate, it stops inside the change. */
    const source = `
      import { existsSync, writeFileSync } from "node:fs";
      import { createReviewStore } from ${JSON.stringify(resolve("src/review/store.ts"))};
      const [app, gate, ...ids] = process.argv.slice(2);
      const store = createReviewStore(app);
      for (const id of ids)
        await store.update((saved) => {
          if (gate) {
            writeFileSync(gate + ".reached", "");
            const wait = new Int32Array(new SharedArrayBuffer(4));
            while (!existsSync(gate)) Atomics.wait(wait, 0, 0, 10);
          }
          return { ...saved, ended: { ...saved.ended, [id]: { approvedAt: "x", reason: id } } };
        });
    `;
    beforeAll(async () => {
      // Below node_modules, so that the writer finds the packages.
      const cache = resolve("node_modules/.cache");
      mkdirSync(cache, { recursive: true });
      folder = mkdtempSync(join(cache, "design-kit-writer-"));
      writeFileSync(join(folder, "writer.ts"), source);
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          ssr: join(folder, "writer.ts"),
          outDir: folder,
          emptyOutDir: false,
          rolldownOptions: { output: { entryFileNames: "writer.mjs" } },
        },
      });
    });
    const children = new Set<ChildProcess>();
    afterEach(() => {
      for (const child of children) child.kill("SIGKILL");
      children.clear();
    });
    afterAll(() => rmSync(folder, { recursive: true, force: true }));
    const write = (gate: string, ids: string[]) =>
      new Promise<void>((done, reject) => {
        const child = spawn(
          process.execPath,
          [join(folder, "writer.mjs"), app, gate, ...ids],
          { stdio: ["ignore", "ignore", "inherit"] },
        );
        children.add(child);
        child.once("error", reject);
        child.once("exit", (code) =>
          code === 0 ? done() : reject(new Error(`Exit code ${code}`)),
        );
      });

    it("keeps the change of a writer that was paused for a long time", async () => {
      const gate = join(folder, "gate");
      const first = write(gate, ["first"]);
      while (!existsSync(`${gate}.reached`)) await pause(10);
      const past = new Date(Date.now() - 11_000);
      const name = readdirSync(path("")).find((entry) => /lock$/.test(entry));
      utimesSync(path(name ?? ""), past, past);
      const second = createReviewStore(app).update(add("second"));
      const wasEarly = await isSettled(second);
      writeFileSync(gate, "");
      await Promise.all([first, second]);
      const { saved } = await createReviewStore(app).read();
      expect(Object.keys(saved.ended)).toEqual(["first", "second"]);
      expect(wasEarly).toBe(false);
    });
    it("loses no change after a crash", async () => {
      lock("review-lock", `${await deadPid()}-0a`);
      const ids = ["a", "b", "c", "d"].map((name) =>
        Array.from({ length: 15 }, (_, index) => `${name}${index}`),
      );
      await Promise.all(ids.map((list) => write("", list)));
      const { saved } = await createReviewStore(app).read();
      expect(Object.keys(saved.ended).sort()).toEqual(ids.flat().sort());
    });
  });
});
