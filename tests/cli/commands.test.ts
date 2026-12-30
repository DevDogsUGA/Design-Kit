import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";

async function run(...args: string[]) {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const exitCode = await runCli(args);
  return {
    exitCode,
    stdout: stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
    stderr: stderr.mock.calls.map(([chunk]) => String(chunk)).join(""),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("the command list", () => {
  it("shows help when called without arguments", async () => {
    const { exitCode, stdout } = await run();
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^Usage: design-kit/);
  });

  it("shows public commands and hides gate and bundle", async () => {
    const { exitCode, stdout } = await run("--help");
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^\s+review\s/m);
    expect(stdout).not.toMatch(/\b(gate|bundle)\b/i);
  });

  it("shows the same help for the command help", async () => {
    const { stdout: list } = await run("--help");
    vi.restoreAllMocks();
    expect(await run("help")).toMatchObject({ exitCode: 0, stdout: list });
    vi.restoreAllMocks();
    const { exitCode, stdout } = await run("help", "review");
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^Usage: design-kit review/);
  });

  it.each(["gate", "bundle"])("still handles %s when named", async (name) => {
    const { exitCode, stdout } = await run(name, "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`Usage: design-kit ${name}`);
  });

  it.each(["review-page", "publish"])("rejects %s", async (name) => {
    const { exitCode, stderr } = await run(name);
    expect(exitCode).toBe(2);
    expect(stderr).toContain(`unknown command '${name}'`);
  });

  it.each(["--github-workflows", "--no-github-workflows"])(
    "rejects init %s",
    async (flag) => {
      const { exitCode, stderr } = await run("init", flag);
      expect(exitCode).toBe(2);
      expect(stderr).toContain(`unknown option '${flag}'`);
    },
  );

  it("rejects the flag for a pull request review page URL", async () => {
    const { exitCode, stderr } = await run(
      "gate",
      "--host",
      "github",
      "--page-url",
      "https://example.com/pr/7/",
    );
    expect(exitCode).toBe(2);
    expect(stderr).toContain("unknown option '--page-url'");
  });
});
