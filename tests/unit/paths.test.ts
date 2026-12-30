import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ts } from "ts-morph";
import { createServer } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import {
  createImportResolver,
  detectPackageManager,
  type FileHost,
  findGitRoot,
  findImportedFile,
  findMissingAliases,
  type ImportMatch,
  parseComponentsConfig,
  readComponentsConfig,
  resolveProjectPaths,
  resolveTsconfigAlias,
} from "../../src/core/paths";
import { toPosixPath } from "../../src/core/stories";
import { detectFramework } from "../../src/plugins";
import { kitDriftNotice, readKitDriftNotice } from "../../src/core/version";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-paths-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Creates a file, or an empty folder when the path ends with a slash. */
function write(path: string, content: unknown = ""): void {
  const target = join(dir, path);
  mkdirSync(path.endsWith("/") ? target : dirname(target), { recursive: true });
  if (path.endsWith("/")) return;
  writeFileSync(
    target,
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

describe("resolveProjectPaths", () => {
  it("resolves every path against the app directory", () => {
    const paths = resolveProjectPaths(dir, {
      paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "../theme.css" },
    });
    expect(paths).toEqual({
      appDir: dir,
      configFile: join(dir, "design-kit.json"),
      componentsFile: join(dir, "components.json"),
      packageFile: join(dir, "package.json"),
      draft: join(dir, "src", "components", "ui-draft"),
      ui: join(dir, "src", "ui"),
      components: join(dir, "src", "components"),
      routes: join(dir, "src", "routes"),
      hooks: join(dir, "src", "hooks"),
      theme: resolve(dir, "..", "theme.css"),
      foundations: join(dir, "src", "design"),
    });
  });
});

describe("findImportedFile", () => {
  const files: [specifier: string, files: string[]][] = [
    ["./a", ["a.ts", "a.tsx"]],
    ["./a", ["a.js", "a.ts", "a.mts"]],
    ["./a", ["a.mjs", "a.js"]],
    ["./a", ["a.jsx", "a.tsx", "a.json"]],
    ["./a", ["a.tsx", "a/index.ts"]],
    ["./a", ["a/index.ts", "a/index.tsx"]],
    ["./a.js", ["a.ts", "a.tsx"]],
    ["./a.js", ["a.js", "a.ts"]],
    ["./a.js", ["a.tsx", "a.jsx"]],
    ["./a.jsx", ["a.tsx", "a.ts"]],
    ["./a.mjs", ["a.mts", "a.ts"]],
    ["./a.b", ["a.b.ts", "a.ts"]],
    ["./a.js", ["a.js.ts", "a.js/index.ts"]],
  ];

  it("finds the file that the installed Vite loads", async () => {
    const server = await createServer({
      root: dir,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, watch: null, hmr: false },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      for (const [index, [specifier, names]] of files.entries()) {
        const folder = join(dir, String(index));
        for (const name of names) write(`${index}/${name}`);
        const resolved =
          await server.environments.client.pluginContainer.resolveId(
            specifier,
            join(folder, "from.tsx"),
          );
        const found = findImportedFile(join(folder, specifier));
        expect(
          found && toPosixPath(realpathSync(found)),
          `${specifier} with ${names.join(", ")}`,
        ).toBe(resolved?.id);
      }
    } finally {
      await server.close();
    }
  });

  it("finds a TSX file for the path of a TS file", () => {
    write("a.tsx");
    expect(findImportedFile(join(dir, "a.ts"))).toBe(join(dir, "a.tsx"));
  });
});

describe("findGitRoot", () => {
  it("finds the repository above a nested app", () => {
    write(".git/");
    write("web/app/");
    expect(findGitRoot(join(dir, "web", "app"))).toBe(dir);
  });

  it("accepts the .git file of a worktree", () => {
    write(".git", "gitdir: /elsewhere\n");
    expect(findGitRoot(dir)).toBe(dir);
  });

  it("returns null outside a repository", () => {
    expect(findGitRoot(dir)).toBeNull();
  });
});

describe("detectPackageManager", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["package-lock.json", "npm"],
  ])("reads %s as %s", (lockfile, expected) => {
    write(lockfile);
    expect(detectPackageManager(dir)).toBe(expected);
  });

  it("prefers the packageManager field of the repository root to a closer lockfile", () => {
    write(".git/");
    write("package.json", { packageManager: "yarn@4.18.0" });
    write("web/app/package.json", {});
    write("web/app/package-lock.json");
    expect(detectPackageManager(join(dir, "web", "app"))).toBe("yarn");
  });

  it("ignores files above the git root", () => {
    write("yarn.lock");
    write("repo/.git/");
    write("repo/pnpm-lock.yaml");
    write("repo/app/");
    expect(detectPackageManager(join(dir, "repo", "app"))).toBe("pnpm");
  });

  it("falls back to npm", () => {
    expect(detectPackageManager(dir)).toBe("npm");
  });
});

