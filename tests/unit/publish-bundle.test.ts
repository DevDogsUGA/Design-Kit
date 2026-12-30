import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodePng } from "../../src/bundle/png";
import { checkBundle } from "../../src/publish/bundle-check";
import { PublishError, shownName } from "../../src/publish/errors";
import { PUBLISH_LIMITS } from "../../src/publish/files";
import { pictureOf } from "./image-samples";
import {
  BASE,
  gateFile,
  HEAD,
  imagesFile,
  reviewFile,
  write,
  writeBundle,
  writeImages,
} from "./publish-samples";

let root: string;
let folder: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-publish-")));
  folder = join(root, "bundle");
  writeBundle(folder);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const check = (limits = {}, folders = ["."]) =>
  checkBundle(
    folder,
    { apps: gateFile(12, folders).apps, head: HEAD, base: BASE },
    { ...PUBLISH_LIMITS, ...limits },
  );
function errorOf(run: () => unknown): PublishError {
  try {
    run();
  } catch (error) {
    if (error instanceof PublishError) return error;
    throw error;
  }
  throw new Error("It took the bundle.");
}
const pathsOf = ({ files }: ReturnType<typeof check>) =>
  files.map(({ path }) => path).sort();

describe("checkBundle", () => {
  it("has the limits of the spec", () => {
    expect(PUBLISH_LIMITS).toEqual({
      files: 5000,
      bytes: 150_000_000,
      fileBytes: 104_857_600,
      siteBytes: 900_000_000,
    });
  });

  it("lists the files of each app in gate.json", () => {
    writeBundle(folder, { app: "apps/web" });
    const checked = check({}, [".", "apps/web", "apps/new"]);
    expect(pathsOf(checked)).toEqual([
      "apps--web/review.json",
      "apps--web/storybook/iframe.html",
      "root/review.json",
      "root/storybook/iframe.html",
    ]);
    expect(checked.missing).toEqual(["apps--new"]);
    expect(checked.leftOut).toEqual([]);
    const sizes = checked.files.map(({ bytes }) => bytes);
    expect(checked.bytes).toBe(sizes.reduce((sum, size) => sum + size, 0));
  });

  it("leaves out what is no part of a bundle that gate.json names", () => {
    write(folder, "index.html", "evil");
    write(folder, "gate.json", "{}");
    write(folder, "13/index.html", "evil");
    write(folder, "root/index.html", "evil");
    write(folder, "root/gate.json", "{}");
    write(folder, "root/images/a.png", "x");
    write(folder, "root/storybook/.assetsignore", "x");
    write(folder, "root/storybook/.hidden/a.js", "x");
    write(folder, "root/storybook/.git/config", "x");
    write(folder, "root/storybook/assets/.gitattributes", "x");
    write(folder, "root/storybook/setup.exe", "x");
    write(folder, "root/storybook/_redirects", "x");
    write(folder, "root/storybook/LOGO.SVG", "x");
    const checked = check();
    expect(pathsOf(checked)).toEqual([
      "root/review.json",
      "root/storybook/LOGO.SVG",
      "root/storybook/iframe.html",
    ]);
    expect(checked.leftOut.map(({ path }) => path).sort()).toEqual([
      "13",
      "gate.json",
      "index.html",
      "root/gate.json",
      "root/images",
      "root/index.html",
      "root/storybook/.assetsignore",
      "root/storybook/.git",
      "root/storybook/.hidden",
      "root/storybook/_redirects",
      "root/storybook/assets/.gitattributes",
      "root/storybook/setup.exe",
    ]);
  });

  describe("the images before and after", () => {
    const BOTH = ["root/images/1-after.png", "root/images/1-before.png"];
    const imagesIn = (checked: ReturnType<typeof check>) =>
      pathsOf(checked).filter((path) => path.startsWith("root/images"));
    const reasonsOf = ({ leftOut }: ReturnType<typeof check>) =>
      leftOut.map(({ path, reason }) => `${path}: ${reason}`);

    it("are files of the bundle", () => {
      writeImages(folder);
      const checked = check();
      expect(imagesIn(checked)).toEqual(["root/images.json", ...BOTH].sort());
      expect(checked.leftOut).toEqual([]);
    });

    it.each([
      ["no PNG", () => "<script>alert(1)</script>", "it is no PNG image"],
      [
        "more than 2 MB",
        () => Buffer.concat([encodePng(pictureOf(2, 2)), Buffer.alloc(2e6)]),
        "it has more than 2 MB",
      ],
      [
        "more pixels than its file could show",
        () => {
          const file = encodePng(pictureOf(2, 2));
          file.writeUInt32BE(1_000_000, 16);
          return file;
        },
        "it has more than 4,000 by 10,000 pixels",
      ],
      [
        "only its first bytes",
        () => encodePng(pictureOf(2, 2)).subarray(0, 40),
        "it is no complete PNG image",
      ],
    ])("leave out only the one with %s", (_, content, reason) => {
      writeImages(folder);
      write(folder, "root/images/1-before.png", content());
      const checked = check();
      expect(imagesIn(checked)).toEqual(["root/images.json", BOTH[0]]);
      expect(reasonsOf(checked)).toEqual([`${BOTH[1]}: ${reason}`]);
    });

    it("leave out a file that images.json does not name", () => {
      writeImages(folder);
      write(folder, "root/images/2-after.png", encodePng(pictureOf(2, 2)));
      write(folder, "root/images/deep/1-after.png", "x");
      expect(reasonsOf(check()).sort()).toEqual([
        "root/images/2-after.png: images.json does not name it",
        "root/images/deep: images.json does not name it",
      ]);
    });

    it.each([
      ["is damaged", "{", "Design-Kit cannot read it"],
      [
        "is for another commit",
        JSON.stringify(imagesFile("c".repeat(40))),
        "it is for another commit",
      ],
      [
        "compares with another commit",
        JSON.stringify({ ...imagesFile(), base: "c".repeat(40) }),
        "it compares with another commit",
      ],
      [
        "names no base",
        JSON.stringify({ ...imagesFile(), base: null }),
        "it names no commit to compare with",
      ],
      ["is very large", " ".repeat(900_000), "it is too large"],
    ])("are all left out when images.json %s", (_, text, reason) => {
      writeImages(folder);
      write(folder, "root/images.json", text);
      const checked = check();
      expect(imagesIn(checked)).toEqual([]);
      expect(pathsOf(checked)).toContain("root/storybook/iframe.html");
      expect(reasonsOf(checked).sort()).toEqual([
        `root/images.json: ${reason}`,
        "root/images: Design-Kit cannot use images.json",
      ]);
    });

    it.skipIf(process.platform === "win32")(
      "leave out a link in the place of one, and keep the previews",
      () => {
        writeImages(folder);
        const place = (path: string, target: string) => {
          rmSync(join(folder, path), { recursive: true });
          symlinkSync(target, join(folder, path));
          const checked = check();
          expect(pathsOf(checked)).toContain("root/storybook/iframe.html");
          return { images: imagesIn(checked), reasons: reasonsOf(checked) };
        };
        expect(place("root/images/1-after.png", "/etc/passwd")).toEqual({
          images: ["root/images.json", BOTH[1]],
          reasons: [`${BOTH[0]}: it is no plain file`],
        });
        // Nothing behind the link is on the list.
        const { images, reasons } = place("root/images", "/etc");
        expect(images).toEqual([]);
        expect(reasons.sort()).toEqual([
          "root/images.json: there is no folder with the images",
          "root/images: it is no plain file",
        ]);
        expect(place("root/images.json", "/etc/passwd").images).toEqual([]);
      },
    );
  });

  it("needs review.json to be a file and storybook to be a folder", () => {
    rmSync(join(folder, "root"), { recursive: true });
    write(folder, "root/storybook", "a file");
    write(folder, "root/review.json/a.js", "a folder");
    expect(errorOf(check).message).toContain("no root/review.json");
  });

  it.skipIf(process.platform === "win32").each([
    ["to a file", "/etc/passwd", "root/storybook/a.txt"],
    ["to a folder", "/etc", "root/storybook/etc"],
    ["to nothing", "missing", "root/storybook/a.js"],
    ["in the place of an app", "/etc", "apps--web"],
    ["next to the apps", "/etc", "other"],
  ])("refuses a link %s", (_, target, path) => {
    symlinkSync(target, join(folder, path));
    const { problem, message } = errorOf(() => check({}, [".", "apps/web"]));
    expect(problem).toBe("bundle-refused");
    expect(message).toContain("is a link");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a bundle folder that is a link",
    () => {
      symlinkSync(folder, join(root, "link"));
      folder = join(root, "link");
      expect(errorOf(check).problem).toBe("bundle-refused");
    },
  );

  it("refuses a second name of a file from somewhere else", () => {
    writeFileSync(join(root, "secret.txt"), "secret");
    linkSync(join(root, "secret.txt"), join(folder, "root/storybook/a.txt"));
    expect(errorOf(check).message).toContain("another file");
  });

  it
    .skipIf(process.platform === "win32")
    .each([
      "git~1/config",
      "GIT~2",
      "a\nb.js",
      "a\\..\\b.js",
      'a"b.js',
      "a:b.js",
      "a\u202ejs.txt",
      "a\u200bb.js",
    ])("refuses the name %j", (name) => {
    write(folder, `root/storybook/${name}`, "x");
    const { problem, message } = errorOf(check);
    expect(problem).toBe("bundle-refused");
    expect(message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  it.skipIf(process.platform !== "linux")(
    "refuses a name that is no text",
    () => {
      const parent = Buffer.from(join(folder, "root/storybook/"));
      const file = Buffer.concat([parent, Buffer.from([0x61, 0xff, 0x2e])]);
      writeFileSync(file, "x");
      expect(errorOf(check).problem).toBe("bundle-refused");
    },
  );

  it("refuses too many files, too many folders and too many bytes", () => {
    expect(pathsOf(check({ files: 2 }))).toHaveLength(2);
    expect(errorOf(() => check({ files: 1 })).message).toContain("1 files");
    const { bytes } = check();
    expect(check({ bytes }).bytes).toBe(bytes);
    expect(errorOf(() => check({ bytes: bytes - 1 })).message).toContain("MB");
    for (const name of ["a", "b", "c", "d"])
      mkdirSync(join(folder, "root/storybook", name));
    expect(errorOf(() => check({ files: 2 })).message).toContain("2 files");
  });

  it("refuses a file that GitHub does not take, and names it", () => {
    const file = join(folder, "root/storybook/film.mp4");
    // A file with a hole, so it needs no space on the disk.
    writeFileSync(file, "");
    truncateSync(file, PUBLISH_LIMITS.fileBytes);
    expect(pathsOf(check())).toContain("root/storybook/film.mp4");
    truncateSync(file, PUBLISH_LIMITS.fileBytes + 1);
    const { problem, message } = errorOf(check);
    expect(problem).toBe("bundle-refused");
    expect(message).toContain('"root/storybook/film.mp4" has 104.9 MB');
  });

  it.each([
    ["no JSON", "{", "not valid JSON"],
    ["another file", "{}", "did not write it"],
    ["an unknown key", { ...reviewFile(), "a\n::error::b": 1 }, "unknown key"],
    ["another app", reviewFile("apps/web"), "another app"],
    ["another commit", reviewFile("", "c".repeat(40)), "ccc"],
    ["no commit", reviewFile("", null), "no commit"],
  ])("refuses a review.json with %s", (_, value, text) => {
    const json = typeof value === "string" ? value : JSON.stringify(value);
    write(folder, "root/review.json", json);
    const { message } = errorOf(check);
    expect(message).toContain(text);
    expect(message).not.toContain("\n");
  });
});

describe("shownName", () => {
  it("cannot give a command to the log of GitHub", () => {
    expect(shownName("::error::x")).toBe('"::error::x"');
    expect(shownName("a\n::error::x")).toBe('"a ::error::x"');
    expect(shownName("a##[add-mask]x")).not.toContain("##[");
  });
});
