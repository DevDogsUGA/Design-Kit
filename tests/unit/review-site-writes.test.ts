import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("finds a new file for an import without its extension", () => {
    writeFileSync(join(app, "src/names.gen.ts"), "");
    expect(writes.find("./names.gen", join(app, "src/main.tsx"))).toBe(
      join(app, "src/names.gen.ts"),
    );
    expect(writes.find("./other", join(app, "src/main.tsx"))).toBeNull();
  });
});
