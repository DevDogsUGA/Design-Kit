import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEdits } from "../../src/addon/edits";
import {
  createPreviewFiles,
  fileAtAddress,
  parseDevAddress,
  pathKey,
  pathOf,
} from "../../src/addon/preview-files";
import type { Edit } from "../../src/review/frame-messages";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function start() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-edit-")));
  stops.push(() => rmSync(root, { recursive: true }));
  function write(name: string, text: string) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  write("src/foo.js", "export {};");
  write("src/other.js", "export {};");
  write("src/app.css", '@import "./parts/tokens.css";');
  write("src/parts/tokens.css", "b { color: red }");
  write("notes.md", "Nothing");
  const files = createPreviewFiles(root, () => []);
  const told: Edit[] = [];
  const edits = createEdits(files, (edit) => told.push(edit));
  return {
    ...{ root, write, files, edits, told },
    load: (...urls: string[]) => urls.forEach(files.note),
    see: (name: string) => edits.report(join(root, name)),
  };
}

describe("configuration and linked stylesheets", () => {
  it("follows a Sass partial through a workspace package manifest", () => {
    const app = start();
    app.write(
      "src/theme.scss",
      '@use "@team/tokens" as tokens; .button { color: tokens.$label; }',
    );
    app.write(
      "packages/tokens/package.json",
      '{"name":"@team/tokens","sass":"./tokens.scss"}',
    );
    app.write("packages/tokens/tokens.scss", "$label: red;");
    mkdirSync(join(app.root, "node_modules/@team"), { recursive: true });
    symlinkSync(
      join(app.root, "packages/tokens"),
      join(app.root, "node_modules/@team/tokens"),
      "junction",
    );
    app.load("/src/theme.scss");
    expect(app.files.sourcesOf("/src/theme.scss")).toContain(
      pathOf(app.root, "packages/tokens/tokens.scss"),
    );
    app.write("packages/tokens/tokens.scss", "$label: blue;");
    app.see("packages/tokens/tokens.scss");
    expect(app.told.at(-1)?.urls).toContain("/src/theme.scss");
  });
});

describe("an edit", () => {
  it("is told with the addresses that have the file", () => {
    const app = start();
    app.load("/src/other.js");
    app.write("src/other.js", "export const a = 1;");
    app.see("src/other.js");
    expect(app.told).toEqual([{ page: 1, urls: ["/src/other.js"] }]);
    app.write("src/unopened.js", "");
    app.see("src/unopened.js");
    app.see("notes.md");
    expect(app.told).toHaveLength(1);
  });
  it("of a sheet is told with the sheet that imports it", () => {
    const app = start();
    app.load("/src/app.css");
    app.see("src/parts/tokens.css");
    expect(app.told).toEqual([{ page: 1, urls: ["/src/app.css"] }]);
  });
  it("of a file that only the text of another one names is told to all", () => {
    const app = start();
    app.write("src/other.js", 'read("notes.md");');
    app.load("/src/other.js");
    app.see("notes.md");
    expect(app.told).toEqual([{ page: 1, urls: null }]);
  });
  it("makes no page old that opened after it", () => {
    const app = start();
    app.load("/src/other.js");
    const before = app.edits.page();
    app.write("src/other.js", "export const a = 1;");
    app.see("src/other.js");
    const after = app.edits.page();
    expect(app.told).toEqual([{ page: 1, urls: ["/src/other.js"] }]);
    expect([before, after]).toEqual([0, 1]);
    expect(app.edits.since(before)).toEqual(app.told);
    expect(app.edits.since(after)).toEqual([]);
  });
});

