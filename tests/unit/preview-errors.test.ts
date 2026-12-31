import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const SCRIPT = new URL("../../scripts/preview-errors.mjs", import.meta.url);
const ORIGIN = "http://127.0.0.1:4173";
const LOST = "Failed to fetch dynamically imported module: /src/card.tsx";

type Note = (
  source: { frame: object },
  message: string,
  openedAt: number,
) => void;

/** As the page of Playwright, as far as the browser checks use it. */
class Page extends EventEmitter {
  readonly studio = {};
  note: Note = () => {};
  readonly openedAt = new Map<object, number>();
  mainFrame = () => this.studio;
  exposeBinding(_: string, note: Note) {
    this.note = note;
    return Promise.resolve();
  }
  addInitScript = () => Promise.resolve();
  open(frame: object) {
    this.openedAt.set(frame, Date.now());
    return frame;
  }
  /** Chromium tells both, one after the other. */
  fail(frame: object, message: string) {
    this.note({ frame }, message, this.openedAt.get(frame) ?? 0);
    this.emit("pageerror", new Error(message));
  }
  async restart() {
    this.emit("response", {
      url: () => `${ORIGIN}/_design-kit/storybook`,
      json: () => Promise.resolve({ run: 1, isStarting: true }),
    });
    await vi.advanceTimersByTimeAsync(500);
  }
}

let page: Page;
let errors: () => unknown;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  page = new Page();
  const script: unknown = await import(SCRIPT.href);
  if (
    typeof script !== "object" ||
    script === null ||
    !("watchPreviewErrors" in script) ||
    typeof script.watchPreviewErrors !== "function"
  )
    throw new Error("The script has no watchPreviewErrors.");
  const found: unknown = await script.watchPreviewErrors(page, ORIGIN);
  errors = () => (typeof found === "function" ? found() : null);
  page.open(page.studio);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("forgives the preview that lost its Storybook", async () => {
  const old = page.open({});
  await vi.advanceTimersByTimeAsync(5000);
  page.fail(old, LOST);
  await page.restart();
  expect(errors()).toEqual([]);
});

// Storybook does that, and the browser says that the frame navigated.
it("forgives an old preview that changes its own address late (SF1)", async () => {
  const old = page.open({});
  await vi.advanceTimersByTimeAsync(100);
  await page.restart();
  page.emit("framenavigated", old);
  page.fail(old, LOST);
  expect(errors()).toEqual([]);
});

it.each<[string, () => object]>([
  ["a preview that opened after the restart", () => page.open({})],
  ["the studio itself", () => page.studio],
])("counts the same error of %s (SF1)", async (_, find) => {
  await page.restart();
  page.fail(find(), LOST);
  expect(errors()).toHaveLength(1);
});

it("counts it when the studio was open long before the restart (SF1)", async () => {
  await vi.advanceTimersByTimeAsync(5000);
  await page.restart();
  page.fail(page.studio, LOST);
  expect(errors()).toHaveLength(1);
});

it("counts it when an old and a new preview have it (SF1)", async () => {
  const old = page.open({});
  await page.restart();
  page.fail(old, LOST);
  page.fail(page.open({}), LOST);
  expect(errors()).toHaveLength(2);
});

it("counts every other error, and the same one without a restart", async () => {
  const old = page.open({});
  page.fail(old, LOST);
  await vi.advanceTimersByTimeAsync(5000);
  await page.restart();
  page.fail(old, "The card is broken.");
  expect(errors()).toHaveLength(2);
});
