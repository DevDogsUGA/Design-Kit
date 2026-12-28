import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import {
  detectFramework,
  detectPackageManager,
  findGitRoot,
  findImportedFile,
  findMissingAliases,
  readComponentsConfig,
  resolveProjectPaths,
  resolveTsconfigAlias,
} from "../../src/core/paths";
import { toPosixPath } from "../../src/core/stories";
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
    [{ devDependencies: { vite: "8.4.4" } }, "vite"],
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