describe("detectFramework", () => {
  it.each([
    [{ devDependencies: { vite: "8.4.4" } }, null],
    [
      {
        dependencies: { "@tanstack/react-router": "1.168.0" },
        devDependencies: { vite: "8.4.4" },
      },
      "vite",
    ],
    [
      { dependencies: { vinext: "1.4.9" }, devDependencies: { vite: "8.4.4" } },
      "vinext",
    ],
    [{ dependencies: { next: "16.4.1" } }, null],
    [{}, null],
  ])("reads %j as %s", (manifest, expected) => {
    write("package.json", manifest);
    expect(detectFramework(dir)).toBe(expected);
  });

  it("returns null without a package.json", () => {
    expect(detectFramework(dir)).toBeNull();
  });
});

describe("resolveTsconfigAlias", () => {
  it("resolves a wildcard alias in a file with comments", () => {
    write(
      "tsconfig.json",
      '{ "compilerOptions": { /* alias */ "paths": { "~/*": ["./src/*"] }, } }',
    );
    expect(resolveTsconfigAlias(dir, "~/components/ui")).toBe(
      join(dir, "src", "components", "ui"),
    );
    expect(resolveTsconfigAlias(dir, "@/components/ui")).toBeNull();
  });

  it("prefers an exact key, then the longest prefix", () => {
    write("tsconfig.json", {
      compilerOptions: {
        paths: {
          "~/*": ["./src/*"],
          "~/ui/*": ["./design/ui/*"],
          cn: ["./src/lib/cn.ts"],
        },
      },
    });
    expect(resolveTsconfigAlias(dir, "cn")).toBe(
      join(dir, "src", "lib", "cn.ts"),
    );
    expect(resolveTsconfigAlias(dir, "~/ui/button")).toBe(
      join(dir, "design", "ui", "button"),
    );
  });

  it("resolves paths from an extended file against that file", () => {
    write("config/base.json", {
      compilerOptions: { paths: { "#/*": ["../shared/*"] } },
    });
    write("app/tsconfig.json", { extends: "../config/base.json" });
    expect(resolveTsconfigAlias(join(dir, "app"), "#/ui")).toBe(
      join(dir, "shared", "ui"),
    );
  });

  it("reads the referenced projects of a Vite template", () => {
    write("tsconfig.json", {
      files: [],
      references: [{ path: "./tsconfig.app.json" }],
    });
    write("tsconfig.app.json", {
      compilerOptions: { paths: { "@/*": ["./src/*"] } },
    });
    expect(resolveTsconfigAlias(dir, "@/ui")).toBe(join(dir, "src", "ui"));
  });

  it("uses the first target that exists", () => {
    write("tsconfig.json", {
      compilerOptions: { paths: { "~/*": ["./generated/*", "./src/*"] } },
    });
    expect(resolveTsconfigAlias(dir, "~/ui")).toBe(
      join(dir, "generated", "ui"),
    );
    write("src/ui/");
    expect(resolveTsconfigAlias(dir, "~/ui")).toBe(join(dir, "src", "ui"));
  });

  it("returns null without a tsconfig.json", () => {
    expect(resolveTsconfigAlias(dir, "~/ui")).toBeNull();
  });
});

