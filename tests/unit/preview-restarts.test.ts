import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { createPreviewRestarts } from "../../src/review/preview-restarts";
import type { ChangedFile } from "../../src/review/item-files";

function review() {
  const changes = new Map<string, ChangedFile>();
  const reported = new Set<string>();
  let isApproving = false;
  const restart = vi.fn<(change: ChangedFile) => void>();
  const previews = createPreviewRestarts({
    inspect: async (items, consider) => {
      if (!isApproving)
        consider(
          items.map(({ item }) => ({
            item,
            change: changes.get(item) ?? null,
            hasReport: reported.has(item),
          })),
        );
    },
    restart,
  });
  previews.started();
  return {
    ...previews,
    change(item: string, file = `${item}.tsx`) {
      changes.set(item, { file, at: Date.now() });
    },
    report: (item: string) => reported.add(item),
    approve: (value: boolean) => (isApproving = value),
    restart,
    next() {
      changes.clear();
      reported.clear();
      previews.started();
    },
  };
}

describe("restarting Storybook for a result", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for the visible item while another item changes every second", async () => {
    const app = review();
    for (let second = 0; second < 4; second += 1) {
      app.watch("studio", "button");
      app.change("badge");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(app.restart).not.toHaveBeenCalled();
    app.watch("studio", "badge");
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.restart).toHaveBeenCalledOnce();
  });

  it("names the latest file and waits while the visible item is edited", async () => {
    const app = review();
    for (let halfSecond = 0; halfSecond < 8; halfSecond += 1) {
      app.watch("studio", "button");
      app.change("button", `edit-${halfSecond}.tsx`);
      await vi.advanceTimersByTimeAsync(500);
      expect(app.restart).not.toHaveBeenCalled();
    }
    expect(app.waitingFor("button")).toBe("edit-7.tsx");
    await vi.advanceTimersByTimeAsync(500);
    expect(app.restart).toHaveBeenCalledWith(
      expect.objectContaining({ file: "edit-7.tsx" }),
    );
  });

  it("serves two studios in one restart, after an approval finishes", async () => {
    const app = review();
    app.approve(true);
    app.watch("one", "button");
    app.watch("two", "badge");
    app.change("button");
    app.change("badge");
    await vi.advanceTimersByTimeAsync(1500);
    expect(app.restart).not.toHaveBeenCalled();
    app.approve(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(app.restart).toHaveBeenCalledOnce();
    app.next();
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.restart).toHaveBeenCalledOnce();
  });

  it("restarts for an explicit request even if the item is off screen", async () => {
    const app = review();
    app.change("button");
    app.request("button");
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.restart).toHaveBeenCalledOnce();
  });

  it("gives a file generated during startup a second start", async () => {
    const app = review();
    app.change("button", "src/lib/cn-tables.ts");
    app.report("button");
    app.watch("studio", "button");
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.restart).toHaveBeenCalledOnce();
    app.next();
    app.report("button");
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.restart).toHaveBeenCalledOnce();
  });

  it("waits up to 30 seconds when a plugin writes the same file at every start", async () => {
    const app = review();
    for (const quiet of [1, 2, 4, 8, 16, 30, 30]) {
      app.restart.mockClear();
      app.change("button", "src/lib/cn-tables.ts");
      app.report("button");
      for (let second = 1; second < quiet; second += 1) {
        app.watch("studio", "button");
        await vi.advanceTimersByTimeAsync(1000);
        expect(app.restart).not.toHaveBeenCalled();
        expect(app.waitingFor("button")).toBe("src/lib/cn-tables.ts");
      }
      app.watch("studio", "button");
      await vi.advanceTimersByTimeAsync(1000);
      expect(app.restart).toHaveBeenCalledOnce();
      app.next();
    }
  });
});
