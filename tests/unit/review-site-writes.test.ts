import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  cp,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type KeptWrites, keepWritesOut } from "../../src/review/site-writes";

let app: string;
let writes: KeptWrites;
let seen: string[];
/** Node's own functions, as another program would use them. */
const node = { ...fs };
const real = {
  read: (file: string) => node.readFileSync(join(app, file), "utf8"),
  has: (file: string) => node.existsSync(join(app, file)),
};

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-writes-"));
  mkdirSync(join(app, "src"));
  writeFileSync(join(app, "src/tree.ts"), "old");
  seen = [];
  writes = keepWritesOut({
    appDir: app,
    folder: join(app, "node_modules/.cache/design-kit-site/files"),
    onWrite: (path) => seen.push(path),
  });
});
afterEach(() => {
  writes.stop();
  rmSync(app, { recursive: true, maxRetries: 5 });
});

describe("a write into the app", () => {
  it("stays out of it, and its writer reads it back", async () => {
    const file = join(app, "src/tree.ts");
    writeFileSync(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(await readFile(file, "utf8")).toBe("new");
    expect(statSync(file).size).toBe(3);
    expect(real.read("src/tree.ts")).toBe("old");
    expect(seen).toEqual([file]);
  });

  it("covers a new folder, a stream and a file that takes another's place", async () => {
    const folder = join(app, ".next/types");
    mkdirSync(folder, { recursive: true });
    await writeFile(join(folder, "routes.d.ts"), "types");
    expect(existsSync(join(folder, "routes.d.ts"))).toBe(true);
    expect(real.has(".next")).toBe(false);

    const outside = join(tmpdir(), `design-kit-${process.pid}.tmp`);
    await writeFile(outside, "moved");
    await rename(outside, join(app, "src/tree.ts"));
    expect((await stat(join(app, "src/tree.ts"))).size).toBe(5);
    expect(existsSync(outside)).toBe(false);
    expect(real.read("src/tree.ts")).toBe("old");

    await new Promise<void>((resolve, reject) => {
      fs.createWriteStream(join(app, "log.txt"))
        .on("error", reject)
        .end("line", () => resolve());
    });
    expect(readFileSync(join(app, "log.txt"), "utf8")).toBe("line");
    expect(real.has("log.txt")).toBe(false);
  });

  it("does not delete or move a file of the app", async () => {
    const file = join(app, "src/tree.ts");
    await rename(file, join(app, "src/moved.ts"));
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(join(app, "src/moved.ts"), "utf8")).toBe("old");
    rmSync(join(app, "src"), { recursive: true });
    expect(existsSync(join(app, "src"))).toBe(false);
    expect(real.read("src/tree.ts")).toBe("old");
    expect(real.has("src/moved.ts")).toBe(false);
  });

  it("copies a file or a folder without changing the app", async () => {
    writeFileSync(join(app, "input.txt"), "new");
    fs.cpSync(join(app, "input.txt"), join(app, "src/tree.ts"));
    expect(readFileSync(join(app, "src/tree.ts"), "utf8")).toBe("new");
    expect(real.read("src/tree.ts")).toBe("old");

    // The copy of a folder has what this process wrote and what the app has.
    node.writeFileSync(join(app, "src/own.ts"), "own");
    await cp(join(app, "src"), join(app, "copy"), { recursive: true });
    expect(fs.readdirSync(join(app, "copy"))).toEqual(["own.ts", "tree.ts"]);
    expect(readFileSync(join(app, "copy/tree.ts"), "utf8")).toBe("new");
    expect(seen).toContain(join(app, "copy/own.ts"));
    expect(real.has("copy")).toBe(false);
    await new Promise<void>((resolve, reject) =>
      fs.cp(
        join(app, "copy"),
        join(app, "src"),
        { recursive: true },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    expect(real.read("src/tree.ts")).toBe("old");
  });

  it("lists a folder as its writer left it", async () => {
    node.mkdirSync(join(app, "src/deep"));
    node.writeFileSync(join(app, "src/deep/a.ts"), "");
    fs.unlinkSync(join(app, "src/tree.ts"));
    writeFileSync(join(app, "src/new.ts"), "");
    writeFileSync(join(app, "src/deep/b.ts"), "");
    const src = join(app, "src");
    expect(fs.readdirSync(src)).toEqual(["deep", "new.ts"]);
    expect(await readdir(src)).toEqual(["deep", "new.ts"]);
    expect(
      await new Promise((resolve) => {
        fs.readdir(src, (_, names) => resolve(names));
      }),
    ).toEqual(["deep", "new.ts"]);
    expect(fs.readdirSync(src, { recursive: true })).toEqual([
      ...["deep", join("deep", "a.ts"), join("deep", "b.ts"), "new.ts"],
    ]);
    const entries = fs.readdirSync(src, { withFileTypes: true });
    expect(
      entries.map((entry) => [
        ...[entry.name, entry.parentPath, entry.isDirectory()],
      ]),
    ).toEqual([
      ["deep", src, true],
      ["new.ts", src, false],
    ]);
    // A file that a person adds meanwhile is in it too.
    node.writeFileSync(join(app, "src/later.ts"), "");
    expect(fs.readdirSync(src)).toEqual(["deep", "later.ts", "new.ts"]);
    expect(() => fs.readdirSync(join(app, "none"))).toThrow("ENOENT");
  });

  it("makes a folder again after it deleted it", () => {
    const src = join(app, "src");
    rmSync(src, { recursive: true });
    expect(existsSync(join(src, "tree.ts"))).toBe(false);
    mkdirSync(src);
    expect(fs.readdirSync(src)).toEqual([]);
    writeFileSync(join(src, "a.ts"), "");
    expect(fs.readdirSync(src)).toEqual(["a.ts"]);
    expect(real.read("src/tree.ts")).toBe("old");
  });

  it("moves a whole folder, and deletes only an empty one without a flag", () => {
    fs.renameSync(join(app, "src"), join(app, "lib"));
    expect(existsSync(join(app, "src/tree.ts"))).toBe(false);
    expect(readFileSync(join(app, "lib/tree.ts"), "utf8")).toBe("old");
    expect(() => fs.rmdirSync(join(app, "lib"))).toThrow("ENOTEMPTY");
    expect(real.read("src/tree.ts")).toBe("old");
    expect(real.has("lib")).toBe(false);
  });

  it("names a private file by its place in the app", () => {
    const place = join(node.realpathSync(app), "src/new.ts");
    writeFileSync(join(app, "src/new.ts"), "");
    expect(fs.realpathSync(join(app, "src/new.ts"))).toBe(place);
    expect(fs.realpathSync.native(join(app, "src/new.ts"))).toBe(place);
    const made = mkdtempSync(join(app, "src/tmp-"));
    expect(made.startsWith(join(app, "src/tmp-"))).toBe(true);
    writeFileSync(join(made, "a"), "text");
    expect(readFileSync(join(made, "a"), "utf8")).toBe("text");
    expect(node.readdirSync(join(app, "src"))).toEqual(["tree.ts"]);
  });

  it("gives way when another program changes the file", () => {
    const file = join(app, "src/tree.ts");
    writeFileSync(file, "new");
    node.writeFileSync(file, "edited");
    node.utimesSync(file, 1, 1);
    expect(readFileSync(file, "utf8")).toBe("edited");
    writeFileSync(file, "again");
    expect(readFileSync(file, "utf8")).toBe("again");
    expect(real.read("src/tree.ts")).toBe("edited");
  });

  it("reaches the folders for private files", () => {
    for (const file of [
      ".design-kit/a.json",
      "node_modules/.cache/a.json",
      "node_modules/.vite-temp/a.mjs",
    ]) {
      mkdirSync(join(app, file, ".."), { recursive: true });
      writeFileSync(join(app, file), "{}");
      expect(real.read(file)).toBe("{}");
    }
    expect(seen).toEqual([]);
  });

  it.each([".wrangler/tmp", ".cloudflare/tmp", "workers/api/.wrangler/tmp"])(
    "reaches %s, because programs that wrangler starts read it",
    (folder) => {
      mkdirSync(join(app, folder), { recursive: true });
      const made = mkdtempSync(join(app, folder, "bundle-"));
      writeFileSync(join(made, "entry.ts"), "code");
      expect(node.readFileSync(join(made, "entry.ts"), "utf8")).toBe("code");
      // What is beside it stays out of the app.
      writeFileSync(join(app, folder, "../other.json"), "{}");
      expect(real.has(join(folder, "../other.json"))).toBe(false);
    },
  );

  it("does not reach the app through a second name of its file", () => {
    const [tree, output] = [join(app, "src/tree.ts"), join(app, "src/out.ts")];
    fs.linkSync(tree, output);
    writeFileSync(output, "changed");
    expect(readFileSync(output, "utf8")).toBe("changed");
    expect(real.read("src/tree.ts")).toBe("old");
    expect(real.has("src/out.ts")).toBe(false);
    // The two names are one file for the plugin.
    expect(readFileSync(tree, "utf8")).toBe("changed");
  });

  it.skipIf(process.platform === "win32")(
    "does not reach the app through a symbolic link",
    async () => {
      const link = join(app, "src/link.ts");
      const folder = join(app, "linked");
      fs.symlinkSync("tree.ts", link);
      fs.symlinkSync(join(app, "src"), folder);
      expect(readFileSync(link, "utf8")).toBe("old");
      expect(fs.readlinkSync(link)).toBe("tree.ts");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(await readdir(folder)).toContain("tree.ts");

      writeFileSync(link, "changed");
      await writeFile(join(folder, "new.ts"), "new");
      expect(readFileSync(join(app, "src/tree.ts"), "utf8")).toBe("changed");
      expect(readFileSync(join(app, "src/new.ts"), "utf8")).toBe("new");
      expect(real.read("src/tree.ts")).toBe("old");
      expect(real.has("src/new.ts")).toBe(false);

      fs.unlinkSync(link);
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(join(app, "src/tree.ts"), "utf8")).toBe("changed");
    },
  );

  it.skipIf(process.platform === "win32").each(["a file", "a folder"])(
    "does not reach the app when a copy goes through a link to %s",
    async (kind) => {
      const at = (path: string) => join(app, path);
      const inner = kind === "a file" ? "tree.ts" : "src/tree.ts";
      node.mkdirSync(at("assets"));
      node.symlinkSync(
        kind === "a file" ? "../src/tree.ts" : "../src",
        at(kind === "a file" ? "assets/tree.ts" : "assets/src"),
      );
      node.mkdirSync(dirname(at(`more/${inner}`)), { recursive: true });
      node.writeFileSync(at(`more/${inner}`), "changed");
      fs.cpSync(at("assets"), at("out"), { recursive: true });
      expect(readFileSync(at(`out/${inner}`), "utf8")).toBe("old");
      // Node refuses a folder in the place of a link without `dereference`.
      const options = { recursive: true, dereference: true };
      fs.cpSync(at("more"), at("out"), options);
      await cp(at("more"), at("out"), options);
      expect(readFileSync(at(`out/${inner}`), "utf8")).toBe("changed");
      expect(real.read("src/tree.ts")).toBe("old");
      expect(real.has("out")).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "copies a link as a link, and replaces one that another program replaced",
    () => {
      const [alias, tree] = [join(app, "alias"), join(app, "src/tree.ts")];
      fs.symlinkSync(tree, alias);
      fs.cpSync(alias, join(app, "copy"));
      expect(fs.lstatSync(join(app, "copy")).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(join(app, "copy"))).toBe(tree);

      node.writeFileSync(alias, "external");
      writeFileSync(alias, "private");
      expect(readFileSync(alias, "utf8")).toBe("private");
      expect(real.read("alias")).toBe("external");
      expect(real.read("src/tree.ts")).toBe("old");

      const folder = join(app, "new");
      mkdirSync(folder);
      fs.symlinkSync("../src/tree.ts", join(folder, "file"));
      fs.cpSync(folder, join(app, "newer"), { recursive: true });
      expect(readFileSync(join(app, "newer/file"), "utf8")).toBe("old");
    },
  );

  it("finds a new file for an import without its extension", () => {
    writeFileSync(join(app, "src/names.gen.ts"), "");
    expect(writes.find("./names.gen", join(app, "src/main.tsx"))).toBe(
      join(app, "src/names.gen.ts"),
    );
    expect(writes.find("./other", join(app, "src/main.tsx"))).toBeNull();
  });

  it("finds no file for an address with a long part", () => {
    const from = join(app, "index.html");
    const long = "a".repeat(300);
    for (const address of [
      `/picture?href=${long}`,
      `./src/tree.ts?${long}`,
      `/picture#${long}`,
      // A name that no file system allows.
      `/${long}`,
      `/${long}/page?q=1`,
      `/${`${long}/`.repeat(20)}`,
      "/nothing\0here",
    ])
      expect(writes.find(address, from)).toBeNull();
  });

  it("finds a new file for an import with a query, and keeps the query", () => {
    const from = join(app, "src/main.tsx");
    const file = join(app, "src/names.gen.ts");
    writeFileSync(file, "");
    expect(writes.find("./names.gen.ts?raw", from)).toBe(`${file}?raw`);
    expect(writes.find(`./names.gen?${"a".repeat(300)}`, from)).toBe(
      `${file}?${"a".repeat(300)}`,
    );
    // A name can have the sign itself.
    writeFileSync(join(app, "src/a#b.ts"), "");
    expect(writes.find("./a#b", from)).toBe(join(app, "src/a#b.ts"));
  });

  it("finds the index of a new folder, and leaves the app's own to Vite", () => {
    const from = join(app, "src/main.tsx");
    mkdirSync(join(app, "src/data"));
    expect(writes.find("./data", from)).toBeNull();
    writeFileSync(join(app, "src/data/index.js"), "");
    expect(writes.find("./data", from)).toBe(join(app, "src/data/index.js"));
    node.writeFileSync(join(app, "src/data.ts"), "");
    expect(writes.find("./data", from)).toBeNull();
  });
});