describe("readComponentsConfig", () => {
  it("reports missing, invalid, missing-theme, and missing-ui-alias cleanly", () => {
    expect(readComponentsConfig(dir)).toMatchObject({
      ok: false,
      reason: "missing",
    });

    writeFileSync(join(dir, "components.json"), "{ invalid");
    expect(readComponentsConfig(dir)).toMatchObject({
      ok: false,
      reason: "invalid-json",
    });

    write("components.json", { aliases: { ui: "~/ui" } });
    expect(readComponentsConfig(dir)).toMatchObject({
      ok: false,
      reason: "missing-theme",
    });

    write("components.json", { tailwind: { css: "src/app.css" }, aliases: {} });
    expect(readComponentsConfig(dir)).toMatchObject({
      ok: false,
      reason: "missing-ui-alias",
    });
  });

  it("resolves aliases and records unresolved ones explicitly", () => {
    write("tsconfig.json", {
      compilerOptions: { paths: { "~/*": ["./src/*"] } },
    });
    write("components.json", {
      style: "new-york",
      tailwind: { css: "src/styles/app.css" },
      aliases: { ui: "~/ui", hooks: "@/hooks" },
    });
    const result = readComponentsConfig(dir);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.theme).toBe("src/styles/app.css");
      expect(result.config.isRadixBase).toBe(true);
      expect(result.config.resolved.ui).toBe("src/ui");
      expect(result.config.resolved.hooks).toBeNull();
      expect(result.config.unresolvedAliases).toEqual(["hooks"]);
    }
  });

  it("resolves aliases through imports in package.json", () => {
    write("package.json", {
      imports: {
        "#ui/*": "./src/ui/*.tsx",
        "#lib/*": "./src/lib/*.ts",
        "#shared/*": "@acme/ui/*",
        // The folder of each file differs, so this names no folder.
        "#hooks/*": "./src/hooks/*/index.ts",
      },
    });
    write("components.json", {
      tailwind: { css: "src/styles/app.css" },
      aliases: {
        ui: "#ui",
        utils: "#lib/utils",
        components: "#shared",
        hooks: "#hooks",
      },
    });
    const result = readComponentsConfig(dir);
    if (!result.ok) throw new Error(result.message);
    expect(result.config.resolved).toEqual({
      ui: "src/ui",
      utils: "src/lib/utils.ts",
      components: null,
      hooks: null,
    });
    expect(
      findMissingAliases(dir, result.config).map(({ key }) => key),
    ).toEqual(["hooks"]);
  });

  /** Reads an app whose only aliases are `ui` and the given ones. */
  const readAliases = (
    { imports = {}, paths = {} }: { imports?: object; paths?: object },
    aliases: Record<string, string>,
  ) => {
    write("package.json", { imports });
    write("tsconfig.json", { compilerOptions: { paths } });
    write("components.json", {
      tailwind: { css: "src/styles/app.css" },
      aliases,
    });
    const result = readComponentsConfig(dir);
    if (!result.ok) throw new Error(result.message);
    return {
      resolved: result.config.resolved,
      messages: findMissingAliases(dir, result.config).map(
        ({ message }) => message,
      ),
    };
  };

  const INDEX = { "#ui": "./src/ui/index.ts" };
  it.each([
    // shadcn also takes the folder of an index file.
    INDEX,
    { "#ui": "./src/ui/index.js" },
    { "#ui": "./src/ui" },
    { ...INDEX, "#ui/*": "./src/ui/*" },
    { ...INDEX, "#ui/*": "./src/ui/*.tsx" },
    { ...INDEX, "#ui/*.js": "./src/ui/*.tsx" },
    { ...INDEX, "#ui/*": "./src/ui/*/index.ts" },
    // The components are imported through the pattern.
    { "#ui": "./src/index.ts", "#ui/*": "./src/ui/*.tsx" },
    { "#ui": "./src/ui.ts", "#ui/*": "./src/ui/*.js" },
    { "#ui/*": "./src/ui/*.tsx", "#ui/*.js": "./src/ui/*.tsx" },
    { "#*": "./src/*.tsx" },
  ])("finds the folder src/ui through the imports %j", (imports) => {
    const { resolved, messages } = readAliases({ imports }, { ui: "#ui" });
    expect(messages).toEqual([]);
    expect(resolved.ui).toBe("src/ui");
  });

  it("asks the disk whether an entry names a file or a folder", () => {
    write("src/ui.v2/");
    write("src/parts.ts/");
    write("src/entry", "");
    const find = (target: string) =>
      readAliases({ imports: { "#ui": target } }, { ui: "#ui" }).resolved.ui;
    expect(find("./src/ui.v2")).toBe("src/ui.v2");
    expect(find("./src/parts.ts")).toBe("src/parts.ts");
    expect(find("./src/entry")).toBeNull();
  });

  it.each([
    [{ "#ui": "./src/ui.ts" }, ['"#ui"', "the file src/ui.ts", "index.ts"]],
    [
      { "#ui/*.js": "./src/ui/*.tsx" },
      ['"#ui/*.js"', 'Add the entry "#ui/*": "./src/ui/*.tsx"'],
    ],
    [
      { "#ui/*.js": "./src/ui/*" },
      ['"#ui/*.js"', 'Add the entry "#ui/*": "./src/ui/*.tsx"'],
    ],
    [
      { "#*.js": "./src/*.tsx" },
      ['"#*.js"', 'Add the entry "#ui/*": "./src/ui/*.tsx"'],
    ],
    [
      { "#ui/*": "./src/ui/*/index.ts" },
      ["folder of its own", '"#ui/*": "./src/ui/*.tsx"'],
    ],
  ])("says which form works in place of %j", (imports, texts) => {
    const { resolved, messages } = readAliases({ imports }, { ui: "#ui" });
    expect(resolved.ui).toBeNull();
    expect(messages).toHaveLength(1);
    for (const text of ['ui alias "#ui"', ...texts])
      expect(messages[0]).toContain(text);
  });

  it("accepts each form that it names", () => {
    for (const imports of [
      { "#ui/*.js": "./src/ui/*.tsx" },
      { "#*.js": "./src/*.tsx" },
      { "#ui/*": "./src/ui/*/index.ts" },
    ]) {
      const [message = ""] = readAliases({ imports }, { ui: "#ui" }).messages;
      const [, key = "", target] = /"(#ui\/\*)": "([^"]+)"/.exec(message) ?? [];
      const fixed = { ...imports, [key]: target };
      expect(readAliases({ imports: fixed }, { ui: "#ui" })).toMatchObject({
        resolved: { ui: "src/ui" },
        messages: [],
      });
    }
  });

  it("reads an alias of utils with the extension of the pattern", () => {
    const imports = {
      "#ui/*": "./src/ui/*.tsx",
      "#lib/*.js": "./src/lib/*.ts",
    };
    const read = (utils: string) =>
      readAliases({ imports }, { ui: "#ui", utils });
    expect(read("#lib/utils.js")).toMatchObject({
      resolved: { utils: "src/lib/utils.ts" },
      messages: [],
    });
    expect(read("#lib/utils").messages).toEqual([
      expect.stringContaining('Write the alias as "#lib/utils.js"'),
    ]);
  });

  it("names a lib alias that stops shadcn", () => {
    const imports = {
      "#ui/*": "./src/ui/*.tsx",
      "#lib/*.js": "./src/lib/*.ts",
    };
    const aliases = { ui: "#ui", lib: "#lib", utils: "#lib/utils.js" };
    expect(readAliases({ imports }, aliases).messages).toEqual([
      expect.stringContaining('Add the entry "#lib/*": "./src/lib/*.ts"'),
    ]);
    // Design-Kit does not use the folder, so any other entry is fine.
    expect(
      readAliases({ imports: { ...imports, "#lib": "./src/lib.ts" } }, aliases)
        .messages,
    ).toEqual([]);
  });

  it("takes the folder of an exact entry in tsconfig.json too", () => {
    const find = (paths: object) => readAliases({ paths }, { ui: "@ui" });
    const index = { "@ui": ["./src/ui/index.ts"] };
    expect(find(index).resolved.ui).toBe("src/ui");
    expect(find({ ...index, "@ui/*": ["./src/parts/*"] }).resolved.ui).toBe(
      "src/parts",
    );
    const { resolved, messages } = find({ "@ui": ["./src/ui.ts"] });
    expect(resolved.ui).toBeNull();
    expect(messages).toEqual([
      expect.stringContaining('"@ui/*": ["./src/ui/*"]'),
    ]);
  });

  it("asks the given host, and not the disk", () => {
    const text = JSON.stringify({ imports: { "#ui": "./src/ui.v2" } });
    write("src/ui.v2/");
    const host = (isFile: boolean): FileHost => ({
      isFile: (path) => isFile && path.endsWith("ui.v2"),
      isFolder: () => false,
      readText: (path) => (path.endsWith("package.json") ? text : undefined),
      realPath: (path) => path,
      checkReference: () => {},
    });
    const find = (isFile: boolean) => {
      const result = parseComponentsConfig(
        dir,
        '{ "tailwind": { "css": "a.css" }, "aliases": { "ui": "#ui" } }',
        host(isFile),
      );
      return result.ok && result.config.resolved.ui;
    };
    expect(find(false)).toBe("src/ui.v2");
    expect(find(true)).toBeNull();
  });
});

