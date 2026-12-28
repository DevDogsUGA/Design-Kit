import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      "./storybook/next-link",
      "./storybook/next-navigation",
      "./storybook/review-frame",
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
