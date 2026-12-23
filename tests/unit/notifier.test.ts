import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkLocalDrift,
  checkNpmLatest,
  isInteractive,
  maybePromptUpgrade,
  type NpmLatestOptions,
  upgradeCommand,
} from "../../src/core/notifier";
import { KIT_VERSION } from "../../src/core/version";

let dir: string;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-notifier-"));
  stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
});

afterEach(() => {
  expect(stdout.mock.calls).toEqual([]);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const terminal = { env: {}, stdinIsTTY: true, stdoutIsTTY: true };

describe("checkLocalDrift", () => {
  const record = (kitVersion: string) =>
    writeFileSync(
      join(dir, "design-kit.json"),
      `{\n  // A comment.\n  "kitVersion": "${kitVersion}",\n}\n`,
    );

  it("reports a version that is behind", () => {
    record("0.0.9");
    expect(
      checkLocalDrift(dir, { env: {}, installedVersion: "0.0.10" }),
    ).toEqual({
      drifted: true,
      recordedVersion: "0.0.9",
      installedVersion: "0.0.10",
      notice:
        'design-kit.json was written by Design-Kit 0.0.9, but 0.0.10 is installed. Run "npx --no -- design-kit update".',
    });
  });

  it("compares with the installed package by default", () => {
    record("0.0.1");
    expect(checkLocalDrift(dir, { env: {} })).toMatchObject({
      drifted: true,
      installedVersion: KIT_VERSION,
    });
    record(KIT_VERSION);
    expect(checkLocalDrift(dir, { env: {} })).toMatchObject({
      drifted: false,
      notice: null,
    });
  });

  it("ignores a newer version", () => {
    record("99.0.0");
    expect(checkLocalDrift(dir, { env: {} }).drifted).toBe(false);
  });

  it("reports nothing for a missing or unreadable file", () => {
    expect(checkLocalDrift(dir, { env: {} })).toMatchObject({
      drifted: false,
      recordedVersion: null,
    });
    for (const text of ["{", "null", "[]", '{"kitVersion": 1}']) {
      writeFileSync(join(dir, "design-kit.json"), text);
      expect(checkLocalDrift(dir, { env: {} }).drifted, text).toBe(false);
    }
  });

  it("reports nothing with DESIGN_KIT_NO_UPDATE_CHECK=1", () => {
    record("0.0.1");
    const env = { DESIGN_KIT_NO_UPDATE_CHECK: "1" };
    expect(checkLocalDrift(dir, { env }).notice).toBeNull();
  });
});

describe("checkNpmLatest", () => {
  const start = Date.parse("2026-12-19T12:00:00Z");
  const hour = 60 * 60 * 1000;
  const respond = (version: unknown, status = 200) =>
    vi.fn<typeof fetch>(async () => Response.json({ version }, { status }));
  const check = (fetchImpl: typeof fetch, options: NpmLatestOptions = {}) =>
    checkNpmLatest({
      appDir: dir,
      cacheDir: join(dir, "cache"),
      installedVersion: "0.1.0",
      packageManager: "pnpm",
      env: {},
      stdinIsTTY: true,
      now: () => start,
      fetchImpl,
      ...options,
    });
  const cacheFile = () => join(dir, "cache", "update-check.json");

  it("names the new version and the upgrade command", async () => {
    const fetchImpl = respond("0.2.0");
    expect(await check(fetchImpl)).toBe(
      'Design-Kit 0.2.0 is available, and 0.1.0 is installed. Run "pnpm add -D @devdogsuga/design-kit@latest".',
    );
    expect(fetchImpl.mock.calls[0]![0]).toBe(
      "https://registry.npmjs.org/@devdogsuga/design-kit/latest",
    );
    expect(fetchImpl.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(readFileSync(cacheFile(), "utf8"))).toEqual({
      checkedAt: start,
      latest: "0.2.0",
    });
  });

  it("detects the package manager of the app", async () => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ packageManager: "yarn@4.18.0" }),
    );
    expect(
      await check(respond("0.2.0"), { packageManager: undefined }),
    ).toContain('"yarn add -D @devdogsuga/design-kit@latest"');
  });

  it("returns null when the installed version is current or newer", async () => {
    expect(await check(respond("0.1.0"))).toBeNull();
    expect(
      await check(respond("0.1.0"), {
        installedVersion: "0.2.0",
        cacheDir: join(dir, "other"),
      }),
    ).toBeNull();
  });

  it("asks the registry once in 24 hours", async () => {
    const fetchImpl = respond("0.2.0");
    await check(fetchImpl);
    expect(
      await check(fetchImpl, { now: () => start + 24 * hour - 1 }),
    ).toContain("0.2.0");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await check(fetchImpl, { now: () => start + 24 * hour });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("ignores a broken cache and one from the future", async () => {
    await check(respond("0.2.0"));
    for (const text of [
      "{",
      "{}",
      JSON.stringify({ checkedAt: start + hour, latest: "0.2.0" }),
      JSON.stringify({ checkedAt: start, latest: "latest" }),
    ]) {
      writeFileSync(cacheFile(), text);
      const fetchImpl = respond("0.3.0");
      expect(await check(fetchImpl), text).toContain("0.3.0");
    }
  });

  it("caches a package that npm does not have", async () => {
    const fetchImpl = respond(undefined, 404);
    expect(await check(fetchImpl)).toBeNull();
    expect(await check(fetchImpl)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses XDG_CACHE_HOME", async () => {
    await check(respond("0.2.0"), {
      cacheDir: undefined,
      env: { XDG_CACHE_HOME: dir },
    });
    expect(existsSync(join(dir, "design-kit", "update-check.json"))).toBe(true);
  });

  it("skips the request in CI, without a terminal, and when turned off", async () => {
    const fetchImpl = respond("0.2.0");
    expect(await check(fetchImpl, { env: { CI: "true" } })).toBeNull();
    expect(await check(fetchImpl, { stdinIsTTY: false })).toBeNull();
    expect(
      await check(fetchImpl, { env: { DESIGN_KIT_NO_UPDATE_CHECK: "1" } }),
    ).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(cacheFile())).toBe(false);
  });

  it("returns null on a network, server, or disk error", async () => {
    const offline = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await check(offline)).toBeNull();
    expect(await check(respond("0.2.0", 500))).toBeNull();
    expect(await check(respond("not a version"))).toBeNull();
    expect(existsSync(cacheFile())).toBe(false);

    // A file where the cache folder belongs makes every write fail.
    writeFileSync(join(dir, "cache"), "");
    expect(await check(respond("0.2.0"))).toContain("0.2.0");
  });

  it("gives up after the timeout", async () => {
    const hang = vi.fn<typeof fetch>(
      (_, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason),
          );
        }),
    );
    expect(await check(hang, { timeoutMs: 5 })).toBeNull();
  });
});