describe("createImportResolver", () => {
  interface Maps {
    imports?: Record<string, unknown>;
    paths?: Record<string, string[]>;
  }
  const load = ({ imports, paths = {} }: Maps, moves?: string[][]) => {
    // With an `imports` field, Vite takes every "#" import from there.
    write("package.json", { imports });
    write("tsconfig.json", { compilerOptions: { paths } });
    return createImportResolver(
      dir,
      new Map(
        (moves ?? []).map(([from = "", to = ""]) => [
          join(dir, from),
          join(dir, to),
        ]),
      ),
    );
  };
  const BUTTON = "src/ui/button.tsx";
  const LEGACY = "src/legacy/button.tsx";
  const match = (maps: Maps, specifier: string, file = BUTTON) =>
    load(maps).match(specifier, join(dir, file), join(dir, "src/drafts"));

  beforeEach(() => {
    for (const file of [BUTTON, LEGACY, "src/ui/index.ts"]) write(file);
  });

  it.each<[ImportMatch, Record<string, unknown>]>([
    ["same", { "#ui/*": "./src/ui/*.tsx" }],
    ["same", { "#ui/*": "./src/ui/*.js" }],
    ["same", { "#*": "./src/*.tsx" }],
    ["same", { "#ui/*": { default: "./src/ui/*.tsx" } }],
    // TypeScript adds no extension, and looks for no other one.
    ["none", { "#ui/*": "./src/ui/*" }],
    ["none", { "#ui/*": "./src/ui/*.ts" }],
    ["none", { "#ui": "./src/ui" }],
    ["none", { "#ui": "./src/ui/index.ts" }],
    ["none", { "#ui": "./src/ui/index.ts", "#ui/*.js": "./src/ui/*.tsx" }],
    ["other", { "#ui/*": "./src/ui/*.tsx", "#ui/button": `./${LEGACY}` }],
    ["other", { "#ui": "./src/ui/index.ts", "#ui/button": `./${LEGACY}` }],
    // Vite finds the file, and TypeScript does not.
    ["other", { "#ui/button": "./src/legacy/button" }],
    // The file does not exist, but the entry names another one.
    ["other", { "#ui/button": "./src/gone/button.tsx" }],
    ["other", { "#ui/*": "@acme/ui/*" }],
    // Vite and TypeScript read different conditions.
    [
      "other",
      { "#ui/*": { types: "./src/legacy/*.tsx", default: "./src/ui/*.tsx" } },
    ],
    ["unknown", {}],
    ["unknown", { "#lib/*": "./src/lib/*.ts" }],
  ])("says %s for #ui/button with the imports %j", (expected, imports) => {
    expect(match({ imports }, "#ui/button")).toBe(expected);
  });

  it.each<[ImportMatch, string, Record<string, string[]>]>([
    ["same", "~/ui/button", { "~/*": ["./src/*"] }],
    ["same", "#ui/button", { "#*": ["./src/*"] }],
    ["same", "~/ui/button", { "~/*": ["./gone/*", "./src/*"] }],
    ["none", "@ui/button", { "@ui": ["./src/ui/index.ts"] }],
    [
      "other",
      "~/ui/button",
      { "~/*": ["./src/*"], "~/ui/button": [`./${LEGACY}`] },
    ],
    ["other", "~/ui/button", { "~/ui/*": ["./src/legacy/*", "./src/ui/*"] }],
    ["unknown", "@/ui/button", { "~/*": ["./src/*"] }],
  ])("says %s for %s with the paths %j", (expected, specifier, paths) => {
    expect(match({ paths }, specifier)).toBe(expected);
    const { resolvedModule } = ts.resolveModuleName(
      specifier,
      join(dir, "src/drafts/card.tsx"),
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        paths,
      },
      { ...ts.sys, getCurrentDirectory: () => dir },
    );
    const found = resolvedModule && resolve(resolvedModule.resolvedFileName);
    expect(found === join(dir, BUTTON)).toBe(expected === "same");
  });

  // Unlike in package.json, TypeScript finds the TSX file here, but Vite does not.
  it("says none for a path with the extension of another file", () => {
    const paths = { "~/ui/*": ["./src/ui/*.ts"] };
    expect(match({ paths }, "~/ui/button")).toBe("none");
  });

  it("compares the file of each import, and not the folder", () => {
    const imports = {
      "#ui/*": "./src/ui/*.tsx",
      "#hooks/*": "./src/hooks/*.ts",
    };
    for (const file of [
      "src/hooks/use-a.ts",
      "src/hooks/use-b.tsx",
      "src/ui/menu/item.tsx",
      "src/ui/button.stories.tsx",
      "src/ui/button.css",
      "src/ui/button.icon.ts",
    ])
      write(file);
    expect(match({ imports }, "#hooks/use-a", "src/hooks/use-a.ts")).toBe(
      "same",
    );
    expect(match({ imports }, "#hooks/use-b", "src/hooks/use-b.tsx")).toBe(
      "none",
    );
    expect(match({ imports }, "#ui/menu/item", "src/ui/menu/item.tsx")).toBe(
      "same",
    );
    for (const [name, file, expected] of [
      ["button.stories", "src/ui/button.stories.tsx", "same"],
      ["button.css", "src/ui/button.css", "none"],
      ["button.icon", "src/ui/button.icon.ts", "none"],
    ] as const)
      expect(match({ imports }, `#ui/${name}`, file)).toBe(expected);
    const paths = { "~/*": ["./src/*"] };
    expect(match({ paths }, "~/ui/button.css", "src/ui/button.css")).toBe(
      "same",
    );
  });

  it("reads the files as they are after a move", () => {
    const paths = { "~/ui/*": ["./src/drafts/*", "./src/ui/*"] };
    const imports = { "#ui/*": "./src/ui/*.tsx" };
    write("src/drafts/card.tsx");
    const move = ["src/drafts/card.tsx", "src/ui/card.tsx"];
    const file = join(dir, "src/ui/card.tsx");
    const from = join(dir, "src/new-folder");
    const after = load({ imports, paths }, [move]);
    expect(after.match("~/ui/card", file, from)).toBe("same");
    expect(after.match("#ui/card", file, from)).toBe("same");
    const before = load({ imports, paths });
    expect(before.match("~/ui/card", file, from)).toBe("other");
  });

  it("says where an entry leads, also without a file", () => {
    const resolver = load({
      imports: {
        "#ui/*": "./src/ui/*.tsx",
        "#ui/button": `./${LEGACY}`,
        "#shared/*": "@acme/ui/*",
      },
      paths: { "~/*": ["./src/*"] },
    });
    expect(resolver.resolve("#ui/button")).toBe(join(dir, LEGACY));
    expect(resolver.resolve("#ui/card")).toBe(join(dir, "src/ui/card.tsx"));
    expect(resolver.resolve("~/ui/card")).toBe(join(dir, "src/ui/card"));
    expect(resolver.resolve("#shared/card")).toBeNull();
    expect(resolver.resolve("react")).toBeUndefined();
  });
});

describe("version drift notices", () => {
  it("orders semver prereleases correctly (0.1.0-1 < 0.1.0-0a)", () => {
    expect(kitDriftNotice("0.1.0-1", "0.1.0-0a")).toContain("0.1.0-1");
    expect(kitDriftNotice("0.1.0-0a", "0.1.0-1")).toBeNull();
  });

  it("ignores kitVersion strings inside JSONC comments", () => {
    writeFileSync(
      join(dir, "design-kit.json"),
      `{\n  // "kitVersion": "0.0.1"\n  "kitVersion": "9.9.9"\n}\n`,
    );
    expect(readKitDriftNotice(dir)).toBeNull();
  });
});
