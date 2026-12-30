import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { satisfies } from "semver";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../../package.json";
import {
  CN_VERSION,
  STORYBOOK_PACKAGES,
  STORYBOOK_VERSION,
  storyRegistryUrl,
  TAG_BADGES_VERSION,
} from "../../src/core/upstream";
import { moduleSpecifiers } from "../../src/core/stories";
import {
  KIT_VERSION,
  kitDriftNotice,
  readKitDriftNotice,
} from "../../src/core/version";

const peers: Record<string, string> = pkg.peerDependencies;

describe("package.json", () => {
  it("marks every peer as optional", () => {
    expect(pkg.peerDependenciesMeta).toEqual(
      Object.fromEntries(
        Object.keys(peers).map((name) => [name, { optional: true }]),
      ),
    );
  });

  it("has no root export", () => {
    expect(Object.keys(pkg.exports)).toEqual([
      "./eslint",
      "./vitest",
      "./storybook",
      "./storybook/blocks",
      "./storybook/base",
      "./storybook/next-link",
      "./storybook/next-navigation",
      "./storybook/preset",
      "./prototype",
      "./design-review.schema.json",
      "./schema.json",
      "./package.json",
    ]);
  });

  it("leaves agentation for each app to install", () => {
    // 3.1.0 is the first version that annotates elements inside an iframe.
    expect(peers.agentation).toBe(">=3.1.0");
    expect(satisfies("3.0.0", peers.agentation!)).toBe(false);
    expect(satisfies("3.1.2", peers.agentation!)).toBe(true);
    expect(pkg.peerDependenciesMeta.agentation).toEqual({ optional: true });
    expect(pkg.dependencies).not.toHaveProperty("agentation");
    expect(pkg.devDependencies).not.toHaveProperty("agentation");
  });

  it("builds a file and types for every entry", () => {
    const source = readFileSync(
      join(import.meta.dirname, "../../tsdown.config.ts"),
      "utf8",
    );
    for (const entry of Object.values(pkg.exports)) {
      if (typeof entry === "string") continue;
      const name = entry.default.replace(/^\.\/dist\/(.+)\.js$/, "$1");
      expect(entry.types).toBe(`./dist/${name}.d.ts`);
      expect(source).toMatch(new RegExp(`^ +"?${name}"?: "src/`, "m"));
    }
  });

  it.each([
    ...STORYBOOK_PACKAGES.map((name) => [name, STORYBOOK_VERSION]),
    ["storybook-addon-tag-badges", TAG_BADGES_VERSION],
    ["cn", CN_VERSION],
  ] as [string, string][])(
    "accepts the pinned %s@%s as a peer",
    (name, version) => {
      expect(satisfies(version, peers[name]!)).toBe(true);
    },
  );
});

it("builds story URLs from the pinned commit", () => {
  expect(storyRegistryUrl("button")).toBe(
    "https://raw.githubusercontent.com/lloydrichards/shadcn-storybook-registry/6f021b67e3dcaa90290bbf5cc510c7d2d4d8f573/public/v4/radix/button-story.json",
  );
});

describe("kitDriftNotice", () => {
  it.each([
    ["0.1.0", "0.1.1"],
    ["0.9.0", "0.10.0"],
    ["0.1.0-dev.2", "0.1.0-dev.10"],
    ["0.1.0-dev.2", "0.1.0"],
  ])("reports that %s is behind %s", (recorded, installed) => {
    expect(kitDriftNotice(recorded, installed)).toContain(
      "npx --no -- design-kit update",
    );
    expect(kitDriftNotice(installed, recorded)).toBeNull();
  });

  it("says nothing for the installed version", () => {
    expect(kitDriftNotice(KIT_VERSION)).toBeNull();
  });
});