it("has an upgrade command for each package manager", () => {
  expect(
    (["npm", "pnpm", "yarn", "bun"] as const).map((manager) =>
      upgradeCommand(manager),
    ),
  ).toEqual([
    "npm install -D @devdogsuga/design-kit@latest",
    "pnpm add -D @devdogsuga/design-kit@latest",
    "yarn add -D @devdogsuga/design-kit@latest",
    "bun add -d @devdogsuga/design-kit@latest",
  ]);
});

describe("maybePromptUpgrade", () => {
  const prompt = async (
    answer: boolean | symbol,
    options: Partial<Parameters<typeof maybePromptUpgrade>[0]> = {},
  ) => {
    const confirm = vi.fn(async () => answer);
    const printed: string[] = [];
    const accepted = await maybePromptUpgrade({
      ...terminal,
      notice: "A notice.",
      yes: false,
      json: false,
      confirm,
      stderr: (text) => printed.push(text),
      ...options,
    });
    expect(printed).toEqual(["A notice.\n"]);
    return { accepted, confirm };
  };

  it("asks once, with No as the default", async () => {
    const { accepted, confirm } = await prompt(true);
    expect(accepted).toBe(true);
    expect(confirm.mock.calls).toEqual([
      [{ message: 'Run "design-kit update" now?', initialValue: false }],
    ]);
  });

  it("treats No and a cancelled prompt the same", async () => {
    expect((await prompt(false)).accepted).toBe(false);
    expect((await prompt(Symbol("cancel"))).accepted).toBe(false);
  });

  it.each([
    ["stdin is not a terminal", { stdinIsTTY: false }],
    ["stdout is not a terminal", { stdoutIsTTY: false }],
    ["CI is set", { env: { CI: "1" } }],
    ["--json is set", { json: true }],
    ["--yes is set", { yes: true }],
  ])("only prints the notice when %s", async (_, options) => {
    const { accepted, confirm } = await prompt(true, options);
    expect(accepted).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(
      isInteractive(
        { yes: false, json: false, ...options },
        { ...terminal, ...options },
      ),
    ).toBe(false);
  });
});
