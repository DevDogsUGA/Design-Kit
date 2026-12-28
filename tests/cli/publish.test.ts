import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import { type PublishWork, runPublish } from "../../src/cli/publish";
import type { CommandResult } from "../../src/core/cli-types";
import { HostError } from "../../src/host/types";
import type { PullSource } from "../../src/publish/pulls";
import {
  gateFile,
  HEAD,
  publishedStorybook,
  write,
  writeBundle,
  writeImages,
  writePage,
} from "../unit/publish-samples";
import { zip } from "../unit/publish-zip";

let root: string;
let site: string;
let temporary: string;
let printed: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-publish-cli-")));
  site = join(root, "site");
  temporary = join(root, "temporary");
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
  vi.stubEnv("GITHUB_TOKEN", "");
  printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  writePage(join(root, "page"));
  writeBundle(join(root, "bundle"));
  write(root, "gate.json", JSON.stringify(gateFile(12)));
});
afterEach(() => {
  const left = readdirSync(temporary);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  expect(left).toEqual([]);
});

async function run(...args: string[]): Promise<CommandResult> {
  printed = "";
  const exitCode = await runCli(["publish", "--json", ...args]);
  const result: CommandResult = JSON.parse(printed);
  expect(result.exitCode).toBe(exitCode);
  expect(result.command).toBe("publish");
  return result;
}
const source = () => [
  ...["--gate", join(root, "gate.json"), "--bundle", join(root, "bundle")],
  ...["--page", join(root, "page")],
];
const publish = (pull = "12") =>
  run("--site", site, "--pull", pull, ...source());
const idsOf = ({ diagnostics }: CommandResult) =>
  diagnostics.map(({ id }) => id);

describe("design-kit publish --site", () => {
  it("writes the folder of a pull request, and then replaces it", async () => {
    expect(await publish()).toMatchObject({
      ok: true,
      created: ["pr/12"],
      updated: [],
      skipped: [],
      diagnostics: [],
    });
    expect(await publish()).toMatchObject({ created: [], updated: ["pr/12"] });
    expect(readFileSync(join(site, "pr/12/index.html"), "utf8")).toBe(
      "trusted page",
    );
  });

  it("names what it left out, without a command for the log", async () => {
    write(join(root, "bundle"), "root/storybook/.assetsignore", "x");
    write(join(root, "bundle"), "##[error]x", "x");
    for (let index = 0; index < 25; index++)
      write(join(root, "bundle"), `other-${index}/a.js`, "x");
    const { skipped } = await publish();
    expect(skipped).toHaveLength(21);
    expect(skipped.at(-1)?.path).toBe("7 more");
    printed = "";
    await runCli(["publish", "--site", site, "--pull", "12", ...source()]);
    expect(printed).not.toMatch(/##\[|^\s*::/m);
  });

  it("warns about an app without a bundle", async () => {
    write(root, "gate.json", JSON.stringify(gateFile(12, [".", "apps/web"])));
    const result = await publish();
    expect(result).toMatchObject({ ok: true, created: ["pr/12"] });
    expect(idsOf(result)).toEqual(["publish.no-bundle"]);
  });

  it("refuses a gate.json of another pull request", async () => {
    const result = await publish("13");
    expect(result.exitCode).toBe(1);
    expect(idsOf(result)).toEqual(["publish.wrong-pull"]);
    expect(existsSync(site)).toBe(false);
  });

  it("changes nothing for a bundle that it refuses", async () => {
    await publish();
    write(join(root, "bundle"), "root/storybook/git~1/config", "x");
    const result = await publish();
    expect(result).toMatchObject({ ok: false, exitCode: 1, updated: [] });
    expect(idsOf(result)).toEqual(["publish.bundle-refused"]);
    expect(existsSync(join(site, "pr/12/index.html"))).toBe(true);
  });

  it("takes the zip file of an artifact", async () => {
    writeImages(join(root, "bundle"));
    const parts = [
      ...["root/review.json", "root/storybook/iframe.html"],
      ...["root/images.json", "root/images/1-before.png"],
      "root/images/1-after.png",
    ].map((name) => ({
      name,
      content: readFileSync(join(root, "bundle", name)),
    }));
    const archive = join(root, "bundle.zip");
    const flags = () => [
      ...["--site", site, "--pull", "12", "--gate", join(root, "gate.json")],
      ...["--page", join(root, "page"), "--artifact", archive],
    ];
    writeFileSync(archive, zip(...parts));
    expect(await run(...flags())).toMatchObject({
      ...{ created: ["pr/12"], skipped: [] },
    });
    const app = join(site, "pr/12/bundle/root");
    for (const { name, content } of parts)
      expect(
        readFileSync(
          name.includes("/storybook/")
            ? join(publishedStorybook(app), "iframe.html")
            : join(site, "pr/12/bundle", name),
        ),
      ).toEqual(content);
    writeFileSync(archive, zip(...parts, { name: "/etc/evil", content: "x" }));
    expect(idsOf(await run(...flags()))).toEqual(["publish.bundle-refused"]);
  });

  it("removes the folders of pull requests that are not open", async () => {
    await publish();
    write(site, "pr/7/index.html", "x");
    write(site, "pr/8/index.html", "x");
    expect(
      await run("--site", site, "--sweep", "--open", "12, 8\n"),
    ).toMatchObject({ ok: true, deleted: ["pr/7"] });
    expect(readdirSync(join(site, "pr")).sort()).toEqual(["12", "8"]);
    expect(
      (await run("--site", site, "--sweep", "--open", "none")).deleted,
    ).toEqual(["pr/8", "pr/12"]);
  });

  it.each([
    ["an empty list", ["--open", ""]],
    ["a list of spaces", ["--open", " , \n"]],
    ["the text of an error", ["--open", "Not Found"]],
    ["none and a number", ["--open", "none,12"]],
    ["no list", []],
  ])("removes nothing for %s", async (_, flags) => {
    await publish();
    const result = await run("--site", site, "--sweep", ...flags);
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["cli.invalid-arguments"]);
    expect(existsSync(join(site, "pr/12"))).toBe(true);
  });

  it("refuses flags that do not belong together", async () => {
    const wrong = [
      [],
      ["--site", site],
      ["--site", site, ...source()],
      ["--site", site, "--pull", "0", ...source()],
      ["--site", site, "--pull", "12", "--open", "1", ...source()],
      ["--site", site, "--pull", "12", "--artifact", "a.zip", ...source()],
      ["--site", site, "--sweep", "--open", "1", ...source()],
      ["--site", site, "--sweep", "--open", "1", "--remove", "1"],
      ["--site", site, "--pull", "12", "--run-head", HEAD, ...source()],
      ["--host", "github", "--sweep"],
      ["--host", "github", "--repository", "a/b", ...source()],
      ["--host", "github", "--repository", "a/b/c", "--sweep"],
      ["--host", "github", "--repository", "../b", "--sweep"],
      ["--host", "github", "--repository", "a/b", "--site", site, "--sweep"],
      ["--host", "gitlab", "--repository", "a/b", "--sweep"],
    ];
    for (const flags of wrong)
      expect([flags, idsOf(await run(...flags))]).toEqual([
        flags,
        ["cli.invalid-arguments"],
      ]);
    expect(existsSync(site)).toBe(false);
  });
});

