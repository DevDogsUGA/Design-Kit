import { spawn } from "node:child_process";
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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  decisions: {
    banner: {
      choice: { keep: ["a", "b"], as: "test", split: { a: 40, b: 60 } },
      isSent: true,
      addressed: { by: "Codex", text: "Built.", at: 4 },
      isDone: false,
      at: 3,
    },
    icon: {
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
      widths: { desktop: 1280, tablet: 768, phone: 375 },
      variations: ["default/phone/dark"],
      at: 2,
    },
  },
  checks: {
    button: {
      source: "s",
      widths: { desktop: 1280, tablet: 768, phone: 375 },
      results: {
        "default/phone/dark": [{ rule: "region", text: "x", target: "h1" }],
      },
    },
  },
  waived: { button: { rules: [{ story: "default", rule: "region" }], at: 1 } },
  ended: { button: { approvedAt: "2026-01-01", reason: "x" } },
};

describe("the review store", () => {
  it("writes nothing until something changes", async () => {
    const store = createReviewStore(app);
    expect(await store.read()).toEqual({ saved: EMPTY_REVIEW, problems: [] });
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
  it("copies a damaged file before the first change too", async () => {
    put("review.json", "broken");
    const { saved, problems } = await createReviewStore(app).update(add("a"));
    expect(Object.keys(saved.ended)).toEqual(["a"]);
    expect(problems).toHaveLength(1);
  });
});

describe("the locks", () => {
  /** A process that has ended, so no other process has its id. */
  const deadPid = () =>
    new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", () => resolve(child.pid ?? 0));
    });
  it("removes the lock of a studio that crashed", async () => {
    put("review.lock", `${await deadPid()} x`);
    await createReviewStore(app).update(add("a"));
    expect(existsSync(path("review.lock"))).toBe(false);
  });
  it("removes a lock that is too old for a change", async () => {
    put("review.lock", `${process.pid} x`);
    const past = new Date(Date.now() - 60_000);
    utimesSync(path("review.lock"), past, past);
    await createReviewStore(app).update(add("a"));
  });
  it("waits for a studio that is writing", async () => {
    put("review.lock", `${process.pid} x`);
    let isDone = false;
    const change = createReviewStore(app)
      .update(add("a"))
      .then(() => {
        isDone = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isDone).toBe(false);
    rmSync(path("review.lock"));
    await change;
  });
  it("lets one studio approve at a time, for as long as it takes", async () => {
    const [one, two] = [createReviewStore(app), createReviewStore(app)];
    const release = await one.lockApproval();
    expect(release).not.toBeNull();
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(path("approval.lock"), past, past);
    expect(await two.lockApproval()).toBeNull();
    // The review itself stays open for changes.
    await two.update(add("a"));
    await release?.();
    expect(await two.lockApproval()).not.toBeNull();
  });
});