describe("readKitDriftNotice", () => {
  let dir: string;
  const record = (version: string) =>
    writeFileSync(
      join(dir, "design-kit.json"),
      `{ /* note */ "kitVersion": "${version}" }`,
    );

  beforeEach(() => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", undefined);
    dir = mkdtempSync(join(tmpdir(), "design-kit-version-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the recorded version", () => {
    record("0.0.1");
    expect(readKitDriftNotice(dir)).toBe(kitDriftNotice("0.0.1"));
    record(KIT_VERSION);
    expect(readKitDriftNotice(dir)).toBeNull();
  });

  it("returns null when the file is missing", () => {
    expect(readKitDriftNotice(dir)).toBeNull();
  });

  it("returns null when the check is turned off", () => {
    record("0.0.1");
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
    expect(readKitDriftNotice(dir)).toBeNull();
  });

  it("returns null in a browser", () => {
    record("0.0.1");
    vi.stubGlobal("process", undefined);
    expect(readKitDriftNotice(dir)).toBeNull();
  });
});

describe("the built types", () => {
  const dist = join(import.meta.dirname, "../../dist");
  const parse = (file: string) =>
    ts.createSourceFile(
      file,
      readFileSync(join(dist, file), "utf8"),
      ts.ScriptTarget.Latest,
    );

  /** The bundler adds `$1` to a name that the file has already. */
  const plain = (name: string | undefined) => name?.replace(/\$\d+$/, "");

  /** What each shared file exports: the short name, and the name of the type. */
  const exportsOf = (file: string) =>
    new Map(
      parse(file).statements.flatMap((statement) =>
        ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
          ? statement.exportClause.elements.map(
              ({ name, propertyName }) =>
                [name.text, (propertyName ?? name).text] as const,
            )
          : [],
      ),
    );

  // Two builds once wrote the same shared file. Then `colorSchemes` of the
  // Storybook preview had the type of a contrast row.
  it("import the types that they name from each shared file", () => {
    const imported = readdirSync(dist)
      .filter((file) => file.endsWith(".d.ts"))
      .flatMap((file) =>
        parse(file).statements.flatMap((statement) => {
          if (
            !ts.isImportDeclaration(statement) ||
            !ts.isStringLiteral(statement.moduleSpecifier) ||
            !statement.moduleSpecifier.text.startsWith("./")
          )
            return [];
          const names = statement.importClause?.namedBindings;
          if (!names || !ts.isNamedImports(names)) return [];
          const from = statement.moduleSpecifier.text.replace(
            /^\.\/(.+)\.js$/,
            "$1.d.ts",
          );
          // The other files are package entries, which keep their full names.
          if (!/-[0-9a-f]{8}\.d\.ts$/.test(from)) return [];
          const shared = exportsOf(from);
          return names.elements.map(({ name, propertyName }) => ({
            file,
            from,
            wants: plain(name.text),
            gets: plain(shared.get((propertyName ?? name).text)),
          }));
        }),
      );
    expect(imported.length).toBeGreaterThan(0);
    expect(imported.filter(({ wants, gets }) => wants !== gets)).toEqual([]);
  });
});

it("keeps framework plugins out of both built gate commands", () => {
  const dist = join(import.meta.dirname, "../../dist");
  const pathsIn = (text: string) =>
    moduleSpecifiers(text, "chunk.js")
      .map(({ text: path }) => path)
      .filter((path) => /^\.\.?\/.*\.js$/.test(path));
  const cli = readFileSync(join(dist, "cli.js"), "utf8");
  const commands = pathsIn(cli).filter((path) =>
    /^\.\/(?:cli\/|node-)?gate(?:-|\.js)/.test(path),
  );
  expect(commands).toHaveLength(2);
  const pending = new Set(commands.map((path) => join(dist, path)));
  for (const file of pending) {
    const text = readFileSync(file, "utf8");
    expect(
      /storybook\.vinext-filter|\b(?:vitePlugin|vinextPlugin)\b/.test(text),
      file,
    ).toBe(false);
    for (const path of pathsIn(text)) pending.add(join(dirname(file), path));
  }
});

describe("the built /storybook/base entry", () => {
  it("loads in an app without React and without a framework of Storybook", () => {
    const app = mkdtempSync(join(tmpdir(), "design-kit-no-react-"));
    try {
      const root = join(import.meta.dirname, "../..");
      const modules = join(app, "node_modules");
      const kit = join(modules, "@devdogsuga/design-kit");
      cpSync(join(root, "dist"), join(kit, "dist"), { recursive: true });
      cpSync(join(root, "package.json"), join(kit, "package.json"));
      for (const name of ["jsonc-parser", "postcss", "semver", "storybook"])
        symlinkSync(
          realpathSync(join(root, "node_modules", name)),
          join(modules, name),
          "junction",
        );
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import * as base from "@devdogsuga/design-kit/storybook/base";
const isMissing = (name) => import(name).then(() => false, ({ code }) => code === "ERR_MODULE_NOT_FOUND");
const { addons } = base.createStorybookMain({ framework: "@storybook/html-vite" });
console.log(JSON.stringify({
  missing: [await isMissing("react"), await isMissing("@storybook/react-vite"), await isMissing("@devdogsuga/design-kit/storybook")],
  names: Object.keys(base).sort(),
  last: addons.at(-1),
  tags: base.createStorybookPreview({ colorSchemes: ["dark"] }).tags,
}));`,
        ],
        // pnpm sets NODE_PATH, which could find React in this repository.
        { cwd: app, encoding: "utf8", env: { ...process.env, NODE_PATH: "" } },
      );
      expect(stderr).toBe("");
      expect(status).toBe(0);
      expect(JSON.parse(stdout)).toEqual({
        missing: [true, true, true],
        names: [
          "createStorybookMain",
          "createStorybookPreview",
          "mountHtmlPage",
          "registerTagBadges",
          "tagBadgeConfig",
        ],
        last: "@devdogsuga/design-kit/storybook/preset",
        tags: ["autodocs"],
      });
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});

it("loads the built blocks and registers badges with no React runtime or declarations", () => {
  const app = mkdtempSync(join(tmpdir(), "design-kit-react-free-"));
  try {
    const root = join(import.meta.dirname, "../..");
    const modules = join(app, "node_modules");
    const kit = join(modules, "@devdogsuga/design-kit");
    cpSync(join(root, "dist"), join(kit, "dist"), { recursive: true });
    cpSync(join(root, "package.json"), join(kit, "package.json"));
    for (const name of ["culori", "postcss", "jsonc-parser", "semver", "vite"])
      symlinkSync(
        realpathSync(join(root, "node_modules", name)),
        join(modules, name),
        "junction",
      );
    mkdirSync(join(modules, "@types"));
    symlinkSync(
      realpathSync(join(root, "node_modules/@types/node")),
      join(modules, "@types/node"),
      "junction",
    );
    const storybook = join(modules, "storybook");
    mkdirSync(storybook);
    writeFileSync(
      join(storybook, "package.json"),
      JSON.stringify({
        name: "storybook",
        type: "module",
        exports: {
          "./manager-api": "./manager.js",
          "./theming/create": "./theming.js",
        },
      }),
    );
    writeFileSync(
      join(storybook, "manager.js"),
      `
export const addons = { setConfig(config) { console.log(JSON.stringify(config.tagBadges.map(({ tags }) => tags))); } };
`,
    );
    const resolve = createRequire(join(root, "package.json")).resolve;
    writeFileSync(
      join(storybook, "theming.js"),
      `export * from ${JSON.stringify(pathToFileURL(resolve("storybook/theming/create")).href)};\n`,
    );
    const script = `
import { registerTagBadges, tagBadgeConfig } from "@devdogsuga/design-kit/storybook/base";
import { ScaleSpecimens, ContrastMatrix } from "@devdogsuga/design-kit/storybook/blocks";
registerTagBadges();
if (!ScaleSpecimens({ css: ":root { --text-md: 1rem }" }) ||
    !ContrastMatrix({ css: ":root { --ink: black }", pairs: [] }) ||
    tagBadgeConfig.length !== 3) throw new Error("Expected docs blocks and badges");
`;
    const runtime = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      {
        cwd: app,
        encoding: "utf8",
        env: { ...process.env, NODE_PATH: "" },
      },
    );
    const file = join(app, "main.mts");
    writeFileSync(file, script);
    const program = ts.createProgram([file], {
      ...{
        module: ts.ModuleKind.NodeNext,
        target: ts.ScriptTarget.ES2023,
        noEmit: true,
        strict: true,
        types: ["node"],
        typeRoots: [join(modules, "@types")],
      },
    });
    expect(
      ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        ),
    ).toEqual([]);
    expect(runtime.stderr).toBe("");
    expect(runtime.status).toBe(0);
    expect(JSON.parse(runtime.stdout)).toEqual([
      "open",
      "proposed",
      "agreed",
      "new",
      ["alpha", "beta", "rc", "experimental"],
      "deprecated",
      "outdated",
      "danger",
      ["code-only"],
      [{ prefix: "v" }, { prefix: "version" }],
    ]);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

describe("optional agentation bundling", () => {
  it("bundles storybook and prototype entries with esbuild when agentation is absent", async () => {
    const repoRoot = join(import.meta.dirname, "../..");
    const req = createRequire(join(repoRoot, "package.json"));
    const viteReq = createRequire(req.resolve("vite"));
    const esbuildPath = viteReq.resolve("esbuild");
    const { build } = (await import(pathToFileURL(esbuildPath).href)) as {
      build: (options: Record<string, unknown>) => Promise<{
        outputFiles: { text: string }[];
      }>;
    };

    const isolated = mkdtempSync(join(tmpdir(), "design-kit-esbuild-"));
    try {
      cpSync(join(repoRoot, "dist"), join(isolated, "dist"), {
        recursive: true,
      });
      const external = [
        ...Object.keys(pkg.dependencies),
        ...Object.keys(pkg.peerDependencies).filter(
          (name) => name !== "agentation",
        ),
        "react/*",
        "react-dom/*",
        "@storybook/*",
        "storybook/*",
        "storybook-addon-tag-badges/*",
        "culori/*",
      ];

      for (const file of [
        "storybook.js",
        "storybook-agentation.js",
        "prototype.js",
      ]) {
        const result = await build({
          entryPoints: [join(isolated, "dist", file)],
          bundle: true,
          write: false,
          format: "esm",
          external,
        });
        expect(result.outputFiles[0]?.text).toContain('import("agentation")');
        expect(result.outputFiles[0]?.text).toContain(".catch(");
      }
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });
});
