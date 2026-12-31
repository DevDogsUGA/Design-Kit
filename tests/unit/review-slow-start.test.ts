import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sayWhenSlow } from "../../src/cli/review";

describe("the first walk of the installed packages (M1)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const walk = (ms: number) =>
    new Promise<string>((resolve) => setTimeout(() => resolve("done"), ms));

  it("says one line when it takes more than two seconds", async () => {
    const say = vi.fn<(line: string) => void>();
    const walked = sayWhenSlow(walk(60_000), say);
    await vi.advanceTimersByTimeAsync(1999);
    expect(say).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(58_001);
    expect(await walked).toBe("done");
    expect(say.mock.calls).toEqual([
      [
        "Reading the names and times of all files in node_modules, to notice a change later. The next start is faster.",
      ],
    ]);
  });

  it("says nothing when it is fast or fails", async () => {
    const say = vi.fn<(line: string) => void>();
    const walked = sayWhenSlow(walk(1500), say);
    const failed = sayWhenSlow(Promise.reject(new Error("no Git")), say);
    await expect(failed).rejects.toThrow("no Git");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await walked).toBe("done");
    expect(say).not.toHaveBeenCalled();
  });
});