describe("preview-files resolution", () => {
  it("keeps the normal address query and removes only the hot update time", () => {
    const app = start();
    const files = createPreviewFiles(app.root, () => []);
    const address = "/src/foo.js?item=a%20b&t=preview";
    files.note(address + "&t=1798662000000");
    expect(files.addressesOf(join(app.root, "src/foo.js"))).toEqual([address]);
  });

  it("follows root-relative CSS imports, trailing-slash aliases, tsconfig paths, and symlinks", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-pf-")));
    const shared = realpathSync(
      mkdtempSync(join(tmpdir(), "design-kit-shared-")),
    );
    stops.push(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(shared, { recursive: true, force: true });
    });
    mkdirSync(join(root, "src/parts"), { recursive: true });
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }),
    );
    writeFileSync(
      join(root, "src/app.css"),
      '@import "/src/parts/root-rel.css";\n@import "@/parts/mid.css";\n@import "~/parts/ts-alias.css";\n',
    );
    writeFileSync(join(root, "src/parts/root-rel.css"), "a { color: red; }");
    writeFileSync(join(root, "src/parts/mid.css"), '@import "./deep.css";');
    writeFileSync(join(root, "src/parts/deep.css"), "b { color: green; }");
    writeFileSync(join(root, "src/parts/ts-alias.css"), "c { color: blue; }");
    writeFileSync(join(shared, "card.ts"), "export const x = 1;");
    symlinkSync(shared, join(root, "src/shared"));

    const files = createPreviewFiles(root, () => [
      { find: "@/", replacement: `${root}/src/` },
    ]);
    files.note("/src/app.css");
    files.note("/src/shared/card.ts");

    expect(files.sourcesOf("/src/app.css")).toContain(
      pathOf(root, "src/parts/root-rel.css"),
    );
    expect(files.addressesOf(pathOf(root, "src/parts/root-rel.css"))).toEqual([
      "/src/app.css",
    ]);
    expect(files.sourcesOf("/src/app.css")).toContain(
      pathOf(root, "src/parts/mid.css"),
    );
    expect(files.sourcesOf("/src/app.css")).toContain(
      pathOf(root, "src/parts/deep.css"),
    );
    expect(files.addressesOf(pathOf(root, "src/parts/deep.css"))).toEqual([
      "/src/app.css",
    ]);
    expect(files.sourcesOf("/src/app.css")).toContain(
      pathOf(root, "src/parts/ts-alias.css"),
    );
    expect(files.addressesOf(pathOf(root, "src/shared/card.ts"))).toEqual([
      "/src/shared/card.ts",
    ]);
    expect(files.addressesOf(pathOf(shared, "card.ts"))).toEqual([
      "/src/shared/card.ts",
    ]);
  });
});

describe("fileAtAddress", () => {
  it.each([
    ["/src/other.js?t=12", "src/other.js"],
    ["/src/a%20b.js", "src/a b.js"],
    ["/src/gone.js", null],
    ["/src", null],
    ["/@id/__x00__virtual:a", null],
    ["/@vite/client", null],
    ["/node_modules/react/index.js", null],
    ["/%", null],
  ])("finds %s in %s", (address, expected) => {
    const app = start();
    app.write("src/a b.js", "");
    const file = fileAtAddress(app.root, address);
    expect(file).toBe(expected && pathOf(app.root, expected));
    // As Vite does, so on Windows it is `/@fs/C:/app/src/other.js`.
    const other = pathOf(app.root, "src/other.js");
    const outside = fileAtAddress("/nowhere", posix.join("/@fs", other));
    expect(outside).toBe(other);
  });
  it("normalizes Windows drive-letter paths and /@fs/ addresses on any platform", () => {
    expect(parseDevAddress("C:/app", "/src/Card.tsx", "win32")).toBe(
      "C:/app/src/Card.tsx",
    );
    expect(parseDevAddress("C:\\app", "/@fs/c:/repo/Card.tsx", "win32")).toBe(
      "c:/repo/Card.tsx",
    );
    expect(parseDevAddress("C:\\app", "/@fs/C:/repo/Card.tsx", "win32")).toBe(
      "C:/repo/Card.tsx",
    );
    expect(pathKey("C:\\app\\src\\Card.tsx", "win32")).toBe(
      pathKey("c:/app/src/card.tsx", "win32"),
    );
    expect(pathKey("/app/src/Card.tsx", "linux")).not.toBe(
      pathKey("/app/src/card.tsx", "linux"),
    );
  });
});
