import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestOfPart, hashFiles } from "../../src/bundle/output-folder";
import { toPosixPath } from "../../src/core/stories";
import { checkBundle } from "../../src/publish/bundle-check";
import { PUBLISH_LIMITS } from "../../src/publish/files";
import {
  readGate,
  readPage,
  sweepSite,
  writePull,
} from "../../src/publish/site";
import { readShown } from "../../src/review/page/shown";
import {
  gateFile,
  HEAD,
  publishedStorybook,
  write,
  writeBundle,
  writePage,
} from "./publish-samples";

let root: string;
let site: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-publish-")));
  site = join(root, "site");
  mkdirSync(site);
  writePage(join(root, "page"));
  writeBundle(join(root, "bundle"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function publish(pull = 12, limits = {}) {
  write(root, "gate.json", JSON.stringify(gateFile(pull)));
  const { gate, text } = readGate(join(root, "gate.json"));
  const all = { ...PUBLISH_LIMITS, ...limits };
  const { apps, change } = gate;
  const bundle = checkBundle(
    join(root, "bundle"),
    { apps, head: change.head, base: change.base.commit },
    all,
  );
  const page = readPage(join(root, "page"));
  return writePull(site, { gate, gateText: text, page, bundle }, all);
}
const read = (path: string) => readFileSync(join(site, path), "utf8");
const filesOf = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .map(toPosixPath)
    .sort();

describe("writePull", () => {
  it("writes the page, gate.json and the bundle of one pull request", () => {
    expect(publish()).toEqual({ pull: 12, isNew: true });
    expect(
      filesOf(site).map((file) =>
        file.replace(/storybook-[0-9a-f]{16}/, "storybook-*"),
      ),
    ).toEqual([
      ".nojekyll",
      "pr/12/assets/page.js",
      "pr/12/bundle/root/review.json",
      "pr/12/bundle/root/storybook-*/iframe.html",
      "pr/12/gate.json",
      "pr/12/index.html",
      "pr/12/shown.json",
    ]);
    expect(JSON.parse(read("pr/12/gate.json"))).toEqual(gateFile());
  });

  it("names the Storybook files that it copied, for the pins of the page", () => {
    const shown = () => {
      publish();
      return readShown(read("pr/12/shown.json")).get("root");
    };
    const first = shown();
    expect(first).toBe(
      digestOfPart(hashFiles(join(root, "bundle/root")), "storybook"),
    );
    const folder = () =>
      basename(publishedStorybook(join(site, "pr/12/bundle/root")));
    expect(folder()).toBe(`storybook-${first?.slice(0, 16)}`);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    // Nothing copies this one, so the page shows the same.
    write(join(root, "bundle/root"), "storybook/.assetsignore", "x");
    write(join(root, "bundle/root"), "shown.json", "evil");
    expect(shown()).toBe(first);
    write(join(root, "bundle/root"), "storybook/iframe.html", "new");
    // A browser that kept a file of the first build cannot use it for this one.
    expect(shown()).not.toBe(first);
    expect(folder()).not.toBe(`storybook-${first?.slice(0, 16)}`);
  });

  it("replaces the whole folder, and touches nothing else", () => {
    write(site, "CNAME", "review.example.com");
    write(site, "pr/13/index.html", "other");
    write(site, "pr/12/bundle/root/storybook/old.js", "old");
    write(site, ".design-kit-publish/new/index.html", "from a killed run");
    expect(publish()).toEqual({ pull: 12, isNew: false });
    expect(filesOf(join(site, "pr/12"))).toHaveLength(6);
    expect(read("pr/13/index.html")).toBe("other");
    expect(read("CNAME")).toBe("review.example.com");
    expect(readdirSync(site).sort()).toEqual([".nojekyll", "CNAME", "pr"]);
  });

  it("keeps the trusted files when the bundle has the same names", () => {
    for (const name of ["index.html", "gate.json", "13/index.html"])
      write(join(root, "bundle"), name, "evil");
    write(join(root, "bundle/root"), "index.html", "evil");
    write(join(root, "bundle/root"), "gate.json", "evil");
    publish();
    expect(read("pr/12/index.html")).toBe("trusted page");
    expect(read("pr/12/gate.json")).toContain(HEAD);
    for (const file of filesOf(site)) expect(read(file)).not.toBe("evil");
    expect(readdirSync(join(site, "pr"))).toEqual(["12"]);
  });

  it.skipIf(process.platform === "win32")(
    "does not write through a link in the site",
    () => {
      mkdirSync(join(root, "outside/12"), { recursive: true });
      symlinkSync(join(root, "outside"), join(site, "pr"));
      expect(() => publish()).toThrow("no folder");
      rmSync(join(site, "pr"));
      mkdirSync(join(site, "pr"));
      symlinkSync(join(root, "outside/12"), join(site, "pr/12"));
      publish();
      expect(readdirSync(join(root, "outside/12"))).toEqual([]);
      expect(read("pr/12/index.html")).toBe("trusted page");
    },
  );

  it("stops when the site is full, and names the largest pull requests", () => {
    write(site, "pr/7/bundle/a.js", "x".repeat(3_000_000));
    write(site, "pr/8/bundle/a.js", "x".repeat(5_000_000));
    write(site, "pr/12/bundle/a.js", "x".repeat(9_000_000));
    write(site, ".git/objects/pack", "x".repeat(9_000_000));
    const run = () => publish(12, { siteBytes: 8_000_000 });
    expect(run).toThrow(
      "The largest pull requests are 8 (5.0 MB), 7 (3.0 MB), 12 (0.0 MB).",
    );
    expect(filesOf(join(site, "pr/12"))).toEqual(["bundle/a.js"]);
    // The old folder of the same pull request does not count.
    expect(publish(12, { siteBytes: 8_100_000 }).isNew).toBe(false);
  });
});

describe("readGate and readPage", () => {
  it.each([
    ["{", "not valid JSON"],
    [JSON.stringify(gateFile(12, ["."], null)), "names no commit"],
  ])("refuses the gate.json %j", (text, message) => {
    write(root, "gate.json", text);
    expect(() => readGate(join(root, "gate.json"))).toThrow(message);
  });

  it("refuses a gate.json that is not there, or is for a branch", () => {
    expect(() => readGate(join(root, "none.json"))).toThrow("ENOENT");
    const local = gateFile();
    local.change.id = "../13";
    write(root, "gate.json", JSON.stringify(local));
    const { gate, text } = readGate(join(root, "gate.json"));
    const page = readPage(join(root, "page"));
    const bundle = checkBundle(
      join(root, "bundle"),
      { apps: gate.apps, head: HEAD, base: gate.change.base.commit },
      PUBLISH_LIMITS,
    );
    expect(() =>
      writePull(site, { gate, gateText: text, page, bundle }, PUBLISH_LIMITS),
    ).toThrow("no pull request");
    expect(readdirSync(site)).toEqual([]);
  });

  it("refuses a page without index.html, or with a gate.json or bundle", () => {
    const page = join(root, "page");
    expect(() => readPage(join(root, "none"))).toThrow("no review page");
    write(page, "bundle/a.js", "x");
    expect(() => readPage(page)).toThrow("has a bundle of its own");
    rmSync(join(page, "bundle"), { recursive: true });
    write(page, "gate.json", "{}");
    expect(() => readPage(page)).toThrow("has a gate.json of its own");
    rmSync(join(page, "gate.json"));
    write(page, "shown.json", "{}");
    expect(() => readPage(page)).toThrow("has a shown.json of its own");
    rmSync(join(page, "shown.json"));
    rmSync(join(page, "index.html"));
    expect(() => readPage(page)).toThrow("no index.html");
  });
});

describe("sweepSite", () => {
  it("removes the folder of each pull request that is not open", () => {
    for (const name of ["7", "8", "12", "007", "notes", "-1"])
      write(site, `pr/${name}/index.html`, name);
    write(site, "9/index.html", "9");
    expect(sweepSite(site, new Set([8, 99]))).toEqual([7, 12]);
    expect(readdirSync(join(site, "pr")).sort()).toEqual([
      "-1",
      "007",
      "8",
      "notes",
    ]);
    expect(existsSync(join(site, "9"))).toBe(true);
    expect(sweepSite(site, new Set([8]))).toEqual([]);
  });

  it("takes a site without a preview, and needs a folder", () => {
    expect(sweepSite(site, new Set())).toEqual([]);
    expect(() => sweepSite(join(root, "none"), new Set())).toThrow("missing");
  });
});