describe("design-kit publish --host github", () => {
  it("needs a token", async () => {
    const flags = ["--host", "github", "--repository", "a/b", "--sweep"];
    const result = await run(...flags);
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["publish.no-token"]);
  });

  const repository = { owner: "DevDogsUGA", repo: "x" };
  const preview = (): PublishWork => ({
    ...{ kind: "github", repository, runHead: HEAD },
    gate: join(root, "gate.json"),
    bundle: { kind: "folder", path: join(root, "bundle") },
    page: join(root, "page"),
  });
  let builds: number;
  const host = (more: Partial<PullSource> = {}): PullSource => ({
    listOpen: async () => [{ number: 12, head: HEAD }],
    readState: async () => "closed",
    requestBuild: async () => {
      builds += 1;
    },
    ...more,
  });
  const runJob = (work: PublishWork, pulls = host()) =>
    runPublish(
      { ...{ cwd: root, yes: false, json: true, dryRun: false }, work },
      {
        ...{ pulls, remote: join(root, "remote.git") },
        env: { GITHUB_TOKEN: "t0ken" },
      },
    );
  beforeEach(() => {
    builds = 0;
    execFileSync("git", ["init", "-q", "--bare", join(root, "remote.git")]);
  });

  it("publishes, asks for a build, and removes by hand", async () => {
    expect(await runJob(preview())).toMatchObject({
      ok: true,
      created: ["pr/12"],
      diagnostics: [],
    });
    expect(builds).toBe(1);
    const sweep: PublishWork = { kind: "sweep-github", repository, remove: 12 };
    expect(await runJob(sweep)).toMatchObject({ deleted: ["pr/12"] });
    expect(builds).toBe(2);
  });

  it("asks for the build again after a failed request, also without a change", async () => {
    const requestBuild = async () => {
      throw new HostError({ kind: "forbidden" }, "GitHub answered 403.");
    };
    expect(await runJob(preview(), host({ requestBuild }))).toMatchObject({
      ...{ ok: false, exitCode: 1, created: ["pr/12"] },
      diagnostics: [{ id: "publish.build-not-requested", severity: "error" }],
    });
    expect(await runJob(preview())).toMatchObject({ ok: true, exitCode: 0 });
    expect(builds).toBe(1);

    const sweep: PublishWork = { kind: "sweep-github", repository, remove: 12 };
    const failed = await runJob(sweep, host({ requestBuild }));
    expect(failed).toMatchObject({ exitCode: 1, deleted: ["pr/12"] });
    // The folder is gone from the branch, but the site still shows it.
    expect(await runJob(sweep)).toMatchObject({ exitCode: 0, deleted: [] });
    expect(builds).toBe(2);
  });

  it("asks for no build without a branch", async () => {
    await runJob({ kind: "sweep-github", repository, remove: null });
    expect(builds).toBe(0);
  });

  it("ends well for an outdated build, and says why", async () => {
    const listOpen = async () => [{ number: 12, head: "c".repeat(40) }];
    expect(await runJob(preview(), host({ listOpen }))).toMatchObject({
      ok: true,
      created: [],
      skipped: [
        { path: "pr/12", reason: "the pull request has a newer commit" },
      ],
    });
    expect(builds).toBe(0);
  });

  it("reports an error of the host", async () => {
    const fail = async () => {
      throw new HostError({ kind: "forbidden" }, "GitHub answered 403.");
    };
    const failed = await runJob(preview(), host({ listOpen: fail }));
    expect(failed.exitCode).toBe(1);
    expect(idsOf(failed)).toEqual(["publish.host-failed"]);
  });
});
