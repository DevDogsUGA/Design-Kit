import { spawnSync } from "node:child_process";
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
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { check } from "prettier";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyResult,
  renderManagedTemplates,
  type RunCommandFn,
  runDoctor,
  sha256,
} from "../../src/cli/doctor";
import { runCli } from "../../src/cli/index";
import {
  type InitDeps,
  type InitOptions,
  ProjectFiles,
  runInit,
} from "../../src/cli/init";
import { runSkill } from "../../src/cli/skill";
import { runUpdate } from "../../src/cli/update";
import type { ShadcnBase } from "../../src/core/bases";
import type { AddOptions, CommandResult } from "../../src/core/cli-types";
import {
  type ColorScheme,
  DEFAULT_STARTER_COMPONENTS,
  readDesignKitConfig,
  writeDesignKitConfig,
} from "../../src/core/config";
import { PromptCancelledError } from "../../src/core/notifier";
import { KIT_VERSION } from "../../src/core/version";
import { readThemeSwitch } from "../../src/review/site-theme";
import {
  withRunner,
  writeFiles,
  YARN_BERRY_LOCKFILE,
} from "../unit/package-managers";

const prompts = vi.hoisted(() => ({
  confirm: vi.fn(async () => false),
  multiselect: vi.fn(),
}));
vi.mock("@clack/prompts", () => prompts);

const root = fileURLToPath(new URL("../..", import.meta.url));

let app: string;

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-init-")));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(app, { recursive: true, force: true });
});

const read = (path: string) => readFileSync(join(app, path), "utf8");
const exists = (path: string) => existsSync(join(app, path));
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const writeJson = (path: string, value: unknown) =>
  write(path, `${JSON.stringify(value, null, 2)}\n`);

interface PackageJson {
  scripts: Record<string, string>;
  imports: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}
const readPackage = () => JSON.parse(read("package.json")) as PackageJson;

/** Every file below the app, with its content. */
const snapshot = () =>
  Object.fromEntries(
    readdirSync(app, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [
        file.slice(app.length + 1).replaceAll("\\", "/"),
        readFileSync(file, "utf8"),
      ]),
  );

const DARK_CSS =
  ":root { --background: #fff; --foreground: #111; --border: #ddd; }\n.dark { --background: #111; --foreground: #fff; --border: #333; }\n";
const CUSTOM_CSS =
  "@theme {\n  --text-sm: 0.8rem;\n  --text-section: 2rem;\n  --text-section--line-height: 1.1;\n}\n:root { --background: #111; --foreground: #fff; }\n";

/** Loads Tailwind CSS and holds no design. */
const BARE_CSS =
  '@import "tailwindcss";\n@import "tw-animate-css";\n@source "../";\n@custom-variant dark (&:is(.dark *));\n@layer theme, base;\n';

/** A project like the ones that the specification names. */
function writeProject(
  changes: {
    css?: string;
    theme?: string;
    ui?: string;
    packageJson?: Record<string, unknown>;
  } = {},
): void {
  const { css = DARK_CSS, theme = "src/styles/app.css", ui } = changes;
  writeJson("package.json", {
    name: "site",
    packageManager: "pnpm@12.21.0",
    scripts: { test: "vitest run" },
    devDependencies: {
      ...{ tailwindcss: "4.3.0", vite: "8.4.4", vitest: "5.1.2" },
    },
    ...changes.packageJson,
  });
  writeJson("components.json", {
    style: "new-york",
    tailwind: { css: theme },
    aliases: {
      components: "~/components",
      ui: ui ?? "~/components/ui",
      utils: "~/lib/cn",
      hooks: "~/hooks",
    },
  });
  write(
    "tsconfig.json",
    '{\n  "compilerOptions": {\n    // Keep this comment.\n    "paths": { "~/*": ["./src/*"] }\n  }\n}\n',
  );
  write(
    "vite.config.ts",
    `import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    react(), // Keep this comment.
  ],
  resolve: {
    alias: { "~": resolve(import.meta.dirname, "src") },
  },
});
`,
  );
  write(
    "vitest.config.ts",
    `import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/**/*.test.ts"] },
});
`,
  );
  write(
    "eslint.config.mjs",
    `import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores(["dist"]),
  // Keep this comment.
]);
`,
  );
  write(".gitignore", "node_modules");
  write(resolve(app, theme).slice(app.length + 1), css);
}

/** Changes package.json the way a package manager does. */
const createRun = () =>
  vi.fn<RunCommandFn>(async (_command, args) => {
    if (args[0] === "add" || args[0] === "install") {
      const manifest = readPackage();
      const field = args.some((arg) => /^--(save-)?dev$/.test(arg))
        ? "devDependencies"
        : "dependencies";
      for (const spec of args.slice(1).filter((arg) => !arg.startsWith("--"))) {
        const at = spec.indexOf("@", 1);
        manifest[field] ??= {};
        manifest[field][at === -1 ? spec : spec.slice(0, at)] =
          at === -1 ? "1.0.0" : spec.slice(at + 1);
      }
      writeJson("package.json", manifest);
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });

const init = (
  options: Partial<InitOptions> = {},
  deps: InitDeps = {},
): ReturnType<typeof runInit> =>
  runInit(
    {
      cwd: app,
      yes: true,
      json: false,
      dryRun: false,
      components: "none",
      install: true,
      skills: true,
      ...options,
    },
    { run: createRun(), ...deps },
  );

const installedPackages = (run: ReturnType<typeof createRun>) =>
  run.mock.calls.flatMap(([, args]) =>
    args[0] === "add" ? args.filter((arg) => !arg.startsWith("--")) : [],
  );

describe("generated files", () => {
  it("sets up a theme with dark mode", async () => {
    writeProject();
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({ ok: true, exitCode: 0, command: "init" });

    expect(readDesignKitConfig(app)).toMatchObject({
      schemaVersion: 1,
      kitVersion: KIT_VERSION,
      framework: "vite",
      colorSchemes: ["light", "dark"],
      paths: {
        draft: "src/components/ui-draft",
        ui: "src/components/ui",
        components: "src/components",
        routes: "src/routes",
        hooks: "src/hooks",
        theme: "src/styles/app.css",
        foundations: "src/design",
      },
    });
    expect(read(".storybook/main.ts")).toContain("{ hasDarkMode: true }");
    expect(read(".storybook/preview.ts")).toBe(
      readFileSync(join(root, "templates/storybook/preview.ts"), "utf8"),
    );
    expect(read(".storybook/manager.ts")).toContain("registerTagBadges()");
    expect(read("src/design/Foundations.mdx")).toContain(
      'import css from "../styles/app.css?raw";',
    );
    expect(read("src/design/design-kit.test.ts")).toContain(
      'cssFiles: ["src/styles/app.css"]',
    );
    expect(read(".gitignore")).toBe(
      "node_modules\nstorybook-static\n.design-kit\n",
    );
    expect(installedPackages(run)).toContain("@storybook/addon-themes@11.0.7");
  });

  it("leaves @storybook/addon-themes out of a single theme", async () => {
    writeProject({ css: ":root { --background: #111; }\n" });
    const run = createRun();
    await init({}, { run });
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["light"]);
    expect(read(".storybook/main.ts")).toContain("{ hasDarkMode: false }");
    expect(read(".storybook/preview.ts")).toBe(
      `import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";

import "../src/styles/app.css";

export default createStorybookPreview();
`,
    );
    const packages = installedPackages(run);
    expect(packages).toContain("storybook@11.0.7");
    expect(packages.join()).not.toContain("addon-themes");
  });

  it("writes theme paths relative to each file", async () => {
    // The theme sits outside the app, as in a monorepo.
    const repository = app;
    app = join(repository, "apps", "site");
    writeProject({ theme: "src/theme.css" });
    const components = parse(read("components.json")) as {
      tailwind: { css: string };
    };
    components.tailwind.css = "../../packages/theme/theme.css";
    writeJson("components.json", components);
    mkdirSync(join(repository, "packages", "theme"), { recursive: true });
    writeFileSync(join(repository, "packages/theme/theme.css"), DARK_CSS);

    await init();
    expect(read(".storybook/preview.ts")).toContain(
      'import "../../../packages/theme/theme.css";',
    );
    expect(read("src/design/Foundations.mdx")).toContain(
      '"../../../../packages/theme/theme.css?raw"',
    );
    expect(read("src/design/design-kit.test.ts")).toContain(
      '["../../packages/theme/theme.css"]',
    );
    app = repository;
  });

  it("uses src/ui and src/app in a vinext project", async () => {
    writeProject({
      ui: "~/ui",
      packageJson: { dependencies: { vinext: "1.4.9" } },
    });
    await init();
    expect(readDesignKitConfig(app)).toMatchObject({
      framework: "vinext",
      paths: {
        ui: "src/ui",
        draft: "src/components/ui-draft",
        routes: "src/app",
      },
    });
    expect(exists("src/ui/.gitkeep")).toBe(true);
  });

  it("lists story folders outside src", async () => {
    writeProject({ ui: "@/ui" });
    write(
      "tsconfig.json",
      '{ "compilerOptions": { "paths": { "~/*": ["./src/*"], "@/*": ["./lib/*"] } } }\n',
    );
    await init();
    expect(read(".storybook/main.ts")).toBe(
      `import { createStorybookMain } from "@devdogsuga/design-kit/storybook";

export default createStorybookMain({
  hasDarkMode: true,
  stories: [
    "../src/**/*.mdx",
    "../src/**/*.stories.@(ts|tsx)",
    "../lib/ui/**/*.mdx",
    "../lib/ui/**/*.stories.@(ts|tsx)",
  ],
});
`,
    );
  });

  describe("--disable-telemetry", () => {
    const telemetryMain = `import { createStorybookMain } from "@devdogsuga/design-kit/storybook";

export default createStorybookMain({
  hasDarkMode: true,
  disableTelemetry: true,
});
`;

    it("records the setting and turns off telemetry in main.ts", async () => {
      writeProject();
      const result = await init({ disableTelemetry: true });
      expect(result.exitCode).toBe(0);
      expect(readDesignKitConfig(app).disableTelemetry).toBe(true);
      expect(read(".storybook/main.ts")).toBe(telemetryMain);
      expect(await check(telemetryMain, { filepath: "main.ts" })).toBe(true);
      expect(readDesignKitConfig(app).templateHashes).toMatchObject({
        ".storybook/main.ts": sha256(telemetryMain),
      });
      const ids = result.diagnostics.map(({ id }) => id);
      expect(ids).not.toContain("kit.update-available");
    });

    it("keeps the setting in a run without the flag", async () => {
      writeProject();
      await init({ disableTelemetry: true });
      const before = snapshot();
      const result = await init();
      expect(snapshot()).toEqual(before);
      expect(result).toMatchObject({ created: [], updated: [], skipped: [] });
    });

    it("leaves the key out without the flag", async () => {
      writeProject();
      await init();
      expect(read("design-kit.json")).not.toContain("disableTelemetry");
      expect(read(".storybook/main.ts")).not.toContain("disableTelemetry");
    });

    it("adds the option beside the story folders outside src", async () => {
      writeProject({ ui: "@/ui" });
      write(
        "tsconfig.json",
        '{ "compilerOptions": { "paths": { "~/*": ["./src/*"], "@/*": ["./lib/*"] } } }\n',
      );
      await init({ disableTelemetry: true });
      const main = read(".storybook/main.ts");
      expect(main).toBe(
        `import { createStorybookMain } from "@devdogsuga/design-kit/storybook";

export default createStorybookMain({
  hasDarkMode: true,
  disableTelemetry: true,
  stories: [
    "../src/**/*.mdx",
    "../src/**/*.stories.@(ts|tsx)",
    "../lib/ui/**/*.mdx",
    "../lib/ui/**/*.stories.@(ts|tsx)",
  ],
});
`,
      );
      expect(await check(main, { filepath: "main.ts" })).toBe(true);
    });

    it("leaves an existing main.ts for update to change", async () => {
      writeProject();
      await init();
      const result = await init({ disableTelemetry: true });
      expect(readDesignKitConfig(app).disableTelemetry).toBe(true);
      expect(result.skipped).toEqual([
        { path: ".storybook/main.ts", reason: "outdated" },
      ]);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          id: "kit.update-available",
          file: ".storybook/main.ts",
        }),
      );
    });
  });

  describe("a theme that imports other CSS files", () => {
    const LIGHT_ONLY = ":root { --background: #fff; --foreground: #111; }\n";
    const DARK_PALETTE = ".dark { --background: #111; --foreground: #fff; }\n";

    it("keeps the template for a theme that imports only Tailwind", async () => {
      writeProject({
        css: `@import "tailwindcss";\n@import "tw-animate-css";\n${DARK_CSS}`,
      });
      await init();
      const template = readFileSync(
        join(root, "templates/Foundations.mdx"),
        "utf8",
      );
      expect(read("src/design/Foundations.mdx")).toBe(template);
    });

    it("imports each file and finds .dark in an imported file", async () => {
      writeProject({
        css: `@import "tailwindcss";\n@import "./palette.css";\n${LIGHT_ONLY}`,
      });
      write("src/styles/palette.css", DARK_PALETTE);
      await init();
      expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
      const foundations = read("src/design/Foundations.mdx");
      expect(foundations)
        .toContain(`import themeCss0 from "../styles/palette.css?raw";
import themeCss1 from "../styles/app.css?raw";
import { contrastPairs, disallowedPairs } from "./contrast";

export const css = [themeCss0, themeCss1];
`);
      expect(foundations).not.toContain("import css from");
      expect(foundations.match(/css=\{css\}/g)).toHaveLength(2);
      expect(await check(foundations, { filepath: "Foundations.mdx" })).toBe(
        true,
      );
      // The contrast pairs see the tokens in both files.
      expect(read("src/design/contrast.ts")).toContain('use: "Page text"');
    });

    it("uses the package path for a CSS file from a package", async () => {
      writeProject({
        css: `@import "@acme/brand/palette.css";\n@import "./local.css";\n${LIGHT_ONLY}`,
      });
      writeJson("node_modules/@acme/brand/package.json", {
        name: "@acme/brand",
        version: "1.0.0",
      });
      write("node_modules/@acme/brand/palette.css", DARK_PALETTE);
      write("src/styles/local.css", ":root { --border: #ddd; }\n");
      await init();
      const foundations = read("src/design/Foundations.mdx");
      expect(foundations).toContain(
        'import themeCss0 from "@acme/brand/palette.css?raw";\nimport themeCss1 from "../styles/local.css?raw";\nimport themeCss2 from "../styles/app.css?raw";\n',
      );
      expect(foundations).toContain(
        "export const css = [themeCss0, themeCss1, themeCss2];",
      );
      expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
    });

    it.each([
      ["no copy at the top", false],
      ["a different copy at the top", true],
    ])(
      "uses a relative path for a package that only a package installs, with %s",
      async (_, decoy) => {
        writeProject({
          css: `@import "@acme/brand/palette.css";\n${LIGHT_ONLY}`,
        });
        writeJson("node_modules/@acme/brand/package.json", {
          name: "@acme/brand",
          version: "1.0.0",
        });
        write(
          "node_modules/@acme/brand/palette.css",
          `@import "palette/b.css";\n${DARK_PALETTE}`,
        );
        writeJson(
          "node_modules/@acme/brand/node_modules/palette/package.json",
          {
            name: "palette",
            version: "2.0.0",
          },
        );
        write(
          "node_modules/@acme/brand/node_modules/palette/b.css",
          ":root { --border: #ddd; }\n",
        );
        if (decoy) {
          writeJson("node_modules/palette/package.json", {
            name: "palette",
            version: "1.0.0",
          });
          write("node_modules/palette/b.css", ":root { --border: #000; }\n");
        }
        await init();
        const foundations = read("src/design/Foundations.mdx");
        expect(foundations).toContain(
          'import themeCss0 from "../../node_modules/@acme/brand/node_modules/palette/b.css?raw";\nimport themeCss1 from "@acme/brand/palette.css?raw";\nimport themeCss2 from "../styles/app.css?raw";\n',
        );
        expect(foundations).toContain(
          "export const css = [themeCss0, themeCss1, themeCss2];",
        );
      },
    );

    it("imports a repeated file once and lists it at each place in the cascade", async () => {
      writeProject({
        css: `@import "./a.css";\n@import "./b.css";\n@import "./a.css";\n${LIGHT_ONLY}`,
      });
      write("src/styles/a.css", ":root { --border: #ddd; }\n");
      write("src/styles/b.css", DARK_PALETTE);
      await init();
      const foundations = read("src/design/Foundations.mdx");
      expect(foundations).toContain(
        'import themeCss0 from "../styles/a.css?raw";\nimport themeCss1 from "../styles/b.css?raw";\nimport themeCss2 from "../styles/app.css?raw";\nimport { contrastPairs, disallowedPairs } from "./contrast";\n\nexport const css = [themeCss0, themeCss1, themeCss0, themeCss2];\n',
      );
      expect(
        foundations.match(/from "\.\.\/styles\/a\.css\?raw"/g),
      ).toHaveLength(1);
      expect(await check(foundations, { filepath: "Foundations.mdx" })).toBe(
        true,
      );
    });

    it("builds cn tables for custom names in an imported file", async () => {
      writeProject({ css: `@import "./type.css";\n${LIGHT_ONLY}` });
      write("src/styles/type.css", "@theme {\n  --text-section: 2rem;\n}\n");
      await init();
      expect(read("src/lib/cn.ts")).toContain("createCn(tables)");
    });
  });

  it("lists only contrast pairs whose tokens exist", async () => {
    writeProject();
    await init();
    const contrast = read("src/design/contrast.ts");
    expect(contrast.match(/foreground: "/g)).toHaveLength(2);
    expect(contrast).toContain('use: "Page text"');
    expect(contrast).toContain("disallowedPairs: DisallowedPair[] = [\n");
  });

  describe("init.contrast-exports-missing", () => {
    const find = (result: CommandResult) =>
      result.diagnostics.filter(
        ({ id }) => id === "init.contrast-exports-missing",
      );
    const file = "src/design/contrast.ts";

    it.each([
      ["export const pairs = [];\n", ["contrastPairs", "disallowedPairs"]],
      ["export const contrastPairs = [];\n", ["disallowedPairs"]],
      [
        "const contrastPairs = [];\nexport const disallowedPairs = [];\n// export { contrastPairs };\n",
        ["contrastPairs"],
      ],
      [
        'export * from "./pairs";\nexport const contrastPairs = [];\n',
        ["disallowedPairs"],
      ],
      [
        "export const { contrastPairs: pairs, disallowedPairs } = all;\n",
        ["contrastPairs"],
      ],
    ])("names what %j lacks", async (text, missing) => {
      writeProject();
      write(file, text);
      write("src/design/pairs.ts", "export const other = [];\n");
      const result = await init();
      expect(read(file)).toBe(text);
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      const [diagnostic, ...rest] = find(result);
      expect(rest).toEqual([]);
      expect(diagnostic).toMatchObject({ severity: "warning", file });
      expect(diagnostic!.message).toContain(
        `does not export ${missing.join(" and ")}.`,
      );
      expect(result.nextSteps).toContainEqual(
        expect.stringContaining(`Export ${missing.join(" and ")} from ${file}`),
      );

      // The suggested code must satisfy the check.
      write(file, `${text}${diagnostic!.fix}\n`);
      expect(find(await init())).toEqual([]);
    });

    it.each([
      "export const contrastPairs = [], disallowedPairs = [];\n",
      "const a = [];\nexport { a as contrastPairs, a as disallowedPairs };\n",
      'import { all } from "./pairs";\nexport const { contrastPairs, disallowedPairs } = all;\n',
      "export const { a: contrastPairs, b: [disallowedPairs] = [] } = all;\n",
      'export { contrastPairs, disallowedPairs } from "./pairs";\n',
      'export * from "./pairs";\n',
      'export * from "~/design/pairs";\n',
      // A package may export the names, and init does not read packages.
      'export * from "@acme/contrast";\n',
    ])("accepts %j", async (text) => {
      writeProject();
      write(file, text);
      write(
        "src/design/pairs.ts",
        'export * from "./contrast";\nexport const contrastPairs = [];\nexport const disallowedPairs = [];\n',
      );
      expect(find(await init())).toEqual([]);
    });

    it("accepts other names when someone edited the test", async () => {
      writeProject();
      write(file, "export const pairs = [];\n");
      write(
        "src/design/design-kit.test.ts",
        'import { pairs } from "./contrast";\n',
      );
      expect(find(await init())).toEqual([]);
    });

    it.each([
      'import type { contrastPairs } from "./pairs";\nexport { contrastPairs };\n',
      'import { type contrastPairs } from "./pairs";\nexport { contrastPairs };\n',
    ])("rejects the type in %j", async (text) => {
      writeProject();
      write(file, `${text}export const disallowedPairs = [];\n`);
      expect(find(await init())[0]!.message).toContain(
        "does not export contrastPairs.",
      );
    });

    it.each<[string, string, string[]]>([
      [
        "an alias with the required name",
        'import { pairs as contrastPairs } from "./contrast";\n',
        [],
      ],
      [
        "a local variable with the required name",
        'import { pairs } from "./contrast";\nconst contrastPairs = pairs;\n',
        [],
      ],
      [
        "the same name from another module",
        'import { pairs } from "./contrast";\nimport { contrastPairs } from "./other";\n',
        [],
      ],
      [
        "a required name with an alias",
        'import { contrastPairs as pairs } from "~/design/contrast.ts";\n',
        ["contrastPairs"],
      ],
      [
        "a namespace",
        'import * as contrast from "./contrast";\nconst pairs = contrast.contrastPairs;\n',
        ["contrastPairs"],
      ],
    ])("reads %s in the test file", async (_, test, missing) => {
      writeProject();
      write(file, "export const pairs = [];\n");
      write("src/design/design-kit.test.ts", test);
      const found = find(await init());
      expect(found).toHaveLength(missing.length);
      for (const name of missing) {
        expect(found[0]!.message).toContain(`does not export ${name}.`);
      }
    });

    it("does not check the file that init creates", async () => {
      writeProject();
      expect(find(await init())).toEqual([]);
    });
  });

  it("keeps a split Foundations page", async () => {
    writeProject();
    write("src/design/Foundations.color.mdx", "# Color\n");
    await init();
    expect(exists("src/design/Foundations.mdx")).toBe(false);
  });

  it("writes .gitkeep only in an empty component folder", async () => {
    writeProject();
    write("src/components/ui/button.tsx", "");
    await init();
    expect(exists("src/components/ui/.gitkeep")).toBe(false);
    expect(read("src/components/ui-draft/.gitkeep")).toBe("");
  });

  it("records components without a story, and only once", async () => {
    writeProject();
    for (const file of [
      "tabs.tsx",
      "button.tsx",
      "card.tsx",
      "card.stories.tsx",
      "card.test.tsx",
      "dialog.tsx",
      "dialog.stories.ts",
      "index.ts",
    ]) {
      write(`src/components/ui/${file}`, "");
    }
    await init();
    const exclude = [
      "src/components/ui/button.tsx",
      "src/components/ui/tabs.tsx",
    ];
    expect(readDesignKitConfig(app).storyCoverage).toEqual({ exclude });

    write("src/components/ui/new.tsx", "");
    await init();
    expect(readDesignKitConfig(app).storyCoverage).toEqual({ exclude });
  });
});

describe("color schemes", () => {
  const LIGHT_CSS = ":root { --background: #fff; }\n";
  const terminal = { env: {}, stdinIsTTY: true, stdoutIsTTY: true };
  const preview = (argument: string) =>
    `import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";

import "../src/styles/app.css";

export default createStorybookPreview(${argument});
`;

  it.each<[ColorScheme[], string, string]>([
    [["dark"], '{ colorSchemes: ["dark"] }', '{ colorSchemes: ["dark"] }'],
    [["light"], "{ hasDarkMode: false }", ""],
  ])(
    "leaves @storybook/addon-themes out for %j, even with a .dark rule",
    async (colorSchemes, mainArgument, previewArgument) => {
      writeProject({ css: DARK_CSS });
      const run = createRun();
      await init({ colorSchemes }, { run });
      expect(readDesignKitConfig(app).colorSchemes).toEqual(colorSchemes);
      expect(read(".storybook/main.ts")).toContain(
        `createStorybookMain(${mainArgument})`,
      );
      expect(read(".storybook/preview.ts")).toBe(preview(previewArgument));
      expect(installedPackages(run)).toContain("storybook@11.0.7");
      expect(installedPackages(run).join()).not.toContain("addon-themes");
      for (const file of [".storybook/main.ts", ".storybook/preview.ts"]) {
        expect(await check(read(file), { filepath: file })).toBe(true);
      }
    },
  );

  it("sets up the switcher for both, even without a .dark rule", async () => {
    writeProject({ css: LIGHT_CSS });
    const run = createRun();
    await init({ colorSchemes: ["dark", "light"] }, { run });
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
    expect(read(".storybook/main.ts")).toContain("{ hasDarkMode: true }");
    expect(read(".storybook/preview.ts")).toBe(
      readFileSync(join(root, "templates/storybook/preview.ts"), "utf8"),
    );
    expect(installedPackages(run)).toContain("@storybook/addon-themes@11.0.7");
  });

  it("keeps story folders outside src for a dark-only app", async () => {
    writeProject({ ui: "@/ui" });
    write(
      "tsconfig.json",
      '{ "compilerOptions": { "paths": { "~/*": ["./src/*"], "@/*": ["./lib/*"] } } }\n',
    );
    await init({ colorSchemes: ["dark"] });
    const main = read(".storybook/main.ts");
    expect(main).toContain('{\n  colorSchemes: ["dark"],\n  stories: [\n');
    expect(main).toContain('"../lib/ui/**/*.mdx"');
  });

  it("keeps the recorded schemes in a second run", async () => {
    writeProject({ css: DARK_CSS });
    await init({ colorSchemes: ["dark"] });
    const before = snapshot();
    const run = createRun();
    const result = await init({}, { run });
    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({ created: [], updated: [], skipped: [] });
    expect(installedPackages(run)).toEqual([]);
  });

  it("adds the schemes to a config from 0.1.0 and keeps its files", async () => {
    writeProject({ css: DARK_CSS });
    await init();
    const { colorSchemes, ...config } = readDesignKitConfig(app);
    writeJson("design-kit.json", config);
    const result = await init();
    expect(result).toMatchObject({
      created: [],
      updated: ["design-kit.json"],
      skipped: [],
    });
    expect(readDesignKitConfig(app)).toEqual({ ...config, colorSchemes });
    expect(
      await check(read("design-kit.json"), { filepath: "design-kit.json" }),
    ).toBe(true);
  });

  it.each<[ColorScheme[], number]>([
    [["dark"], 1],
    [["light", "dark"], 2],
    [["light", "dark"], 4],
  ])(
    "writes design-kit.json as Prettier does with %j and %i excluded components",
    async (colorSchemes, count) => {
      writeProject();
      for (const name of ["a", "b", "c", "d"].slice(0, count)) {
        write(`src/components/ui/${name}.tsx`, "export const X = 1;\n");
      }
      await init({ colorSchemes });
      const text = read("design-kit.json");
      expect(readDesignKitConfig(app)).toMatchObject({ colorSchemes });
      expect(readDesignKitConfig(app).storyCoverage?.exclude).toHaveLength(
        count,
      );
      expect(text).toContain(
        `"colorSchemes": [${colorSchemes.map((scheme) => `"${scheme}"`).join(", ")}]`,
      );
      expect(await check(text, { filepath: "design-kit.json" })).toBe(true);
    },
  );

  it.each([
    [DARK_CSS, ["light", "dark"]],
    [LIGHT_CSS, ["light"]],
  ])("asks on a terminal with the schemes of %j selected", async (css, all) => {
    writeProject({ css });
    const selectColorSchemes = vi.fn(async (): Promise<ColorScheme[]> => [
      "dark",
    ]);
    await init({ yes: false }, { terminal, selectColorSchemes });
    expect(selectColorSchemes).toHaveBeenCalledExactlyOnceWith(all);
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["dark"]);

    // The next run starts from the recorded answer, not from the CSS.
    await init({ yes: false }, { terminal, selectColorSchemes });
    expect(selectColorSchemes).toHaveBeenLastCalledWith(["dark"]);
  });

  it.each<[string, Partial<InitOptions>, InitDeps["terminal"]]>([
    ["--yes", { yes: true }, terminal],
    ["--json", { json: true }, terminal],
    ["--dry-run", { dryRun: true }, terminal],
    ["--color-schemes", { colorSchemes: ["light", "dark"] }, terminal],
    ["no terminal", {}, { ...terminal, stdinIsTTY: false }],
    ["CI", {}, { ...terminal, env: { CI: "true" } }],
  ])("does not ask with %s", async (_, options, state) => {
    writeProject({ css: DARK_CSS });
    const selectColorSchemes = vi.fn(async () => Symbol("cancel"));
    const result = await init(
      { yes: false, ...options },
      { terminal: state, selectColorSchemes },
    );
    expect(result.exitCode).toBe(0);
    expect(selectColorSchemes).not.toHaveBeenCalled();
    if (!options.dryRun) {
      expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
    }
  });

  it.each([true, false])(
    "writes nothing after a cancelled prompt with components.json: %s",
    async (hasComponents) => {
      writeProject(hasComponents ? {} : { css: BARE_CSS });
      if (!hasComponents) rmSync(join(app, "components.json"));
      const before = snapshot();
      const run = createRun();
      const selectColorSchemes = vi.fn(async () => Symbol("cancel"));
      await expect(
        init({ yes: false }, { run, terminal, selectColorSchemes }),
      ).rejects.toThrow(PromptCancelledError);
      expect(selectColorSchemes).toHaveBeenCalledWith(["light", "dark"]);
      expect(run).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(before);
    },
  );

  it("writes nothing when the theme file cannot be parsed", async () => {
    writeProject({ css: ":root {" });
    const before = snapshot();
    const result = await init();
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]).toMatchObject({
      id: "config.invalid",
      file: "src/styles/app.css",
    });
    expect(snapshot()).toEqual(before);
  });
});

describe("package.json", () => {
  it("gets the scripts and the preview import", async () => {
    writeProject();
    await init();
    const { scripts, imports, dependencies, devDependencies } = readPackage();
    expect(scripts).toEqual({
      test: "vitest run --project unit",
      storybook: "storybook dev -p 6006",
      "build-storybook": "storybook build",
      "test:stories": "vitest run --project storybook --passWithNoTests",
      review: "design-kit review",
      prepare: "design-kit update --on-prepare",
    });
    // The file is optional, and an empty one says nothing.
    expect(exists("design-review.json")).toBe(false);
    expect(imports).toEqual({
      "#.storybook/preview": "./.storybook/preview.ts",
    });
    expect(dependencies).toEqual({ cn: "0.5.2" });
    expect(devDependencies).toMatchObject({
      "@devdogsuga/design-kit": KIT_VERSION,
      "storybook-addon-tag-badges": "4.1.2",
      "@vitest/browser-playwright": "5.1.2",
    });
  });

  it("keeps existing scripts and appends to prepare", async () => {
    writeProject({
      packageJson: {
        scripts: {
          prepare: "husky",
          storybook: "storybook dev -p 9000",
          test: "tsc && vitest --coverage",
          review: "with-env design-kit review",
        },
      },
    });
    await init();
    expect(readPackage().scripts).toMatchObject({
      prepare: "husky && design-kit update --on-prepare",
      review: "with-env design-kit review",
      storybook: "storybook dev -p 9000",
      test: "tsc && vitest --project unit --coverage",
    });
  });

  it.each([
    ["no prepare script", undefined],
    ["a prepare script", "husky"],
  ])("leaves prepare alone with prepare: false and %s", async (_, prepare) => {
    writeProject({
      packageJson: {
        scripts: { test: "vitest run", ...(prepare && { prepare }) },
      },
    });
    await init({ prepare: false });
    const { scripts } = readPackage();
    expect(scripts.prepare).toBe(prepare);
    expect(scripts.storybook).toBe("storybook dev -p 6006");
  });

  it("leaves a test script that picks a project or another runner", async () => {
    for (const test of ["vitest run --project api", "jest", "node --test"]) {
      writeProject({ packageJson: { scripts: { test } } });
      await init();
      expect(readPackage().scripts.test).toBe(test);
      rmSync(join(app, "design-kit.json"));
    }
  });

  it("installs the Vitest browser package at the installed version", async () => {
    writeProject();
    writeJson("node_modules/vitest/package.json", { version: "4.1.12" });
    const run = createRun();
    await init({}, { run });
    expect(installedPackages(run)).toContain(
      "@vitest/browser-playwright@4.1.12",
    );
  });

  it("does not install what package.json already accepts", async () => {
    writeProject({
      packageJson: {
        dependencies: { cn: "^0.5.0" },
        devDependencies: {
          vite: "8.4.4",
          "@devdogsuga/design-kit": "file:../kit.tgz",
          storybook: "^12.0.0",
          "@storybook/addon-docs": "10.0.0",
        },
      },
    });
    const run = createRun();
    await init({}, { run });
    const packages = installedPackages(run).join(" ");
    expect(packages).not.toMatch(/(^| )(cn|storybook|@devdogsuga\/[^ ]+)@/);
    expect(packages).toContain("@storybook/addon-docs@11.0.7");
    expect(packages).toMatch(/(^| )vitest@/);
  });

  it("exits 3 when the install fails", async () => {
    writeProject();
    const run: RunCommandFn = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "No network",
    });
    const result = await init({}, { run });
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(result.diagnostics[0]).toMatchObject({
      id: "init.install-failed",
      message: expect.stringContaining("No network"),
    });
  });

  it("prints the install commands with --no-install", async () => {
    writeProject();
    const run = createRun();
    const result = await init({ install: false }, { run });
    expect(installedPackages(run)).toEqual([]);
    expect(run.mock.calls.flatMap(([, args]) => args)).not.toContain(
      "automigrate",
    );
    expect(result.nextSteps.join("\n")).toMatch(/pnpm add .*cn@0\.5\.2/);
  });
});

describe("cn", () => {
  it("builds tables for custom names", async () => {
    writeProject({ css: CUSTOM_CSS });
    await init();
    expect(read("src/lib/cn.ts")).toContain("createCn(tables)");
    expect(read("tsconfig.json")).toBe(
      '{\n  "compilerOptions": {\n    // Keep this comment.\n    "paths": {\n      "~/*": ["./src/*"],\n      "cn": ["./src/lib/cn.ts"]\n    }\n  }\n}\n',
    );
    expect(read("vite.config.ts")).toBe(`import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { cn } from "cn/vite";

export default defineConfig({
  plugins: [
    react(), // Keep this comment.
    cn({
      content: ["src/**/*.{ts,tsx,mdx}"],
      css: "src/styles/app.css",
      out: "src/lib/cn-tables.ts",
    }),
  ],
  resolve: {
    alias: [
      { find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/cn.ts") },
      { find: "~", replacement: resolve(import.meta.dirname, "src") },
    ],
  },
});
`);
    const vitest = read("vitest.config.ts");
    expect(vitest).toContain("find: /^cn$/");
    expect(vitest).toContain(
      'cn: resolve(import.meta.dirname, "src/lib/cn.ts")',
    );
    expect(read(".gitignore")).toContain("src/lib/cn-tables.ts\n");
    expect(read("eslint.config.mjs")).toContain(
      '{ ignores: ["storybook-static/**", "src/lib/cn-tables.ts"] }',
    );
    expect(readPackage().scripts["cn:build"]).toBe(
      'cn build --content "src/**/*.{ts,tsx,mdx}" --css "src/styles/app.css" -o "src/lib/cn-tables.ts"',
    );
  });

  it("writes the missing tables after the starter components", async () => {
    writeProject({ css: CUSTOM_CSS });
    const run = createRun();
    const base = run.getMockImplementation()!;
    const order: string[] = [];
    run.mockImplementation(async (command, args, options) => {
      if (args.includes("cn:build")) {
        order.push([command, ...args].join(" "));
        write("src/lib/cn-tables.ts", "export default {};\n");
      }
      return base(command, args, options);
    });
    const runAdd = vi.fn(async () => {
      order.push("add");
      return emptyResult("add");
    });
    const result = await init({ components: ["tabs"], runAdd }, { run });
    expect(order).toEqual(["add", "pnpm run cn:build"]);
    expect(result.nextSteps.join("\n")).not.toContain("Write the cn tables");
    expect(JSON.stringify(result.diagnostics)).not.toContain("does not exist");

    await init({}, { run });
    expect(order).toHaveLength(2);
  });

  it.each([
    ["--no-install", false],
    ["a failed cn:build", true],
  ])("names cn:build as a next step after %s", async (_, install) => {
    writeProject({ css: CUSTOM_CSS });
    const run = createRun();
    const base = run.getMockImplementation()!;
    run.mockImplementation(async (command, args, options) =>
      args.includes("cn:build")
        ? { exitCode: 1, stdout: "", stderr: "" }
        : base(command, args, options),
    );
    const result = await init({ install }, { run });
    expect(
      run.mock.calls.filter(([, args]) => args.includes("cn:build")),
    ).toHaveLength(install ? 1 : 0);
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.nextSteps).toContain(
      "Write the cn tables: pnpm run cn:build",
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "cn.custom-theme",
        fix: "pnpm run cn:build",
      }),
    );
  });

  it("quotes a theme path with spaces", async () => {
    writeProject({ css: CUSTOM_CSS, theme: "src/design theme.css" });
    await init();
    const script = readPackage().scripts["cn:build"]!;
    expect(script).toBe(
      'cn build --content "src/**/*.{ts,tsx,mdx}" --css "src/design theme.css" -o "src/lib/cn-tables.ts"',
    );

    // Package managers pass the script to a shell.
    write("node_modules/.bin/cn", "");
    const shown = spawnSync(
      script.replace(
        /^cn/,
        'node -p "JSON.stringify(process.argv.slice(1))" --',
      ),
      { shell: true, encoding: "utf8" },
    );
    expect(JSON.parse(shown.stdout)).toEqual([
      "build",
      "--content",
      "src/**/*.{ts,tsx,mdx}",
      "--css",
      "src/design theme.css",
      "-o",
      "src/lib/cn-tables.ts",
    ]);
  });

  it("adds the alias when the config has it only in a comment", async () => {
    writeProject({ css: CUSTOM_CSS });
    write(
      "vite.config.ts",
      '// { find: /^cn$/, replacement: "/x" }\nexport default {};\n',
    );
    await init();
    expect(read("vite.config.ts")).toContain(
      '{ find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/cn.ts") }',
    );
  });

  it("reports an existing alias to a missing file", async () => {
    writeProject({ css: CUSTOM_CSS });
    const text =
      'export default { resolve: { alias: [{ find: /^cn$/, replacement: "/missing" }] } };\n';
    write("vite.config.ts", text);
    const result = await init();
    expect(read("vite.config.ts")).toBe(text);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "init.manual-step",
          file: "vite.config.ts",
        }),
        expect.objectContaining({
          id: "cn.custom-theme",
          severity: "error",
          file: "vite.config.ts",
          message: expect.stringContaining("/missing"),
        }),
      ]),
    );
  });

  it("prepends cn:build before tsc in an existing build script", async () => {
    writeProject({
      css: CUSTOM_CSS,
      packageJson: { scripts: { build: "tsc --noEmit && vite build" } },
    });
    await init();
    expect(readPackage().scripts.build).toBe(
      "pnpm run cn:build && tsc --noEmit && vite build",
    );
    await init();
    expect(readPackage().scripts.build).toBe(
      "pnpm run cn:build && tsc --noEmit && vite build",
    );
  });

  it.each([
    ["auto", DARK_CSS, false],
    ["auto", "@theme { --text-sm: 1rem; --text-9xl: 9rem; }\n", false],
    ["auto", "@theme { --spacing-gutter: 1rem; }\n", true],
    ["off", CUSTOM_CSS, false],
    ["on", DARK_CSS, true],
  ] as const)("--custom-tokens %s with %j", async (customTokens, css, used) => {
    writeProject({ css });
    await init({ customTokens });
    expect(exists("src/lib/cn.ts")).toBe(used);
    expect(read("vite.config.ts").includes("cn/vite")).toBe(used);
    expect(read("tsconfig.json").includes('"cn"')).toBe(used);
  });

  it("does not alias cn to a module of the project", async () => {
    writeProject({ css: CUSTOM_CSS });
    const own = 'export { cn } from "cn";\n';
    write("src/lib/cn.ts", own);
    const result = await init();
    expect(read("src/lib/cn.ts")).toBe(own);
    expect(read("vite.config.ts")).not.toContain("cn/vite");
    expect(read("tsconfig.json")).not.toContain('"cn"');
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "init.manual-step",
        file: "src/lib/cn.ts",
      }),
    );
  });

  describe("a project with its own cn helper", () => {
    const helper =
      'import { clsx } from "clsx";\nimport { twMerge } from "tailwind-merge";\nexport const cn = (...inputs: string[]) => twMerge(clsx(inputs));\n';
    const restricted =
      'export default [{ rules: { "no-restricted-imports": ["error", "cn"] } }];\n';

    it("does not install or configure cn", async () => {
      writeProject({ css: CUSTOM_CSS });
      write("src/lib/cn.ts", helper);
      write("eslint.config.mjs", restricted);
      const run = createRun();
      const result = await init({}, { run });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expect(installedPackages(run).join()).not.toMatch(/(^|,)cn@/);
      expect(readPackage().dependencies?.cn).toBeUndefined();
      expect(readPackage().scripts["cn:build"]).toBeUndefined();
      expect(read("src/lib/cn.ts")).toBe(helper);
      expect(read("vite.config.ts")).not.toContain("cn/vite");
      expect(read("vitest.config.ts")).not.toContain("cn/vite");
      expect(read("tsconfig.json")).not.toContain('"cn"');
      const ids = result.diagnostics.map(({ id }) => id);
      expect(ids).not.toContain("init.cn-import-restricted");
      expect(ids).not.toContain("cn.custom-theme");
      expect(ids).not.toContain("init.manual-step");
    });

    it("changes nothing in a second run", async () => {
      writeProject({ css: CUSTOM_CSS });
      write("src/lib/cn.ts", helper);
      await init();
      const before = snapshot();
      const result = await init();
      expect(snapshot()).toEqual(before);
      expect(result).toMatchObject({ created: [], updated: [], skipped: [] });
    });

    it("sets up cn with --custom-tokens on", async () => {
      writeProject({ css: CUSTOM_CSS });
      write("src/lib/cn.ts", helper);
      const run = createRun();
      const result = await init({ customTokens: "on" }, { run });
      expect(installedPackages(run)).toContain("cn@0.5.2");
      // The helper is not the generated module, so init asks for a manual step.
      expect(read("src/lib/cn.ts")).toBe(helper);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          id: "init.manual-step",
          file: "src/lib/cn.ts",
        }),
      );
    });

    it("installs cn when shadcn init writes the helper in the same run", async () => {
      writeProject({ css: BARE_CSS });
      const components = read("components.json");
      rmSync(join(app, "components.json"));
      const run = createRun();
      const base = run.getMockImplementation()!;
      run.mockImplementation(async (command, args, options) => {
        if (args.includes("shadcn@4.24.1")) {
          write("components.json", components);
          write("src/lib/cn.ts", helper);
        }
        return base(command, args, options);
      });
      await init({}, { run });
      expect(installedPackages(run)).toContain("cn@0.5.2");

      // A second run finds the helper beside the cn package, so it keeps cn.
      run.mockClear();
      await init({}, { run });
      expect(readPackage().dependencies.cn).toBe("0.5.2");
    });

    it("installs cn when the helper uses cn/engine", async () => {
      writeProject();
      write(
        "src/lib/cn.ts",
        'import { createCn } from "cn/engine";\nexport const cn = createCn({});\n',
      );
      write("eslint.config.mjs", restricted);
      const run = createRun();
      const result = await init({}, { run });
      expect(installedPackages(run)).toContain("cn@0.5.2");
      expect(result.diagnostics.map(({ id }) => id)).toContain(
        "init.cn-import-restricted",
      );
    });
  });

  it("edits the tsconfig file that declares the paths", async () => {
    writeProject({ css: CUSTOM_CSS });
    write(
      "tsconfig.json",
      '{ "references": [{ "path": "./tsconfig.app.json" }] }',
    );
    writeJson("tsconfig.app.json", {
      compilerOptions: { baseUrl: "./src", paths: { "~/*": ["./*"] } },
    });
    await init();
    expect(read("tsconfig.json")).not.toContain("cn");
    expect(read("tsconfig.app.json")).toContain('"cn": ["./lib/cn.ts"]');
  });
});

describe("config files", () => {
  it("registers the test projects and the ESLint preset", async () => {
    writeProject();
    await init();
    expect(read("vitest.config.ts"))
      .toBe(`import { defineConfig } from "vitest/config";
import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    projects: [
      {
        extends: true,
        test: { name: "unit" },
      },
      createStorybookTestProject({
        rootDir: import.meta.dirname,
        alias: {
          "~": resolve(import.meta.dirname, "src"),
        },
      }),
    ],
  },
});
`);
    expect(read("eslint.config.mjs"))
      .toBe(`import { defineConfig, globalIgnores } from "eslint/config";
import designKit from "@devdogsuga/design-kit/eslint";

export default defineConfig([
  globalIgnores(["dist"]),
  // Keep this comment.
  { ignores: ["storybook-static/**"] },
  ...designKit({ rootDir: import.meta.dirname }),
]);
`);
    expect(exists("vitest.storybook.config.ts")).toBe(false);
  });

  it("creates a missing vitest.config.ts", async () => {
    writeProject();
    rmSync(join(app, "vitest.config.ts"));
    const result = await init();
    expect(result.created).toContain("vitest.config.ts");
    const text = read("vitest.config.ts");
    expect(text).toContain('{ find: "~", replacement: resolve(');
    expect(text).toContain("createStorybookTestProject({");
  });

  it("appends to existing projects", async () => {
    writeProject();
    write(
      "vitest.config.ts",
      'export default { test: { projects: [{ test: { name: "unit" } }] } };\n',
    );
    await init();
    const text = read("vitest.config.ts");
    expect(text.match(/name: "unit"/g)).toHaveLength(1);
    expect(text).toContain("createStorybookTestProject({");
    expect(readPackage().scripts.test).toContain("--project unit");
  });

  describe("the include of the unit tests", () => {
    const TEST = "src/design/design-kit.test.ts";
    const NOTE = `Add "${TEST}" to the include`;
    const nextSteps = async (config: string) => {
      writeProject();
      write("vitest.config.ts", config);
      return (await init()).nextSteps.join("\n");
    };

    it.each([
      'export default { test: { include: ["tests/**/*.test.ts"] } };\n',
      'const tests = ["tests/**"];\nexport default { test: { include: tests } };\n',
      'export default { test: { projects: [{ test: { name: "unit", include: ["tests/**"] } }] } };\n',
      'export default { test: { include: ["tests/**"], projects: [{ extends: true, test: { name: "unit" } }] } };\n',
    ])("leaves the test of Design-Kit out in %j", async (config) => {
      expect(await nextSteps(config)).toContain(NOTE);
    });

    it.each([
      "export default {};\n",
      'export default { test: { include: ["./src/**/*.test.ts"] } };\n',
      'export default { test: { include: ["tests/**", "src/**/*.{test,spec}.?(c|m)[jt]s?(x)"] } };\n',
      'export default { test: { include: ["tests/**"], projects: [{ test: { name: "unit" } }] } };\n',
      'export default { test: { include: ["tests/**"], projects: [{ extends: true, test: { name: "unit", include: ["src/**"] } }] } };\n',
      // Only running the file shows these.
      "export default { test: { include: [...shared] } };\n",
      'export default { test: { projects: [{ extends: "./base.ts", test: { name: "unit", include: ["tests/**"] } }] } };\n',
    ])("has the test of Design-Kit, or may have it, in %j", async (config) => {
      expect(await nextSteps(config)).not.toContain(NOTE);
    });
  });

  it("adds a test script to an app without one", async () => {
    writeProject({ packageJson: { scripts: {} } });
    await init();
    expect(readPackage().scripts.test).toBe("vitest run --project unit");
  });

  it("asks for a test script when a person must add the project", async () => {
    writeProject({ packageJson: { scripts: {} } });
    write("vitest.config.ts", "export default mergeConfig(a, b);\n");
    const { nextSteps } = await init();
    expect(readPackage().scripts).not.toHaveProperty("test");
    expect(nextSteps.join("\n")).toContain(
      'add the script "test": "vitest run --project unit"',
    );
  });

  describe("a project named unit", () => {
    const storybook = 'createStorybookTestProject({ rootDir: "." })';

    it.each([
      `export default { plugins: [{ name: "unit" }], test: { projects: [${storybook}] } };\n`,
      `export default { test: { projects: [{ plugins: [{ name: "unit" }], test: { name: "node" } }, ${storybook}] } };\n`,
      `export default { test: { projects: [/* { test: { name: "unit" } }, */ ${storybook}] } };\n`,
      `export default { test: { name: "unit", projects: [${storybook}] } };\n`,
      `export default { test: { projects: [{ name: "unit" }, ${storybook}] } };\n`,
      `export default defineConfig(() => ({ plugins: [{ name: "unit" }], test: { projects: [${storybook}] } }));\n`,
      `export default mergeConfig({ test: { projects: [${storybook}] } }, { plugins: [{ name: "unit" }] });\n`,
      `const unused = { test: { projects: [{ test: { name: "unit" } }, ${storybook}] } };\nexport default mergeConfig(a, b);\n`,
      `export default defineConfig(({ mode }) => mode === "ci" ? { test: { projects: [{ test: { name: "unit" } }, ${storybook}] } } : { test: { projects: [${storybook}] } });\n`,
      `export default defineConfig(() => { if (ci) return {}; return { test: { projects: [{ test: { name: "unit" } }, ${storybook}] } }; });\n`,
      `let name = "unit";\nif (ci) name = "node";\nexport default { test: { projects: [{ test: { name } }, ${storybook}] } };\n`,
      `const name = "unit";\nexport default defineConfig(({ name }) => ({ test: { projects: [{ test: { name } }, ${storybook}] } }));\n`,
      `export default mergeConfig({ test: { projects: [{ test: { name: "unit", ...shared } }, ${storybook}] } }, {});\n`,
    ])("is not in %j", async (config) => {
      for (const file of ["vitest.config.ts", "vite.config.ts"]) {
        writeProject();
        rmSync(join(app, "vitest.config.ts"), { force: true });
        write(file, config);
        const result = await init();
        expect(read(file)).toBe(config);
        expect(readPackage().scripts.test).toBe("vitest run");
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({ id: "init.manual-step", file }),
        );
        expect(result.nextSteps).toContainEqual(
          expect.stringContaining('to "vitest run --project unit"'),
        );
      }
    });

    it.each([
      `export default { "test": { "projects": [{ "test": { "name": "unit" } }, ${storybook}] } };\n`,
      `export default { ["test"]: { projects: [{ test: { name: \`unit\` } }, ${storybook}] } };\n`,
      `export default defineConfig({ test: { projects: [{ test: { name: { label: "unit", color: "green" } } }, ${storybook}] } });\n`,
      `export default defineConfig(() => ({ test: { projects: [{ test: { name: "unit" } }, ${storybook}] } }));\n`,
      `export default defineConfig(async () => { const projects = [{ test: { name: "unit" } }, ${storybook}]; return { test: { projects } }; });\n`,
      `export default mergeConfig(base, defineConfig({ test: { projects: [defineProject({ test: { name: "unit" } }), ${storybook}] } }));\n`,
      `const unit = { test: { name: "unit" } };\nconst shared = [unit];\nconst config = { test: { projects: [...shared, ${storybook}] } } satisfies UserConfig;\nexport default config;\n`,
      `module.exports = { ...base, test: { projects: [{ test: { name: "unit" } }, ${storybook}] } };\n`,
      `import { createStorybookTestProject as stories } from "@devdogsuga/design-kit/vitest";\nexport default defineConfig(() => ({ test: { projects: [{ test: { name: "unit" } }, stories({ rootDir: "." })] } }));\n`,
    ])("is in %j", async (config) => {
      for (const file of ["vitest.config.ts", "vite.config.ts"]) {
        writeProject();
        rmSync(join(app, "vitest.config.ts"), { force: true });
        write(file, config);
        const result = await init();
        expect(read(file)).toBe(config);
        expect(exists("vitest.config.ts")).toBe(file === "vitest.config.ts");
        expect(readPackage().scripts.test).toBe("vitest run --project unit");
        expect(result.diagnostics).not.toContainEqual(
          expect.objectContaining({ id: "init.manual-step", file }),
        );
      }
    });

    it("adds the Storybook project when only a comment names it", async () => {
      writeProject();
      write(
        "vitest.config.ts",
        'export default {\n  test: {\n    projects: [\n      // createStorybookTestProject()\n      { test: { "name": "unit" } },\n    ],\n  },\n};\n',
      );
      await init();
      expect(read("vitest.config.ts")).toContain(
        "createStorybookTestProject({\n",
      );
      expect(readPackage().scripts.test).toBe("vitest run --project unit");
    });

    it("does not add a second Storybook project beside a conditional one", async () => {
      writeProject();
      const config = `export default { test: { projects: [{ test: { name: "unit" } }, ...(ci ? [] : [${storybook}])] } };\n`;
      write("vitest.config.ts", config);
      await init();
      expect(read("vitest.config.ts")).toBe(config);
      expect(readPackage().scripts.test).toBe("vitest run --project unit");
    });
  });

  it.each([
    [
      "vitest.config.ts",
      "export default mergeConfig(a, defineConfig({ test: {} }));\n",
    ],
    ["vitest.config.ts", "const shared = {};\nexport default { ...shared };\n"],
    ["eslint.config.mjs", "const config = [];\nexport default config;\n"],
    ["eslint.config.mjs", "export default tseslint.config(a, b);\n"],
    ["vite.config.ts", "export default defineConfig(() => ({}));\n"],
    ["vite.config.ts", "export default {"],
  ])("prints a snippet for another shape of %s: %s", async (file, text) => {
    writeProject({ css: CUSTOM_CSS });
    write(file, text);
    const result = await init();
    expect(read(file)).toBe(text);
    expect(result.exitCode).toBe(0);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "init.manual-step",
        severity: "warning",
        file,
        fix: expect.stringMatching(/designKit|createStorybookTestProject|cn\(/),
      }),
    );
    if (file === "vitest.config.ts") {
      expect(readPackage().scripts.test).toBe("vitest run");
    }
  });

  describe("Vitest options in vite.config.ts", () => {
    const writeInline = (config: string, test = "vitest run") => {
      writeProject({ packageJson: { scripts: { test } } });
      rmSync(join(app, "vitest.config.ts"));
      write("vite.config.ts", config);
    };
    const scopeStep = expect.stringMatching(
      /"test" script .* from "vitest run" to "vitest run --project unit"/,
    ) as unknown;

    it.each([
      'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { include: ["src/**/*.test.ts"] } });\n',
      "export default defineConfig(() => ({ plugins: [], test: { globals: true } }));\n",
      "const test = { globals: true };\nexport default { test };\n",
      "export default mergeConfig(base, defineConfig({ 'test': shared }));\n",
      "export default { get test() { return { globals: true }; } };\n",
      'export default { get ["test"]() { return { globals: true }; } };\n',
      'export default { ["test"]: { globals: true } };\n',
      'export default { "test": { globals: true } };\n',
      'export default defineConfig(() => ({ ["test"]: { globals: true } }));\n',
      "export default defineConfig(() => ({ get test() { return {}; } }));\n",
      'const key = "test";\nexport default { [key]: { globals: true } };\n',
    ])("asks for the projects and the script in %j", async (config) => {
      writeInline(config);
      const result = await init();
      expect(read("vite.config.ts")).toBe(config);
      expect(exists("vitest.config.ts")).toBe(false);
      expect(readPackage().scripts.test).toBe("vitest run");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          id: "init.manual-step",
          severity: "warning",
          file: "vite.config.ts",
          message: expect.stringContaining("test block"),
          fix: expect.stringContaining("createStorybookTestProject"),
        }),
      );
      expect(result.nextSteps).toEqual(
        expect.arrayContaining([
          "Add the unit and storybook projects to test.projects in vite.config.ts, or move its test block to vitest.config.ts and run init again.",
          scopeStep,
        ]),
      );
    });

    it.each([
      "export default { plugins: [] }; // test: {}\n",
      "export default { build: { rolldownOptions: { output: { codeSplitting: { groups: [{ test: /react/ }] } } } } };\n",
      "export default defineConfig(() => ({ groups: [{ test: /react/ }] }));\n",
      'export default defineConfig(() => ({ groups: [{ ["test"]: /react/ }] }));\n',
    ])("creates vitest.config.ts for %j", async (config) => {
      writeInline(config);
      const result = await init();
      expect(result.created).toContain("vitest.config.ts");
      expect(result.nextSteps.join("\n")).not.toContain("--project unit");
      expect(readPackage().scripts.test).toBe("vitest run --project unit");
    });

    it("does not mention a script that needs no change", async () => {
      writeInline("export default { test: {} };\n", "vitest --project api");
      const { nextSteps } = await init();
      expect(nextSteps.join("\n")).toContain("test.projects in vite.config.ts");
      expect(nextSteps.join("\n")).not.toContain('"test" script');
    });

    it("scopes the script after someone adds the projects", async () => {
      const config =
        'export default { test: { projects: [{ extends: true, test: { name: "unit" } }, createStorybookTestProject({ rootDir: "." })] } };\n';
      writeInline(config);
      const result = await init();
      expect(read("vite.config.ts")).toBe(config);
      expect(result.diagnostics).not.toContainEqual(
        expect.objectContaining({ id: "init.manual-step" }),
      );
      expect(result.nextSteps.join("\n")).not.toContain("test.projects");
      expect(readPackage().scripts.test).toBe("vitest run --project unit");
    });

    it("also names the script for a vitest.config.ts it cannot edit", async () => {
      writeProject();
      write("vitest.config.ts", "export default mergeConfig(a, b);\n");
      expect((await init()).nextSteps).toContainEqual(scopeStep);

      write(
        "vitest.config.ts",
        'export default { test: { projects: [{ test: { name: "node" } }] } };\n',
      );
      const { nextSteps } = await init();
      expect(nextSteps).toContain(
        'Name the unit test project "unit" in vitest.config.ts.',
      );
      expect(nextSteps).toContainEqual(scopeStep);
      expect(readPackage().scripts.test).toBe("vitest run");
    });
  });

  describe("init.cn-import-restricted", () => {
    const notice = expect.objectContaining({
      id: "init.cn-import-restricted",
      severity: "warning",
      file: "eslint.config.mjs",
    }) as unknown;
    const writeRule = (value: string, before = "") => {
      writeProject();
      write(
        "eslint.config.mjs",
        `${before}export default [{ rules: { "no-restricted-imports": ${value} } }];\n`,
      );
    };

    it.each([
      '["error", { name: "cn", message: "Use ~/lib/cn." }]',
      '["error", "lodash", "cn"]',
      '["warn", { paths: [{ name: "cn" }] }]',
      '["error", { patterns: [{ group: ["cn"] }] }]',
      '["error", { patterns: [{ regex: "^cn$" }] }]',
      '["error", ...restricted]',
      '["error", { patterns: [{ regex: "^cn(/|$)" }] }]',
      '["error", { patterns: [{ regex: "^(cn|clsx)$", message: "No." }] }]',
      '["error", { "patterns": [{ "regex": pattern }] }]',
      '["error", { patterns: ["cn"] }]',
      "rule",
      "[...rule]",
      '[ci ? "error" : "off", "cn"]',
    ])("warns about the rule %s", async (value) => {
      writeRule(
        value,
        'const restricted = [{ name: "cn" }];\nconst pattern = "^cn(/|$)";\nconst rule = ["error", "cn"];\n',
      );
      const { diagnostics, exitCode } = await init();
      expect(exitCode).toBe(0);
      expect(diagnostics).toContainEqual(notice);
      expect(read("eslint.config.mjs")).toContain(value);
    });

    it.each([
      '["off", { name: "cn" }]',
      "0",
      '["error", { name: "lodash", message: "cn" }]',
      '["error", { name: "~/lib/utils", importNames: ["cn"] }]',
      '["error", "cn-extra"] /* "cn" */',
      '"off"',
      '[0, "cn"]',
      "rule",
      "[...rule]",
      '[level, "cn"]',
      '[("off" as const), "cn"]',
      '["off", { patterns: [{ regex: "^cn(/|$)" }] }]',
      '["error", { patterns: [{ regex: "^cn/" }] }]',
      '["error", { patterns: [{ regex: "^(?!cn$)" }] }]',
      '["error", { patterns: [{ regex: "^CN$", caseSensitive: true }] }]',
      '["error", { patterns: [{ regex: "(" }] }]',
      '["error", { patterns: [{ group: ["lodash"], message: "^cn(/|$)" }] }]',
    ])("accepts the rule %s", async (value) => {
      writeRule(value, 'const rule = ["off", "cn"];\nconst level = "off";\n');
      expect((await init()).diagnostics).not.toContainEqual(notice);
    });
  });

  it.each([
    'globalIgnores(["dist", "storybook-static"])',
    '{ ignores: ["**/storybook-static/**"] }',
    '{ ignores: ["./storybook-static/"] }',
  ])("does not ignore storybook-static again after %s", async (ignores) => {
    writeProject();
    write("eslint.config.mjs", `export default [${ignores}];\n`);
    await init();
    const text = read("eslint.config.mjs");
    expect(text).toContain("designKit(");
    expect(text.match(/storybook-static/g)).toHaveLength(1);
  });

  describe("storybook-static in an ESLint config with the preset", () => {
    const IMPORT = 'import designKit from "@devdogsuga/design-kit/eslint";\n';
    const PRESET = "...designKit({ rootDir: import.meta.dirname })";
    const ADDED = '{ ignores: ["storybook-static/**"] }';

    /** Runs init twice. The second run must change nothing. */
    const run = async (config: string) => {
      writeProject();
      write("eslint.config.mjs", config);
      const { diagnostics } = await init();
      const text = read("eslint.config.mjs");
      await init();
      expect(read("eslint.config.mjs")).toBe(text);
      const steps = diagnostics.filter(
        ({ id, file }) =>
          id === "init.manual-step" && file === "eslint.config.mjs",
      );
      return { text, steps };
    };

    it("adds the ignore and keeps the rest of the file", async () => {
      const { text, steps } = await run(
        `${IMPORT}\nexport default [\n  // Keep this comment.\n  ${PRESET},\n];\n`,
      );
      expect(steps).toEqual([]);
      expect(text).toBe(
        `${IMPORT}\nexport default [\n  // Keep this comment.\n  ${PRESET},\n  ${ADDED},\n];\n`,
      );
    });

    it.each([
      '{ files: ["storybook-static/**"] }',
      '{ ignores: ["storybook-static/**"], rules: {} }',
      '{ files: ["**/*.js"], ignores: ["storybook-static/**"] }',
      '{ ignores: ["storybook-static/assets"] }',
      '{ ignores: ["storybook-static/**", "!storybook-static/**"] }',
      '{ ignores: ["/storybook-static/**"] }',
      "{ rules: { [output]: 0 } }",
      'other(["storybook-static/**"])',
      'ci && globalIgnores(["storybook-static/**"])',
    ])("adds the ignore beside %s", async (item) => {
      const { text, steps } = await run(
        `${IMPORT}const output = "storybook-static";\nexport default [\n  ${item},\n  ${PRESET},\n];\n`,
      );
      expect(steps).toEqual([]);
      expect(text).toContain(`  ${item},\n  ${PRESET},\n  ${ADDED},\n];`);
    });

    it.each([
      '[{ ignores: ["storybook-static/**"] }]',
      '[{ ignores: ["storybook-static"] }]',
      '[{ name: "ignores", ignores: ["dist", "**/storybook-static/"] }]',
      "[{ ignores: [output] }]",
      "[{ ignores }]",
      "[...[{ ignores: [...ignores] }]]",
      '[globalIgnores(["storybook-static/**"])]',
      '[ignoreAll(["storybook-static/**"])]',
      'defineConfig([globalIgnores(["storybook-static/**"], "name")])',
      'defineConfig(globalIgnores(["storybook-static/**"]), [])',
      'tseslint.config({ ignores: ["storybook-static/*"] })',
      "list",
    ])("leaves %s alone", async (config) => {
      const before = `${IMPORT}import { defineConfig, globalIgnores, globalIgnores as ignoreAll } from "eslint/config";
const output = "storybook-static";
const ignores = [output];
const list = [{ ignores }];
export default ${config};
`;
      const { text, steps } = await run(before);
      expect(steps).toEqual([]);
      expect(text).toBe(before);
    });

    it.each([
      [
        `defineConfig(globalIgnores(["dist"]), ${PRESET})`,
        `defineConfig(globalIgnores(["dist", "storybook-static/**"]), ${PRESET})`,
      ],
      [
        `tseslint.config({ ignores: ["dist"] }, ${PRESET})`,
        `tseslint.config({ ignores: ["dist", "storybook-static/**"] }, ${PRESET})`,
      ],
      [`defineConfig(${PRESET})`, `defineConfig(${PRESET}, ${ADDED})`],
      [
        `defineConfig(\n  ${PRESET}, // Note.\n)`,
        `defineConfig(\n  ${PRESET},\n  ${ADDED}, // Note.\n)`,
      ],
      [
        `defineConfig(globalIgnores(["dist/**" /* Note. */]), ${PRESET})`,
        `defineConfig(globalIgnores(["dist/**", "storybook-static/**" /* Note. */]), ${PRESET})`,
      ],
      [
        `defineConfig(\n  globalIgnores([\n    "dist",\n  ]),\n  ${PRESET},\n)`,
        `defineConfig(\n  globalIgnores([\n    "dist",\n    "storybook-static/**",\n  ]),\n  ${PRESET},\n)`,
      ],
    ])("edits the arguments of %s", async (config, expected) => {
      const { text, steps } = await run(
        `${IMPORT}\nexport default ${config};\n`,
      );
      expect(steps).toEqual([]);
      expect(text).toBe(`${IMPORT}\nexport default ${expected};\n`);
    });

    it("edits an array in a variable", async () => {
      const { text } = await run(
        `${IMPORT}\nconst config = [\n  ${PRESET},\n];\nexport default config;\n`,
      );
      expect(text).toContain(`  ${PRESET},\n  ${ADDED},\n];`);
    });

    it("asks for only the ignore when it cannot edit the config", async () => {
      const config = `${IMPORT}\nexport default compose(designKit());\n`;
      const { text, steps } = await run(config);
      expect(text).toBe(config);
      expect(steps).toEqual([expect.objectContaining({ fix: ADDED })]);
    });
  });

  it.each([
    '{ files: ["storybook-static/**"] }',
    '{ ignores: ["storybook-static/**"], rules: {} }',
  ])("ignores storybook-static with a new preset beside %s", async (item) => {
    writeProject();
    write("eslint.config.mjs", `export default [${item}];\n`);
    await init();
    expect(read("eslint.config.mjs")).toContain(
      `  ${item},\n  { ignores: ["storybook-static/**"] },\n  ...designKit(`,
    );
  });

  it.each([null, "export default compose(a, b);\n"])(
    "ignores storybook-static in the manual ESLint step for %j",
    async (config) => {
      writeProject();
      if (config === null) rmSync(join(app, "eslint.config.mjs"));
      else write("eslint.config.mjs", config);
      const { diagnostics } = await init();
      const step = diagnostics.find(
        ({ id, file }) =>
          id === "init.manual-step" && file?.startsWith("eslint.config"),
      );
      expect(step?.fix).toContain(
        '  { ignores: ["storybook-static/**"] },\n  ...designKit(',
      );
    },
  );

  describe("init.tsconfig-storybook-static", () => {
    const run = async (tsconfig: Record<string, unknown>) => {
      writeProject();
      writeJson("tsconfig.json", {
        ...tsconfig,
        compilerOptions: {
          paths: { "~/*": ["./src/*"] },
          ...(tsconfig.compilerOptions as object | undefined),
        },
      });
      const before = read("tsconfig.json");
      const { diagnostics, nextSteps, exitCode } = await init();
      expect(exitCode).toBe(0);
      expect(read("tsconfig.json")).toBe(before);
      const found = diagnostics.filter(
        ({ id }) => id === "init.tsconfig-storybook-static",
      );
      expect(
        nextSteps.filter((step) => step.includes('"storybook-static"')),
      ).toHaveLength(found.length);
      return found;
    };
    const allowJs = { compilerOptions: { allowJs: true } };

    it("names the exclude list to write", async () => {
      expect(
        await run({
          ...allowJs,
          include: ["**/*.ts", "**/*.js"],
          exclude: ["dist"],
        }),
      ).toEqual([
        expect.objectContaining({
          severity: "warning",
          file: "tsconfig.json",
          fix: '"exclude": ["dist","storybook-static"]',
        }),
      ]);
    });

    it.each<Record<string, unknown>>([
      { ...allowJs, include: ["**/*.js"] },
      { ...allowJs, include: ["./**/*.js"], exclude: ["node_modules"] },
      { ...allowJs, include: ["storybook-static/*.js"] },
      { ...allowJs, include: ["storybook-static"] },
      { ...allowJs, include: ["*/*/*.js"] },
      {
        ...allowJs,
        include: ["**/*.js"],
        exclude: ["storybook-static/assets"],
      },
      { ...allowJs, include: ["**/*"] },
      { ...allowJs, include: ["."] },
      allowJs,
      { compilerOptions: { checkJs: true } },
    ])("warns for %j", async (tsconfig) => {
      expect(await run(tsconfig)).toHaveLength(1);
    });

    it.each<Record<string, unknown>>([
      {},
      { include: ["**/*.ts", "**/*.tsx"] },
      { ...allowJs, include: ["src"] },
      { include: ["**/*.js"] },
      { include: ["storybook-static/*.js"] },
      {
        compilerOptions: { allowJs: false, checkJs: true },
        include: ["**/*.js"],
      },
      { ...allowJs, include: ["*"] },
      { ...allowJs, include: ["*.js"] },
      { ...allowJs, include: ["**/*.js"], exclude: ["storybook-static"] },
      { ...allowJs, include: ["**/*.js"], exclude: ["./storybook-static/**"] },
      { ...allowJs, include: ["**/*.js"], exclude: ["**/storybook-static"] },
      { ...allowJs, include: ["**/*.js"], exclude: ["storybook-*"] },
      {
        compilerOptions: { allowJs: true, outDir: "storybook-static" },
        include: ["**/*.js"],
      },
      { ...allowJs, files: [], references: [] },
    ])("does not warn for %j", async (tsconfig) => {
      expect(await run(tsconfig)).toEqual([]);
    });

    it("reads the config that tsconfig.json extends", async () => {
      writeProject();
      write(
        "config/base.json",
        '{ "compilerOptions": { "allowJs": true }, "include": ["../**/*"] }',
      );
      write(
        "tsconfig.json",
        '{\n  // Keep this comment.\n  "extends": "./config/base.json",\n  "compilerOptions": { "paths": { "~/*": ["./src/*"] } },\n}\n',
      );
      expect((await init()).diagnostics).toContainEqual(
        expect.objectContaining({ id: "init.tsconfig-storybook-static" }),
      );
    });
  });

  it("does not register eslint-plugin-storybook twice", async () => {
    writeProject();
    write(
      "eslint.config.js",
      "import storybook from 'eslint-plugin-storybook';\n\nexport default [...storybook.configs['flat/recommended']];\n",
    );
    rmSync(join(app, "eslint.config.mjs"));
    await init();
    expect(read("eslint.config.js")).toContain("storybook: false");
  });

  it("keeps CRLF line endings", async () => {
    writeProject();
    write(
      "eslint.config.mjs",
      read("eslint.config.mjs").replaceAll("\n", "\r\n"),
    );
    await init();
    expect(read("eslint.config.mjs")).toContain("designKit(");
    expect(read("eslint.config.mjs")).not.toMatch(/[^\r]\n/);
  });
});

describe("idempotency", () => {
  it.each([
    ["a theme with dark mode", DARK_CSS],
    ["a theme with custom names", CUSTOM_CSS],
  ])("changes nothing in a second run with %s", async (_, css) => {
    writeProject({ css });
    await init();
    const before = snapshot();
    const run = createRun();
    const result = await init({}, { run });
    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({
      exitCode: 0,
      created: [],
      updated: [],
      skipped: [],
      nextSteps: [],
    });
    expect(installedPackages(run)).toEqual([]);
  });

  it("never overwrites an edited template or records its hash", async () => {
    writeProject();
    const own = "export default { stories: [] };\n";
    write(".storybook/main.ts", own);
    const first = await init();
    expect(first.skipped).toEqual([
      { path: ".storybook/main.ts", reason: "modified" },
    ]);
    expect(read(".storybook/main.ts")).toBe(own);
    const { templateHashes } = readDesignKitConfig(app);
    expect(templateHashes).not.toHaveProperty([".storybook/main.ts"]);
    expect(templateHashes).toMatchObject({
      ".storybook/preview.ts": sha256(read(".storybook/preview.ts")),
      "src/design/design-kit.test.ts": sha256(
        read("src/design/design-kit.test.ts"),
      ),
      ".claude/skills/design-system/SKILL.md": sha256(
        read(".claude/skills/design-system/SKILL.md"),
      ),
    });

    write(".storybook/preview.ts", "// Mine.\n");
    write("src/design/contrast.ts", "// Mine.\n");
    const second = await init();
    expect(second.skipped).toEqual([
      { path: ".storybook/main.ts", reason: "modified" },
      { path: ".storybook/preview.ts", reason: "modified" },
      { path: "src/design/contrast.ts", reason: "modified" },
    ]);
    expect(read(".storybook/preview.ts")).toBe("// Mine.\n");
    expect(readDesignKitConfig(app).templateHashes).toEqual(templateHashes);
  });

  it("does not write main.ts beside main.js", async () => {
    writeProject();
    write(".storybook/main.js", "export default {};\n");
    const { skipped } = await init();
    expect(skipped).toEqual([
      { path: ".storybook/main.js", reason: "modified" },
    ]);
    expect(exists(".storybook/main.ts")).toBe(false);
  });

  it("keeps paths, kitVersion, and comments of an existing config", async () => {
    writeProject();
    await init();
    const text = read("design-kit.json")
      .replace('"src/routes"', '"src/pages"')
      .replace(`"${KIT_VERSION}"`, '"0.0.1"')
      .replace("{", "{\n  // Keep this comment.");
    write("design-kit.json", text);
    await init();
    expect(read("design-kit.json")).toBe(text);
  });
});

describe("skill shims and the package manager", () => {
  const SHIMS = {
    ".agents/skills/design-system/SKILL.md": "skill-shim.md",
    ".claude/skills/design-system/SKILL.md": "skill-shim.md",
    ".agents/skills/design-prototype/SKILL.md": "prototype-skill-shim.md",
    ".claude/skills/design-prototype/SKILL.md": "prototype-skill-shim.md",
  };
  const template = (name: string) =>
    readFileSync(join(root, "templates", name), "utf8");

  function expectShims(prefix: string): void {
    const hashes = readDesignKitConfig(app).templateHashes;
    for (const [path, name] of Object.entries(SHIMS)) {
      const expected = withRunner(template(name), prefix);
      expect(read(path)).toBe(expected);
      expect(hashes?.[path]).toBe(sha256(expected));
    }
  }

  it("writes the runner of a Yarn 4 workspace for an app in web/app", async () => {
    const workspace = app;
    writeFiles(workspace, {
      "package.json": `${JSON.stringify({
        private: true,
        workspaces: ["web/*"],
        packageManager: "yarn@4.18.0",
      })}\n`,
      ".yarnrc.yml": "nodeLinker: node-modules\n",
      "yarn.lock": YARN_BERRY_LOCKFILE,
    });
    mkdirSync(join(workspace, ".git"));
    app = join(workspace, "web/app");
    try {
      writeProject({ packageJson: { packageManager: undefined } });
      const result = await init({ components: ["button"], install: false });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expectShims("yarn exec");
      expect(read(".claude/skills/design-system/SKILL.md")).toContain(
        "Run `yarn exec design-kit skill` and follow its instructions.",
      );
      expect(result.nextSteps).toContain(
        "Install starter components: yarn exec design-kit add button",
      );
      const { diagnostics } = await runDoctor(
        {
          cwd: app,
          yes: false,
          json: false,
          dryRun: false,
          strict: false,
          skipStorybook: true,
        },
        { run: createRun() },
      );
      expect(
        diagnostics.filter(({ id }) =>
          ["kit.update-available", "skill.outdated"].includes(id),
        ),
      ).toEqual([]);
    } finally {
      app = workspace;
    }
  });

  it("writes the runner of a pnpm project", async () => {
    writeProject();
    await init();
    expectShims("pnpm exec");
  });

  it.each([
    ["npm", "npx --no --"],
    ["yarn", "yarn exec"],
    ["bun", "bunx --no-install"],
  ] as const)(
    "writes the runner that --package-manager %s names",
    async (packageManager, prefix) => {
      writeProject();
      await init({ packageManager });
      expectShims(prefix);
    },
  );

  const doctor = () =>
    runDoctor(
      {
        cwd: app,
        yes: false,
        json: false,
        dryRun: false,
        strict: false,
        skipStorybook: true,
      },
      { run: createRun() },
    );
  const drift = (result: CommandResult) =>
    result.diagnostics.filter(({ id }) =>
      ["kit.update-available", "skill.outdated"].includes(id),
    );

  it("keeps --package-manager yarn in a project without a lockfile", async () => {
    writeProject({ packageJson: { packageManager: undefined } });
    const result = await init({
      packageManager: "yarn",
      install: false,
      json: true,
    });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(drift(result)).toEqual([]);
    expect(readDesignKitConfig(app).packageManager).toBe("yarn");
    expectShims("yarn exec");

    // Later commands read the choice from design-kit.json.
    expect(drift(await doctor())).toEqual([]);
    const skill = runSkill({ cwd: app, stdout: () => {} });
    expect(skill.ok && skill.content).toContain("`yarn exec design-kit ");
    expect(skill.ok && skill.content).not.toContain("`npx --no -- design-kit ");
    const update = () =>
      runUpdate(
        {
          cwd: app,
          yes: true,
          json: true,
          dryRun: false,
          onPrepare: false,
          checkComponents: false,
          applyComponents: false,
        },
        { run: createRun(), stderr: () => {} },
      );
    expect((await update()).updated).toEqual([]);
    expectShims("yarn exec");

    // A run without the flag keeps the choice.
    await init({ install: false });
    expect(readDesignKitConfig(app).packageManager).toBe("yarn");
    expectShims("yarn exec");

    // A lockfile wins. The next init removes the key, and update moves the
    // shims to the runner of the lockfile.
    write("package-lock.json", "{}\n");
    await init({ install: false });
    expect(readDesignKitConfig(app).packageManager).toBeUndefined();
    expect(read("design-kit.json")).not.toContain("packageManager");
    await update();
    expectShims("npx --no --");
  });

  it("records nothing when package.json names a package manager", async () => {
    writeProject();
    const result = await init({ packageManager: "yarn", install: false });
    // The doctor run in init checks the shims with the runner that init used.
    expect(drift(result)).toEqual([]);
    expectShims("yarn exec");
    expect(readDesignKitConfig(app).packageManager).toBeUndefined();
  });
});

describe("agent instructions", () => {
  const block =
    "<!-- design-kit:start -->\n\nFor every UI change, use the `design-system` skill first (or `design-prototype` when comparing new design directions before tokens are settled). It names the Storybook skills to use.\n\n<!-- design-kit:end -->";

  it("writes the skill shims and one block", async () => {
    writeProject();
    await init();
    // writeProject sets packageManager to pnpm.
    const shim = readFileSync(
      join(root, "templates/skill-shim.md"),
      "utf8",
    ).replace("`npx --no -- design-kit ", "`pnpm exec design-kit ");
    const prototypeShim = readFileSync(
      join(root, "templates/prototype-skill-shim.md"),
      "utf8",
    ).replace("`npx --no -- design-kit ", "`pnpm exec design-kit ");
    expect(shim).toContain("Run `pnpm exec design-kit skill` and");
    const shims = {
      ".agents/skills/design-system/SKILL.md": shim,
      ".claude/skills/design-system/SKILL.md": shim,
      ".agents/skills/design-prototype/SKILL.md": prototypeShim,
      ".claude/skills/design-prototype/SKILL.md": prototypeShim,
    };
    for (const [path, content] of Object.entries(shims)) {
      expect(read(path)).toBe(content);
    }
    expect(readDesignKitConfig(app).templateHashes).toMatchObject(
      Object.fromEntries(
        Object.entries(shims).map(([path, content]) => [path, sha256(content)]),
      ),
    );
    expect(read("AGENTS.md")).toBe(`${block}\n`);
    expect(exists("CLAUDE.md")).toBe(false);
  });

  it.each([
    ["a new file", null],
    ["an existing file", "# Rules\n\n- One rule.\n"],
    [
      "the block from 0.1.0",
      "# Rules\n\n<!-- design-kit:start -->\nOld.\n<!-- design-kit:end -->\n\nMore.\n",
    ],
  ])("passes Prettier with %s", async (_, text) => {
    writeProject();
    if (text !== null) write("AGENTS.md", text);
    await init();
    const written = read("AGENTS.md");
    expect(written).toContain(block);
    expect(await check(written, { filepath: "AGENTS.md" })).toBe(true);
  });

  it("replaces only its own block", async () => {
    writeProject();
    write(
      "AGENTS.md",
      "# Rules\n\n<!-- design-kit:start -->\nOld.\n<!-- design-kit:end -->\n\nMore.\n",
    );
    write("CLAUDE.md", "# Claude\n");
    await init();
    expect(read("AGENTS.md")).toBe(`# Rules\n\n${block}\n\nMore.\n`);
    expect(read("CLAUDE.md")).toBe(`# Claude\n\n${block}\n`);
  });

  it("replaces the section that Storybook adds", async () => {
    writeProject();
    write("AGENTS.md", "# Rules\n");
    const run = createRun();
    const base = run.getMockImplementation()!;
    run.mockImplementation(async (command, args, options) => {
      if (args.includes("automigrate")) {
        write("AGENTS.md", `${read("AGENTS.md")}\n## Storybook\n\nLong.\n`);
        write("CLAUDE.md", "## Storybook\n");
        write(".agents/skills/write-stories/SKILL.md", "");
      }
      return base(command, args, options);
    });
    await init({}, { run });
    expect(read("AGENTS.md")).toBe(`# Rules\n\n${block}\n`);
    expect(read("CLAUDE.md")).toBe(`${block}\n`);

    run.mockClear();
    await init({}, { run });
    expect(run.mock.calls.flatMap(([, args]) => args)).not.toContain(
      "automigrate",
    );
  });

  it.each<[string, Partial<InitOptions>]>([
    ["--yes --components none", {}],
    ["--yes --components none --no-prepare", { prepare: false }],
  ])("repairs with %s what update reports", async (flags, options) => {
    writeProject();
    await init(options);
    const files = snapshot();
    write("AGENTS.md", read("AGENTS.md").replace("For every", "On each"));
    const { scripts, ...manifest } = readPackage();
    const { review, ...others } = scripts;
    writeJson("package.json", { ...manifest, scripts: others });
    write(".gitignore", read(".gitignore").replace(/^.*\.design-kit.*\n/m, ""));

    const report = async () =>
      (
        await runUpdate(
          {
            ...{ cwd: app, yes: true, json: false, dryRun: true },
            ...{ onPrepare: false, checkComponents: false },
            applyComponents: false,
          },
          { run: createRun() },
        )
      ).diagnostics.filter(({ id }) => id.startsWith("update."));
    const found = await report();
    expect(found.map(({ id }) => id)).toEqual([
      "update.instructions-outdated",
      "update.review-script-missing",
      "update.not-ignored",
    ]);
    for (const { fix } of found) expect(fix).toContain(`init ${flags}"`);

    await init(options);
    expect(await report()).toEqual([]);
    const repaired = snapshot();
    expect(Object.keys(repaired)).toEqual(Object.keys(files));
    expect(repaired["design-kit.json"]).toBe(files["design-kit.json"]);
    expect(readPackage().scripts).toEqual({ ...others, review });
  });

  it("says when Storybook installs its skills for the whole repository", async () => {
    const repository = app;
    mkdirSync(join(repository, ".git"));
    app = join(repository, "apps", "site");
    try {
      writeProject();
      const run = createRun();
      const base = run.getMockImplementation()!;
      run.mockImplementation(async (command, args, options) => {
        if (args.includes("automigrate"))
          write("../../.agents/skills/write-stories/SKILL.md", "");
        return base(command, args, options);
      });
      const steps = (await init({}, { run })).nextSteps.join("\n");
      expect(steps).toContain("in the root of the repository");
      const again = (await init({}, { run })).nextSteps.join("\n");
      expect(again).not.toContain("in the root of the repository");
    } finally {
      app = repository;
    }
  });

  it("skips all of it with --no-skills", async () => {
    writeProject();
    await init({ skills: false });
    expect(exists("AGENTS.md")).toBe(false);
    expect(exists(".agents")).toBe(false);
    expect(exists(".claude")).toBe(false);
  });

  it("never writes CODEOWNERS", async () => {
    writeProject();
    write(".github/CODEOWNERS", "* @example\n");
    await init();
    expect(read(".github/CODEOWNERS")).toBe("* @example\n");
    expect(Object.values(snapshot()).join("")).not.toMatch(/CODEOWNERS/);
  });
});

describe("starter components", () => {
  const createAdd = (exitCode: 0 | 3 = 0) =>
    vi.fn(async (options: AddOptions) => {
      const config = readDesignKitConfig(app);
      // `add` sees the hashes that init recorded, and adds its own entry.
      expect(config.templateHashes).toHaveProperty([".storybook/main.ts"]);
      writeDesignKitConfig(app, {
        ...config,
        upstreamComponents: {
          button: { hash: sha256("button"), shadcnVersion: "4.24.1" },
        },
      });
      return {
        ...emptyResult("add"),
        ok: exitCode === 0,
        exitCode,
        created: options.components.map((name) => `${name}.tsx`),
        updated: ["package.json", "design-kit.json"],
        themeTokensAdded: ["--sidebar"],
      };
    });

  it("installs the default set with --yes", async () => {
    writeProject();
    const runAdd = createAdd();
    const result = await init({ components: undefined, runAdd });
    expect(runAdd.mock.calls[0]![0]).toMatchObject({
      cwd: app,
      yes: true,
      components: DEFAULT_STARTER_COMPONENTS,
      stories: true,
    });
    expect(result.created).toContain("button.tsx");
    expect(result.themeTokensAdded).toEqual(["--sidebar"]);
    expect(result.updated.filter((path) => path === "package.json")).toEqual([
      "package.json",
    ]);
    expect(readDesignKitConfig(app)).toMatchObject({
      upstreamComponents: { button: { hash: sha256("button") } },
      templateHashes: {
        ".agents/skills/design-system/SKILL.md": expect.any(String),
      },
    });
  });

  it("returns the exit code of add and still writes the skills", async () => {
    writeProject();
    const result = await init({ components: ["tabs"], runAdd: createAdd(3) });
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(exists(".agents/skills/design-system/SKILL.md")).toBe(true);
  });

  it("does not call add with none or in a dry run", async () => {
    writeProject();
    const runAdd = createAdd();
    await init({ components: "none", runAdd });
    await init({ components: ["tabs"], dryRun: true, runAdd });
    expect(runAdd).not.toHaveBeenCalled();
  });

  it("starts no installer with --no-install", async () => {
    writeProject();
    const run = createRun();
    const runAdd = createAdd();
    const result = await init(
      {
        components: ["menu", "https://example.com/r/a.json?b=1&c=2"],
        install: false,
        json: true,
        runAdd,
      },
      { run },
    );
    expect(runAdd).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.nextSteps).toContain(
      'Install starter components: pnpm exec design-kit add menu "https://example.com/r/a.json?b=1&c=2"',
    );
    expect(JSON.stringify(run.mock.calls)).not.toMatch(
      /shadcn|automigrate|"(add|install|dlx)"/,
    );
  });

  const terminal = { env: {}, stdinIsTTY: true, stdoutIsTTY: true };

  it("shows a checklist on a terminal", async () => {
    writeProject();
    const runAdd = createAdd();
    const selectComponents = vi.fn(async () => ["tabs"]);
    await init(
      { components: undefined, yes: false, runAdd },
      { terminal, selectComponents, selectColorSchemes: async () => ["light"] },
    );
    expect(selectComponents).toHaveBeenCalledWith(
      expect.arrayContaining([...DEFAULT_STARTER_COMPONENTS, "tabs"]),
      DEFAULT_STARTER_COMPONENTS,
    );
    expect(runAdd.mock.calls[0]![0].components).toEqual(["tabs"]);
  });

  it("writes nothing when the user cancels the checklist", async () => {
    writeProject();
    const before = snapshot();
    await expect(
      init(
        { components: undefined, yes: false },
        { terminal, selectComponents: async () => Symbol("cancel") },
      ),
    ).rejects.toThrow(PromptCancelledError);
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ["CI", { ...terminal, env: { CI: "true" } }, false],
    ["no terminal", { ...terminal, stdinIsTTY: false }, false],
    ["--json", terminal, true],
  ])("names the missing flag with %s", async (_, state, json) => {
    writeProject();
    const before = snapshot();
    const result = await init(
      { components: undefined, yes: false, json },
      { terminal: state },
    );
    expect(result.exitCode).toBe(2);
    expect(result.diagnostics[0]!.message).toContain("--components");
    expect(snapshot()).toEqual(before);
  });
});

it("lists components of every known type without a story", async () => {
  writeProject();
  for (const name of ["a.jsx", "b.vue", "c.svelte", "d.astro", "e.tsx"])
    write(`src/components/ui/${name}`, "");
  for (const name of ["f.vue", "f.stories.js", "g.ts", "h.test.jsx"])
    write(`src/components/ui/${name}`, "");
  await init();
  expect(readDesignKitConfig(app).storyCoverage).toEqual({
    exclude: ["a.jsx", "b.vue", "c.svelte", "d.astro", "e.tsx"].map(
      (name) => `src/components/ui/${name}`,
    ),
  });
});

describe("an app without Tailwind CSS", () => {
  const writePlain = (css: Record<string, string> = {}) => {
    writeProject({
      packageJson: {
        dependencies: { react: "19.3.1" },
        devDependencies: { vite: "8.4.4", vitest: "5.1.2" },
      },
    });
    rmSync(join(app, "components.json"));
    for (const [path, text] of Object.entries(css)) write(path, text);
  };

  it("gets no components.json, no cn and no components", async () => {
    writePlain({ "src/reset.css": "body { margin: 0; }\n" });
    const run = createRun();
    const runAdd = vi.fn();
    const result = await init({ components: undefined, runAdd }, { run });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(readDesignKitConfig(app)).toMatchObject({
      colorSchemes: ["light", "dark"],
      paths: { theme: "src/styles/app.css", ui: "src/components/ui" },
    });
    expect(exists("components.json")).toBe(false);
    expect(exists("src/lib/cn.ts")).toBe(false);
    expect(runAdd).not.toHaveBeenCalled();
    expect(
      installedPackages(run).filter((name) => /^(?:cn|tailwind)/.test(name)),
    ).toEqual([]);
    expect(JSON.stringify(run.mock.calls)).not.toContain("shadcn");
    expect(result.nextSteps.join("\n")).toContain("does not use Tailwind CSS");
    expect(read("src/design/Foundations.mdx")).toContain("app.css?raw");
    const again = snapshot();
    expect(await init()).toMatchObject({ ok: true, updated: [], created: [] });
    expect(snapshot()).toEqual(again);
  });

  it.each<[string, Partial<InitOptions>, string]>([
    ["--components button", { components: ["button"] }, "--components"],
    ["--custom-tokens on", { customTokens: "on" }, "--custom-tokens on"],
    ["a missing --theme", { theme: "src/gone.css" }, "src/gone.css"],
    ["a --theme of Sass", { theme: "src/theme.scss" }, "src/theme.scss"],
  ])("refuses %s and changes nothing", async (_name, options, message) => {
    writePlain({ "src/theme.scss": "$a: 1px;\n" });
    const before = snapshot();
    const result = await init(options);
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]!.message).toContain(message);
    expect(snapshot()).toEqual(before);
  });

  it.each<[string, Record<string, string>]>([
    ["several files", { "src/other.css": ":root { --a: 1px; }\n" }],
    ["no file", { "src/styles/app.css": "body { margin: 0; }\n" }],
  ])("names --theme when %s can be the theme", async (_name, css) => {
    writePlain(css);
    const before = snapshot();
    const result = await init();
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]!.message).toContain("Pass --theme <file>");
    expect(snapshot()).toEqual(before);
    expect((await init({ theme: "./src/styles/app.css" })).ok).toBe(true);
    expect(readDesignKitConfig(app).paths.theme).toBe("src/styles/app.css");
  });

  it("leaves out the CSS of another package inside the app", async () => {
    writePlain({ "deck/theme/style.css": ":root { --a: 1px; }\n" });
    writeJson("deck/package.json", { name: "deck" });
    expect((await init()).ok).toBe(true);
    expect(readDesignKitConfig(app).paths.theme).toBe("src/styles/app.css");
  });

  it("asks which file is the theme", async () => {
    writePlain({ "src/other.css": ":root { --a: 1px; }\n" });
    const selectTheme = vi.fn(async () => "src/other.css");
    const terminal = { env: {}, stdinIsTTY: true, stdoutIsTTY: true };
    const result = await init(
      { yes: false, colorSchemes: ["light"] },
      { selectTheme, terminal },
    );
    expect(result.ok).toBe(true);
    expect(selectTheme).toHaveBeenCalledExactlyOnceWith([
      "src/other.css",
      "src/styles/app.css",
    ]);
    expect(readDesignKitConfig(app).paths.theme).toBe("src/other.css");
  });

  it("refuses a --theme that is not the one of the app", async () => {
    writeProject();
    write("src/other.css", ":root { --a: 1px; }\n");
    const before = snapshot();
    const result = await init({ theme: "src/other.css" });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]!.message).toContain("src/styles/app.css");
    expect(snapshot()).toEqual(before);
  });
});

describe("project detection", () => {
  it("exits 2 for an unsupported project", async () => {
    expect(await init()).toMatchObject({ exitCode: 2, ok: false });
    writeJson("package.json", { dependencies: { next: "16.0.0" } });
    expect((await init()).diagnostics[0]!.id).toBe("init.unsupported-project");
    expect(Object.keys(snapshot())).toEqual(["package.json"]);
  });

  /** An app that already ran `storybook init` for a framework. */
  const writeOtherApp = (framework: string, main = true) => {
    writeProject({
      packageJson: {
        dependencies: { vue: "3.6.0" },
        devDependencies: {
          ...{ storybook: "11.0.7", [framework]: "11.0.7" },
          vitest: "5.1.2",
        },
      },
    });
    if (main)
      write(
        ".storybook/main.ts",
        `export default { framework: "${framework}", stories: ["../src/**/*.stories.ts"] };\n`,
      );
  };

  it.each([
    { dependencies: { next: "16.0.0" }, devDependencies: {} },
    { dependencies: { vue: "3.6.0" }, devDependencies: { vite: "8.4.4" } },
  ])("asks for Storybook first and changes nothing: %j", async (packages) => {
    writeProject({ packageJson: packages });
    const before = snapshot();
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({ exitCode: 2, ok: false });
    expect(result.diagnostics[0]!.message).toContain("storybook@latest init");
    expect(run).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it("sets up an app that has Storybook and no plugin", async () => {
    writeOtherApp("@storybook/vue3-vite", false);
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({ exitCode: 0, ok: true });
    expect(readDesignKitConfig(app)).not.toHaveProperty("framework");
    expect(read(".storybook/main.ts")).toContain(
      'from "@devdogsuga/design-kit/storybook/base"',
    );
    expect(read(".storybook/main.ts")).toContain(
      'framework: "@storybook/vue3-vite"',
    );
    for (const file of ["preview.ts", "manager.ts"])
      expect(read(`.storybook/${file}`)).toContain(
        '"@devdogsuga/design-kit/storybook/base"',
      );
    // Storybook itself adds the preview part of the addon for themes.
    expect(read(".storybook/preview.ts")).toContain(
      'import { withThemeByClassName } from "@storybook/addon-themes";',
    );
    expect(read(".storybook/preview.ts")).not.toContain("addons");
    const packages = installedPackages(run).join(" ");
    expect(packages).toContain("@storybook/addon-vitest@11.0.7");
    expect(packages).not.toContain("@storybook/react-vite");
    expect(result.nextSteps.join("\n")).toContain("no plugin for");
    expect(readPackage().scripts["test:stories"]).toContain("vitest run");
  });

  it("keeps the config of Storybook and says what to add", async () => {
    writeOtherApp("@storybook/vue3-vite");
    const before = read(".storybook/main.ts");
    const result = await init();
    expect(result.exitCode).toBe(0);
    expect(read(".storybook/main.ts")).toBe(before);
    expect(result.nextSteps.join("\n")).toContain(
      'createStorybookMain({ framework: "@storybook/vue3-vite" })',
    );
  });

  it("leaves the story tests out when Storybook has no Vite", async () => {
    writeOtherApp("@storybook/angular");
    const run = createRun();
    const before = read("vitest.config.ts");
    const result = await init({}, { run });
    expect(result.exitCode).toBe(0);
    const packages = installedPackages(run).join(" ");
    expect(packages).not.toContain("addon-vitest");
    expect(packages).not.toContain("playwright");
    expect(readPackage().scripts).not.toHaveProperty("test:stories");
    expect(read("vitest.config.ts")).toBe(before);
    expect(result.nextSteps.join("\n")).toContain("does not build with Vite");
  });

  it("writes any name of --framework", async () => {
    writeOtherApp("@storybook/vue3-vite");
    expect((await init({ framework: "nuxt" })).exitCode).toBe(0);
    expect(readDesignKitConfig(app).framework).toBe("nuxt");
  });

  it("treats an app with Vite+ as an app with Vite", async () => {
    writeProject({
      packageJson: {
        dependencies: { react: "19.3.1" },
        devDependencies: { "vite-plus": "1.3.0" },
      },
    });
    expect((await init()).exitCode).toBe(0);
    expect(readDesignKitConfig(app).framework).toBe("vite");
  });

  it("exits 2 for an invalid design-kit.json and changes nothing", async () => {
    writeProject();
    write("design-kit.json", "{}\n");
    const before = snapshot();
    expect((await init()).exitCode).toBe(2);
    expect(snapshot()).toEqual(before);
  });

  it("runs the pinned shadcn init in an app without styles of its own", async () => {
    writeProject({ css: BARE_CSS });
    const components = read("components.json");
    rmSync(join(app, "components.json"));
    const run = createRun();
    const base = run.getMockImplementation()!;
    run.mockImplementation(async (command, args, options) => {
      if (args.includes("shadcn@4.24.1")) write("components.json", components);
      return base(command, args, options);
    });
    const result = await init({}, { run });
    expect(run.mock.calls[0]).toEqual([
      "pnpm",
      [
        "dlx",
        "shadcn@4.24.1",
        "init",
        "--yes",
        "--base",
        "base",
        "--css-variables",
        "--no-monorepo",
        "--preset",
        "nova",
      ],
      { cwd: app, echo: true },
    ]);
    expect(result.created).toContain("components.json");
  });

  it("checks the disk after shadcn init", async () => {
    writeProject({ css: BARE_CSS });
    rmSync(join(app, "components.json"));
    expect(await init()).toMatchObject({ exitCode: 3 });
    expect(await init({ install: false })).toMatchObject({ exitCode: 2 });
    expect(exists("design-kit.json")).toBe(false);
  });
});

describe("a file that appears while init runs", () => {
  it("stays as it is", async () => {
    const path = ".storybook/preview.ts";
    writeProject();
    const plain = ProjectFiles.prototype.create;
    vi.spyOn(ProjectFiles.prototype, "create").mockImplementation(function (
      this: ProjectFiles,
      ...args
    ) {
      if (args[0] === path) write(path, "// Mine\n");
      return plain.apply(this, args);
    });
    const result = await init();
    vi.restoreAllMocks();
    expect(read(path)).toBe("// Mine\n");
    expect(result.skipped).toContainEqual({ path, reason: "modified" });
    expect(result.created).not.toContain(path);
    const { templateHashes = {} } = readDesignKitConfig(app);
    expect(Object.keys(templateHashes)).not.toContain(path);
  });
});

describe("a dark theme under another selector than .dark", () => {
  /** What init says about the dark theme. The doctor at its end finds it. */
  const report = async (colorSchemes?: ColorScheme[]) => {
    const { nextSteps, diagnostics } = await init({ colorSchemes });
    return [...nextSteps, ...diagnostics.map(({ message }) => message)].join(
      "\n",
    );
  };
  const TEST = "src/design/design-kit.test.ts";
  const LIGHT = ":root { --background: #fff; }\n";

  it.each([".dark", ":root.dark", "html.dark", '[data-theme="dark"]'])(
    "says nothing about %s, which the contrast test measures",
    async (selector) => {
      writeProject({ css: DARK_CSS.replace(".dark", selector) });
      expect(await report(["light", "dark"])).not.toContain("scopes");
    },
  );

  it.each([
    "@media (prefers-color-scheme: dark) { :root.dark { --background: #111; } }\n",
    '.preview[data-theme="dark"] { --background: #111; }\n',
    '[data-theme="dark"] { color-scheme: dark; }\n',
    '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));\n',
  ])("says when the contrast test finds no dark theme: %#", async (css) => {
    writeProject({ css: LIGHT + css });
    expect(await report(["light", "dark"])).toContain(
      `In ${TEST}, pass scopes`,
    );
    // A comment is no option.
    write(TEST, `${read(TEST)}// scopes\n`);
    expect(await report()).toContain("pass scopes");
    write(
      TEST,
      read(TEST).replace(
        "rootDir:",
        'scopes: { base: [":root"] },\n  rootDir:',
      ),
    );
    expect(await report()).not.toContain("scopes");
  });

  it("says nothing for an app with only a light theme", async () => {
    writeProject({ css: LIGHT });
    expect(await report(["light"])).not.toContain("scopes");
  });

  it.each([
    "/* .dark { --background: #111; } */\n",
    '[data-theme="dark"] { color-scheme: dark; }\n',
  ])("finds no dark theme in %j", async (css) => {
    writeProject({ css: LIGHT + css });
    expect(await report()).not.toContain("scopes");
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["light"]);
  });

  const PREVIEW = ".storybook/preview.ts";
  const template = () =>
    readFileSync(join(root, "templates/storybook/preview.ts"), "utf8");
  const NIGHT =
    "@custom-variant dark (&:is(.night *));\n:root { --background: #fff; }\n.night { --background: #111; }\n";
  const MODE =
    '@custom-variant dark (&:is([data-mode="night"] *));\n:root { --background: #fff; }\n[data-mode="night"] { --background: #111; }\n';

  it.each([
    DARK_CSS,
    DARK_CSS.replace(".dark", ":root.dark"),
    DARK_CSS.replace(".dark", "html.dark"),
    `@custom-variant dark (&:is(.dark *));\n${DARK_CSS}`,
    `@custom-variant dark (&:is([data-theme="dark"] *));\n${DARK_CSS}`,
    ":root { --background: #fff; }\n.dark { color-scheme: dark; }\n",
  ])("sets the class dark for %j", async (css) => {
    writeProject({ css });
    const run = createRun();
    await init({}, { run });
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
    expect(read(PREVIEW)).toBe(template());
    expect(installedPackages(run)).toContain("@storybook/addon-themes@11.0.7");
  });

  it.each([
    [
      DARK_CSS.replace(".dark", '[data-theme="dark"]'),
      `    withThemeByDataAttribute({
      themes: { light: "light", dark: "dark" },
      defaultTheme: "light",
      attributeName: "data-theme",
    }),`,
      { attribute: "data-theme", values: { light: "light", dark: "dark" } },
    ],
    [
      MODE,
      `    withThemeByDataAttribute({
      themes: { light: "light", dark: "night" },
      defaultTheme: "light",
      attributeName: "data-mode",
    }),`,
      { attribute: "data-mode", values: { light: "light", dark: "night" } },
    ],
    // The contrast test measures the rule of the variant, and not .dark.
    [
      `${MODE}.dark { --other: 1; }\n`,
      `    withThemeByDataAttribute({
      themes: { light: "light", dark: "night" },
      defaultTheme: "light",
      attributeName: "data-mode",
    }),`,
      { attribute: "data-mode", values: { light: "light", dark: "night" } },
    ],
    // With "light" for both, the light preview would show the dark theme.
    [
      MODE.replaceAll("night", "light"),
      `    withThemeByDataAttribute({
      themes: { light: "default", dark: "light" },
      defaultTheme: "light",
      attributeName: "data-mode",
    }),`,
      { attribute: "data-mode", values: { light: "default", dark: "light" } },
    ],
    [
      NIGHT,
      `    withThemeByClassName({
      themes: { light: "", dark: "night" },
      defaultTheme: "light",
    }),`,
      { attribute: "class", values: { light: "", dark: "night" } },
    ],
  ])(
    "sets what the theme reads for %j",
    async (css, decorator, themeSwitch) => {
      writeProject({ css });
      const plan = await init({ dryRun: true });
      const first = await init();
      expect(plan.created).toEqual(first.created);
      expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
      const preview = read(PREVIEW);
      expect(preview).toContain(decorator);
      expect(await check(preview, { filepath: "preview.ts" })).toBe(true);
      // The site preview of the studio reads the same file.
      expect(readThemeSwitch(app)).toEqual({ parent: "html", ...themeSwitch });
      expect(first.diagnostics.map(({ id }) => id)).not.toContain(
        "kit.update-available",
      );

      const before = snapshot();
      const second = await init();
      expect([...second.created, ...second.updated, ...second.skipped]).toEqual(
        [],
      );
      expect(snapshot()).toEqual(before);
    },
  );

  it("brings an untouched preview from an older version up to date", async () => {
    writeProject({ css: MODE });
    await init();
    const current = read(PREVIEW);
    expect(current).toContain("data-mode");
    write(PREVIEW, template());
    const config = readDesignKitConfig(app);
    writeDesignKitConfig(app, {
      ...config,
      templateHashes: {
        ...config.templateHashes,
        [PREVIEW]: sha256(template()),
      },
    });
    const { diagnostics } = await init();
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ id: "kit.update-available", file: PREVIEW }),
    );
    await runUpdate(
      {
        ...{ cwd: app, yes: true, json: false, dryRun: false },
        ...{ onPrepare: false, checkComponents: false, applyComponents: false },
      },
      { run: createRun() },
    );
    expect(read(PREVIEW)).toBe(current);
  });

  it("keeps the usual file when the theme cannot be read", async () => {
    writeProject();
    await init();
    for (const css of [":root {", '@import "./app.css" layer(a);\n']) {
      write("src/styles/app.css", css);
      const [, preview] = renderManagedTemplates(app, readDesignKitConfig(app));
      expect(preview).toEqual({ path: PREVIEW, content: template() });
    }
  });

  it("says when no decorator can set the dark theme", async () => {
    writeProject({
      css: "@custom-variant dark (&:is([data-dark] *));\n:root { --background: #fff; }\n[data-dark] { --background: #111; }\n",
    });
    const { diagnostics } = await init();
    expect(readDesignKitConfig(app).colorSchemes).toEqual(["light", "dark"]);
    const found = expect.objectContaining({
      id: "theme.dark-switch",
      severity: "warning",
      file: PREVIEW,
      message: expect.stringContaining("[data-dark]"),
    });
    expect(diagnostics).toContainEqual(found);
    const { colorSchemes: _, ...old } = readDesignKitConfig(app);
    writeDesignKitConfig(app, old);
    const { exitCode, diagnostics: again } = await runDoctor(
      {
        ...{ cwd: app, yes: true, json: false, dryRun: false },
        ...{ strict: true, skipStorybook: true },
      },
      { run: createRun() },
    );
    expect(exitCode).toBe(1);
    expect(again).toContainEqual(found);
    // An edited file may set it.
    write(PREVIEW, `${read(PREVIEW)}// Mine.\n`);
    expect((await init()).diagnostics).not.toContainEqual(found);
  });
});

describe("an alias that tsconfig.json does not have", () => {
  const writeAliases = (aliases: Record<string, string>) =>
    writeJson("components.json", {
      style: "new-york",
      tailwind: { css: "src/styles/app.css" },
      aliases: { ui: "~/components/ui", ...aliases },
    });

  it.each([
    ["ui", "@/components/ui"],
    ["hooks", "@/hooks"],
    ["components", "@/components"],
    ["utils", "@/lib/utils"],
    ["hooks", "#hooks"],
  ])("stops for %s with %s and changes nothing", async (key, alias) => {
    writeProject();
    writeAliases({ [key]: alias });
    const before = snapshot();
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({
      ok: false,
      exitCode: 2,
      diagnostics: [{ id: "components.invalid", file: "components.json" }],
    });
    const { message } = result.diagnostics[0]!;
    expect(message).toContain(`${key} alias "${alias}"`);
    expect(message).toContain("components.json");
    expect(message).toContain("tsconfig.json");
    expect(run).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it("names every such alias at once, also in a dry run", async () => {
    writeProject();
    writeAliases({ ui: "@/ui", hooks: "@/hooks" });
    const { diagnostics } = await init({ dryRun: true });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toMatch(/"@\/ui".*"@\/hooks"/);
  });

  it("goes on when design-kit.json already names the folders", async () => {
    writeProject();
    await init();
    writeAliases({ hooks: "@/hooks" });
    const result = await init();
    expect(result.exitCode).toBe(0);
    // The doctor at the end of init names the alias.
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "components.invalid",
        severity: "warning",
        message: expect.stringContaining('hooks alias "@/hooks"'),
      }),
    );
  });

  it("accepts utils from a package that the app has", async () => {
    writeProject({
      packageJson: {
        dependencies: { "@acme/ui": "workspace:*" },
        devDependencies: { vite: "8.4.4" },
      },
    });
    writeAliases({ utils: "@acme/ui/lib/utils" });
    expect((await init()).exitCode).toBe(0);
  });

  it.each([
    { "#ui": "./src/parts/ui", "#hooks": "./src/parts/hooks" },
    { "#ui/*": "./src/parts/ui/*", "#hooks/*": "./src/parts/hooks/*.ts" },
    { "#*": { types: "./types/*", default: "./src/parts/*" } },
  ])("takes the folders from the package imports %j", async (imports) => {
    writeProject({ packageJson: { imports } });
    writeAliases({ ui: "#ui", hooks: "#hooks" });
    const { exitCode, diagnostics } = await init();
    expect(exitCode).toBe(0);
    expect(diagnostics.map(({ id }) => id)).not.toContain("components.invalid");
    expect(JSON.parse(read("design-kit.json"))).toMatchObject({
      paths: { ui: "src/parts/ui", hooks: "src/parts/hooks" },
    });
  });

  const strictDoctor = () =>
    runDoctor(
      {
        ...{ cwd: app, yes: true, json: false, dryRun: false },
        ...{ strict: true, skipStorybook: true },
      },
      { run: createRun() },
    );
  const invalidAliases = (diagnostics: CommandResult["diagnostics"]) =>
    diagnostics.filter(({ id }) => id === "components.invalid");
  const INDEX = {
    "#ui": "./src/parts/ui/index.ts",
    "#hooks": "./src/parts/hooks/index.ts",
  };

  it.each([
    INDEX,
    {
      ...INDEX,
      "#ui/*.js": "./src/parts/ui/*.tsx",
      "#hooks/*.js": "./src/parts/hooks/*.ts",
    },
    {
      "#ui": "./src/index.ts",
      "#ui/*": "./src/parts/ui/*.tsx",
      "#hooks/*": "./src/parts/hooks/*.ts",
    },
  ])("uses the folder behind the file of an entry in %j", async (imports) => {
    writeProject({ packageJson: { imports } });
    writeAliases({ ui: "#ui", hooks: "#hooks" });
    write("src/index.ts", "export {};\n");
    write("src/parts/ui/index.ts", 'export * from "./button";\n');
    write(
      "src/parts/ui/button.tsx",
      "export const Button = () => <button />;\n",
    );
    const plan = await init({ dryRun: true });
    const first = await init();
    expect(first.exitCode).toBe(0);
    expect(plan.created).toEqual(first.created);
    expect(readDesignKitConfig(app)).toMatchObject({
      paths: { ui: "src/parts/ui", hooks: "src/parts/hooks" },
      storyCoverage: { exclude: ["src/parts/ui/button.tsx"] },
    });
    const before = snapshot();
    const second = await init();
    expect(second).toMatchObject({ exitCode: 0, created: [], updated: [] });
    expect(snapshot()).toEqual(before);

    // doctor finds what it finds with the entries that the README names. `add`
    // writes the relative import when the alias does not lead to the file.
    const DIALOG = "src/parts/ui/dialog.tsx";
    const dialog = (specifier: string) =>
      `import { Button } from "${specifier}";\nexport const Dialog = () => <Button />;\n`;
    write(DIALOG, dialog("./button"));
    const strict = await strictDoctor();
    expect(invalidAliases(strict.diagnostics)).toEqual([]);
    const manifest = JSON.parse(read("package.json")) as { imports: object };
    const others = Object.entries(manifest.imports).filter(
      ([key]) => !/^#(ui|hooks)/.test(key),
    );
    writeJson("package.json", {
      ...manifest,
      imports: {
        ...Object.fromEntries(others),
        "#ui/*": "./src/parts/ui/*.tsx",
        "#hooks/*": "./src/parts/hooks/*.ts",
      },
    });
    write(DIALOG, dialog("#ui/button"));
    const usual = await strictDoctor();
    expect(strict.diagnostics).toEqual(usual.diagnostics);
    expect(strict.exitCode).toBe(usual.exitCode);
  });

  it.each([
    ["ui", { "#ui": "./src/ui.ts" }, "the file src/ui.ts"],
    [
      "ui",
      { "#ui/*.js": "./src/parts/ui/*.tsx" },
      'Add the entry "#ui/*": "./src/parts/ui/*.tsx"',
    ],
    [
      "hooks",
      { "#hooks/*.js": "./src/hooks/*.ts" },
      'Add the entry "#hooks/*": "./src/hooks/*.ts"',
    ],
    [
      "components",
      { "#components/*.js": "./src/components/*.tsx" },
      'Add the entry "#components/*": "./src/components/*.tsx"',
    ],
  ])("says what to write for %s with %j", async (key, imports, text) => {
    writeProject({ packageJson: { imports } });
    writeAliases({ [key]: `#${key}` });
    const before = snapshot();
    for (const dryRun of [true, false]) {
      const result = await init({ dryRun });
      expect(result).toMatchObject({ ok: false, exitCode: 2 });
      expect(result.diagnostics[0]?.message).toContain(text);
      expect(snapshot()).toEqual(before);
    }

    // In an app that is set up already, doctor says the same.
    writeAliases({});
    await init();
    writeAliases({ [key]: `#${key}` });
    const { exitCode, diagnostics } = await strictDoctor();
    expect(exitCode).toBe(1);
    expect(invalidAliases(diagnostics)).toEqual([
      expect.objectContaining({
        // The ui folder is always an error. shadcn stops at the other two.
        severity: "error",
        message: expect.stringContaining(text),
      }),
    ]);
  });

  it("stops when design-kit.json names the index file as a folder", async () => {
    writeProject({ packageJson: { imports: INDEX } });
    writeAliases({ ui: "#ui", hooks: "#hooks" });
    write("src/parts/ui/index.ts", "export {};\n");
    await init();
    // An earlier version wrote this path, and then failed.
    const config = readDesignKitConfig(app);
    writeDesignKitConfig(app, {
      ...config,
      paths: { ...config.paths, ui: "src/parts/ui/index.ts" },
    });
    const before = snapshot();
    const result = await init();
    expect(result).toMatchObject({
      ok: false,
      exitCode: 2,
      diagnostics: [
        {
          id: "config.invalid",
          file: "design-kit.json",
          message: expect.stringMatching(
            /paths\.ui.*src\/parts\/ui\/index\.ts.*"src\/parts\/ui"/,
          ),
        },
      ],
    });
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ["utils", "#lib/utlis"],
    ["components", "#component"],
    // Design-Kit cannot use a folder of another package.
    ["ui", "#shared"],
  ])("stops for %s with %s, which no import has", async (key, alias) => {
    writeProject({
      packageJson: {
        imports: {
          "#lib/utils": "./src/lib/utils.ts",
          "#components/*": "./src/components/*",
          "#shared/*": "@acme/ui/*",
        },
      },
    });
    writeAliases({ [key]: alias });
    const before = snapshot();
    const { exitCode, diagnostics } = await init();
    expect(exitCode).toBe(2);
    expect(diagnostics[0]?.message).toContain(`${key} alias "${alias}"`);
    expect(diagnostics[0]?.message).toContain("imports in package.json");
    expect(snapshot()).toEqual(before);
  });
});

describe("an app with its own styles and no components.json", () => {
  const OWN_CSS = `@import "tailwindcss";\n${DARK_CSS}`;
  const writeStyledProject = (
    changes: Parameters<typeof writeProject>[0] = {},
  ) => {
    writeProject({ css: OWN_CSS, ...changes });
    rmSync(join(app, "components.json"));
  };

  it("writes components.json and leaves the styles alone", async () => {
    writeStyledProject();
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(JSON.stringify(run.mock.calls)).not.toContain("shadcn@");
    expect(read("src/styles/app.css")).toBe(OWN_CSS);
    expect(JSON.parse(read("components.json"))).toEqual({
      $schema: "https://ui.shadcn.com/schema.json",
      style: "base-nova",
      rsc: false,
      tsx: true,
      tailwind: {
        config: "",
        css: "src/styles/app.css",
        baseColor: "neutral",
        cssVariables: true,
      },
      iconLibrary: "lucide",
      aliases: {
        components: "~/components",
        ui: "~/components/ui",
        lib: "~/lib",
        utils: "~/lib/utils",
        hooks: "~/hooks",
      },
    });
    expect(readDesignKitConfig(app)).toMatchObject({
      colorSchemes: ["light", "dark"],
      paths: { theme: "src/styles/app.css", ui: "src/components/ui" },
    });
    expect(result.nextSteps.join("\n")).toContain(
      "Check components.json. init used the CSS file src/styles/app.css",
    );
  });

  it("plans the same files in a dry run", async () => {
    writeStyledProject();
    const before = snapshot();
    const plan = await init({ dryRun: true });
    expect(snapshot()).toEqual(before);
    const result = await init();
    expect(plan.created).toContain("components.json");
    expect(plan.created).toEqual(result.created);
  });

  it("needs no download", async () => {
    writeStyledProject();
    expect(await init({ install: false })).toMatchObject({ exitCode: 0 });
    expect(exists("components.json")).toBe(true);
  });

  it("uses a cn helper that exists, server components, and a root alias", async () => {
    writeStyledProject({
      packageJson: { devDependencies: { vinext: "1.0.1" } },
    });
    writeJson("tsconfig.json", {
      compilerOptions: {
        paths: { "#ui/*": ["../ui/*"], "@/*": ["./*"] },
      },
    });
    write("lib/cn.ts", "export const cn = () => '';\n");
    await init();
    expect(JSON.parse(read("components.json"))).toMatchObject({
      rsc: true,
      aliases: { ui: "@/components/ui", utils: "@/lib/cn" },
    });
  });

  it("counts a theme in an imported file as its own", async () => {
    writeStyledProject({
      css: '@import "tailwindcss";\n@import "./theme.css";\n',
    });
    write("src/styles/theme.css", DARK_CSS);
    const run = createRun();
    expect(await init({}, { run })).toMatchObject({ exitCode: 0 });
    expect(JSON.stringify(run.mock.calls)).not.toContain("shadcn@");
  });

  it("ignores packages, built files, and rules of one component", async () => {
    writeStyledProject({ css: BARE_CSS });
    write("node_modules/theme/index.css", OWN_CSS);
    write("dist/app.css", OWN_CSS);
    write(".vinext/app.css", OWN_CSS);
    write("out/app.css", DARK_CSS);
    write("src/card.module.css", ".card { --pad: 4px; padding: var(--pad); }");
    const run = createRun();
    await init({}, { run });
    expect(run.mock.calls[0]?.[1]).toContain("shadcn@4.24.1");
  });

  it.each([
    ".logo { --logo-size: 6rem; width: var(--logo-size); }",
    ".logo { --logo-size: 6rem; }\n@media (width > 40rem) { .logo { --logo-size: 8rem; } }\n.logo img, .logo__mark { width: var(--logo-size); }",
    "@layer components { .logo { --logo-size: 6rem; & img { width: var(--logo-size); } } }",
  ])("runs shadcn init beside a variable of one component: %s", async (css) => {
    writeStyledProject({ css: BARE_CSS });
    write("src/App.css", css);
    const run = createRun();
    await init({}, { run });
    expect(run.mock.calls[0]?.[1]).toContain("shadcn@4.24.1");
  });

  it.each([
    ".app { --size: 6rem; }\n.card { width: var(--size); }",
    ".app { --size: 6rem; }",
    ".app, body { --size: 6rem; width: var(--size); }",
    ".night { --size: 1px; }\n.card { --size: 6rem; width: var(--size); }",
    ".dark { --size: 6rem; width: var(--size); }",
    ":root { --size: 6rem; }\n.card { width: var(--size); }",
  ])("stops for a variable of more than one component: %s", async (css) => {
    writeStyledProject({ css: BARE_CSS });
    write("src/App.css", css);
    const result = await init();
    expect(result.exitCode).toBe(2);
    expect(result.diagnostics[0]?.message).toContain(
      "the variables are in src/App.css",
    );
  });

  it("stops for @theme in a CSS module, which shadcn would override", async () => {
    writeStyledProject({ css: BARE_CSS });
    write("src/card.module.css", "@theme { --color-primary: #c00; }");
    const run = createRun();
    const result = await init({}, { run });
    expect(result.exitCode).toBe(2);
    expect(result.diagnostics[0]?.message).toContain(
      "the variables are in src/card.module.css",
    );
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    [
      "several files import Tailwind CSS",
      () => write("src/admin.css", OWN_CSS),
      "src/admin.css, src/styles/app.css",
    ],
    [
      "several files import Tailwind CSS and hold no design",
      () => {
        write("src/styles/app.css", BARE_CSS);
        write("src/admin.css", BARE_CSS);
      },
      "src/admin.css, src/styles/app.css",
    ],
    [
      "a CSS module imports it too",
      () => {
        write("src/styles/app.css", BARE_CSS);
        write(
          "src/App.module.css",
          '@import "tailwindcss";\n.app { margin: 0 }',
        );
      },
      "src/App.module.css, src/styles/app.css",
    ],
    [
      "shadcn could choose a file with the import in a comment",
      () => {
        write("src/styles/app.css", BARE_CSS);
        write("src/admin.scss", '/* @import "tailwindcss"; */\n$a: 1px;');
      },
      "shadcn may change src/admin.scss",
    ],
    [
      "the variables are in a file that the entry does not import",
      () => {
        write("src/styles/app.css", BARE_CSS);
        write("src/styles/theme.css", DARK_CSS);
      },
      "the variables are in src/styles/theme.css",
    ],
    [
      "another file has a dark theme",
      () => {
        write("src/styles/app.css", BARE_CSS);
        write("src/styles/dark.css", ".dark { --background: #111; }");
      },
      "the variables are in src/styles/dark.css",
    ],
    [
      "shadcn does not find the import",
      () => write("src/styles/app.css", '@import  "tailwindcss";\n'),
      "shadcn does not find the import in src/styles/app.css",
    ],
    [
      "the file is too deep for shadcn",
      () => {
        rmSync(join(app, "src/styles/app.css"));
        write("src/a/b/c/d/app.css", BARE_CSS);
      },
      "shadcn does not find the import in src/a/b/c/d/app.css",
    ],
    [
      "no file imports Tailwind CSS",
      () => {
        write("src/styles/app.css", DARK_CSS);
        const { devDependencies, ...others } = readPackage();
        writeJson("package.json", {
          ...others,
          devDependencies: { ...devDependencies, tailwindcss: "4.3.0" },
        });
      },
      "No CSS file of the app imports Tailwind CSS",
    ],
    [
      "tsconfig.json has no alias",
      () => writeJson("tsconfig.json", {}),
      "tsconfig.json has no import alias",
    ],
  ])("changes nothing when %s", async (_name, change, message) => {
    writeStyledProject();
    change();
    const before = snapshot();
    const run = createRun();
    const result = await init({}, { run });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]?.message).toContain(message);
    expect(run).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it.each([
    [
      "the import in a comment of another file",
      () => write("src/admin.css", '/* @import "tailwindcss"; */\n'),
    ],
    [
      "imports of parts of Tailwind CSS",
      () =>
        write(
          "src/styles/app.css",
          '@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css";\n',
        ),
    ],
  ])("writes components.json with %s", async (_name, change) => {
    writeStyledProject();
    change();
    const run = createRun();
    expect(await init({}, { run })).toMatchObject({ ok: true });
    expect(JSON.stringify(run.mock.calls)).not.toContain("shadcn@");
    expect(JSON.parse(read("components.json"))).toMatchObject({
      tailwind: { css: "src/styles/app.css" },
    });
  });

  // Windows does not allow this name.
  it.skipIf(process.platform === "win32")(
    "reads a file with a backslash in its name",
    async () => {
      writeStyledProject({ css: BARE_CSS });
      write("src/aaa/design.css", "");
      write("src/aaa\\design.css", OWN_CSS);
      const result = await init();
      expect(result.exitCode).toBe(2);
      expect(result.diagnostics[0]?.message).toContain(
        "src/aaa\\design.css, src/styles/app.css",
      );
    },
  );

  it("uses the first alias of the source folder, as shadcn does", async () => {
    writeStyledProject();
    writeJson("tsconfig.json", {
      compilerOptions: { paths: { "@/*": ["./*"], "~/*": ["./src/*"] } },
    });
    await init();
    expect(JSON.parse(read("components.json"))).toMatchObject({
      aliases: { ui: "@/components/ui" },
    });
  });

  it("uses the theme file of an existing design-kit.json", async () => {
    writeStyledProject({ css: BARE_CSS });
    write("src/admin.css", BARE_CSS);
    writeJson("components.json", {
      tailwind: { css: "src/styles/app.css" },
      aliases: { ui: "~/components/ui" },
    });
    await init();
    rmSync(join(app, "components.json"));
    const run = createRun();
    expect(await init({}, { run })).toMatchObject({ ok: true });
    expect(JSON.stringify(run.mock.calls)).not.toContain("shadcn@");
    expect(JSON.parse(read("components.json"))).toMatchObject({
      tailwind: { css: "src/styles/app.css" },
    });
  });

  it("writes nothing when the theme file cannot be parsed", async () => {
    writeStyledProject({ css: '@import "tailwindcss";\n:root {' });
    const before = snapshot();
    expect(await init()).toMatchObject({ exitCode: 2 });
    expect(snapshot()).toEqual(before);
  });
});

describe("the library of the components", () => {
  const RADIX = 'import { Dialog } from "radix-ui";\n';
  const ARIA = 'import { Button } from "react-aria-components";\n';
  const BASE = 'import { Combobox } from "@base-ui/react/combobox";\n';
  const STYLED = `@import "tailwindcss";\n${DARK_CSS}`;
  const writeAppWith = (files: Record<string, string>, css = BARE_CSS) => {
    writeProject({ css });
    rmSync(join(app, "components.json"));
    for (const [path, text] of Object.entries(files)) write(path, text);
  };
  /** The base that a dry run names, and the style that init writes itself. */
  const readBases = async (options: Partial<InitOptions> = {}) => {
    const plan = await init({ dryRun: true, ...options });
    write("src/styles/app.css", STYLED);
    const result = await init(options);
    return {
      plan: plan.nextSteps.join("\n"),
      style: result.ok
        ? (JSON.parse(read("components.json")) as { style: string }).style
        : null,
    };
  };

  // The list and the text are those of 0.6.0.
  it("gives an app with Radix the same files as before", async () => {
    writeAppWith({ "src/dialog.tsx": RADIX }, STYLED);
    const before = Object.keys(snapshot());
    await init();
    expect(
      Object.keys(snapshot()).filter((path) => !before.includes(path)),
    ).toEqual([
      ".agents/skills/design-prototype/SKILL.md",
      ".agents/skills/design-system/SKILL.md",
      ".claude/skills/design-prototype/SKILL.md",
      ".claude/skills/design-system/SKILL.md",
      ".storybook/main.ts",
      ".storybook/manager.ts",
      ".storybook/preview.ts",
      "AGENTS.md",
      "components.json",
      "design-kit.json",
      "src/components/ui-draft/.gitkeep",
      "src/components/ui/.gitkeep",
      "src/design/Foundations.mdx",
      "src/design/contrast.ts",
      "src/design/design-kit.test.ts",
    ]);
    expect(JSON.parse(read("components.json"))).toEqual({
      $schema: "https://ui.shadcn.com/schema.json",
      style: "radix-nova",
      rsc: false,
      tsx: true,
      tailwind: {
        config: "",
        css: "src/styles/app.css",
        baseColor: "neutral",
        cssVariables: true,
      },
      iconLibrary: "lucide",
      aliases: {
        components: "~/components",
        ui: "~/components/ui",
        lib: "~/lib",
        utils: "~/lib/utils",
        hooks: "~/hooks",
      },
    });

    const written = read("components.json");
    await init();
    expect(read("components.json")).toBe(written);
  });

  it.each<[string, Record<string, string>, ShadcnBase, string]>([
    ["no components", {}, "base", "Base UI"],
    ["Radix", { "src/dialog.tsx": RADIX }, "radix", "Radix"],
    [
      "a package of Radix in another folder",
      { "lib/slot.ts": 'export * from "@radix-ui/react-slot";\n' },
      "radix",
      "Radix",
    ],
    ["Aria", { "src/button.tsx": ARIA }, "aria", "React Aria"],
    ["Base UI", { "src/combobox.tsx": BASE }, "base", "Base UI"],
    [
      "UI SDK",
      { "src/a.tsx": 'import { Button } from "@ui-sdk/react/button";\n' },
      "ui-sdk",
      "UI SDK",
    ],
    [
      "Radix and the combobox of shadcn, which imports Base UI",
      { "src/dialog.tsx": RADIX, "src/combobox.tsx": BASE },
      "radix",
      "Radix",
    ],
    [
      "Radix only in a comment, a package, and built files",
      {
        "src/note.ts": `// ${RADIX}`,
        "node_modules/x/index.js": RADIX,
        "dist/index.js": RADIX,
        "deck/package.json": "{}",
        "deck/a.tsx": RADIX,
      },
      "base",
      "Base UI",
    ],
  ])("is the one of an app with %s", async (_name, files, base, name) => {
    writeAppWith(files);
    const { plan, style } = await readBases();
    expect(plan).toContain(`The components are for ${name}.`);
    expect(style).toBe(`${base}-nova`);
  });

  it("passes it to shadcn init", async () => {
    writeAppWith({ "src/button.tsx": ARIA });
    const run = createRun();
    await init({}, { run });
    const [, args = []] = run.mock.calls[0]!;
    expect(args[args.indexOf("--base") + 1]).toBe("aria");
  });

  it("asks about two of them, and --base answers", async () => {
    writeAppWith({ "src/dialog.tsx": RADIX, "src/button.tsx": ARIA });
    const before = snapshot();
    const run = createRun();
    const stopped = await init({}, { run });
    expect(stopped).toMatchObject({
      exitCode: 2,
      diagnostics: [
        {
          id: "init.missing-flag",
          message: expect.stringContaining("--base radix or --base aria"),
        },
      ],
    });
    expect(run).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    expect((await init({ base: "base" })).diagnostics[0]?.id).toBe(
      "init.wrong-base",
    );
    expect(snapshot()).toEqual(before);

    const selectBase = vi.fn(async () => "aria" as const);
    const plan = await init(
      { yes: false, dryRun: true },
      {
        terminal: { env: {}, stdinIsTTY: true, stdoutIsTTY: true },
        selectBase,
      },
    );
    expect(selectBase).toHaveBeenCalledWith(["radix", "aria"]);
    expect(plan.nextSteps.join("\n")).toContain("for React Aria.");
    expect((await readBases({ base: "radix" })).style).toBe("radix-nova");
  });

  it("does not change with --base", async () => {
    writeAppWith({ "src/dialog.tsx": RADIX }, STYLED);
    const before = snapshot();
    expect(await init({ base: "base" })).toMatchObject({
      exitCode: 2,
      diagnostics: [{ id: "init.wrong-base" }],
    });
    expect(snapshot()).toEqual(before);
    expect(await init({ base: "radix" })).toMatchObject({ exitCode: 0 });
    const components = read("components.json");
    expect(await init({ base: "base" })).toMatchObject({
      exitCode: 2,
      diagnostics: [{ id: "init.wrong-base", file: "components.json" }],
    });
    expect(await init({ base: "radix" })).toMatchObject({ exitCode: 0 });
    expect(await init()).toMatchObject({ exitCode: 0 });
    expect(read("components.json")).toBe(components);
  });

  it("needs Tailwind CSS", async () => {
    writeAppWith({}, DARK_CSS);
    writeJson("package.json", { devDependencies: { vite: "8.4.4" } });
    expect(await init({ base: "base" })).toMatchObject({
      exitCode: 2,
      diagnostics: [{ id: "init.no-tailwind" }],
    });
  });
});

describe("--dry-run", () => {
  it("lists the changes of a real run and writes nothing", async () => {
    writeProject({ css: CUSTOM_CSS });
    const before = snapshot();
    const run = createRun();
    const plan = await init({ dryRun: true }, { run });
    expect(snapshot()).toEqual(before);
    expect(run).not.toHaveBeenCalled();

    const result = await init();
    expect(plan.created).toEqual(result.created);
    expect([...plan.updated].sort()).toEqual([...result.updated].sort());
  });

  it.each([
    [{ "@app/*": ["app/*"], "@/*": ["./src/*"] }, "src/components/ui"],
    [{ "@/*": ["src/*"] }, "src/components/ui"],
    [{ "@/*": ["./src/*"], "~/*": ["./*"] }, "src/components/ui"],
  ])("names the folder that shadcn picks for %j", async (aliases, folder) => {
    writeProject({ css: BARE_CSS });
    rmSync(join(app, "components.json"));
    writeJson("tsconfig.json", { compilerOptions: { paths: aliases } });
    const plan = await init({ dryRun: true });
    expect(plan.created).toContain(`${folder}/.gitkeep`);
  });

  it("uses the paths that shadcn init would write", async () => {
    writeProject({ css: BARE_CSS });
    rmSync(join(app, "components.json"));
    writeJson("tsconfig.json", {
      compilerOptions: { paths: { "@/*": ["./*"] } },
    });
    const before = snapshot();
    const plan = await init({ dryRun: true });
    expect(plan.exitCode).toBe(0);
    expect(plan.created).toContain("components.json");
    expect(plan.created).toContain("components/ui/.gitkeep");
    expect(plan.nextSteps.join("\n")).toContain(
      'A real run starts "shadcn init" with the preset nova.',
    );
    expect(snapshot()).toEqual(before);
  });
});

describe("design-kit init", () => {
  it("asks for components and skips the workflow prompt in a Git repository", async () => {
    expect(spawnSync("git", ["init", "--quiet", app]).status).toBe(0);
    writeProject();
    prompts.confirm.mockClear();
    const selectComponents = vi.fn(async () => []);
    const result = await init(
      { yes: false, components: undefined },
      {
        terminal: { env: {}, stdinIsTTY: true, stdoutIsTTY: true },
        selectComponents,
      },
    );
    expect(result).toMatchObject({ ok: true });
    expect(selectComponents).toHaveBeenCalledOnce();
    expect(prompts.confirm).not.toHaveBeenCalled();
    expect(exists(".github")).toBe(false);
  });

  const runInitCli = async (...args: string[]) => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out.push(String(text));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const runAdd = vi.fn(async () => emptyResult("add"));
    const exitCode = await runCli(["init", "--cwd", app, ...args], { runAdd });
    process.exitCode = undefined;
    vi.restoreAllMocks();
    return { exitCode, stdout: out.join(""), runAdd };
  };

  it("prints only the JSON result to stdout", async () => {
    writeProject();
    const { exitCode, stdout } = await runInitCli(
      "--json",
      "--dry-run",
      "--components",
      "button, card",
    );
    expect(exitCode).toBe(0);
    const result = JSON.parse(stdout) as unknown;
    expect(stdout).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(result).toMatchObject({ command: "init", ok: true });
  });

  it.each([
    [[], "design-kit update --on-prepare"],
    [["--no-prepare"], undefined],
  ])("adds the prepare script with %j", async (flags, prepare) => {
    writeProject();
    // Without this file, the doctor step starts pnpm to find ESLint.
    write("node_modules/.bin/eslint", "");
    await runInitCli(
      "--components",
      "none",
      "--no-install",
      "--no-skills",
      ...flags,
    );
    expect(readPackage().scripts.prepare).toBe(prepare);
  });

  it("defers add with --no-install --json", async () => {
    writeProject();
    const { exitCode, stdout, runAdd } = await runInitCli(
      "--components",
      "menu",
      "--no-install",
      "--dry-run",
      "--json",
    );
    expect(exitCode).toBe(0);
    expect(runAdd).not.toHaveBeenCalled();
    expect((JSON.parse(stdout) as CommandResult).nextSteps).toContain(
      "Install starter components: pnpm exec design-kit add menu",
    );
  });

  it.each([
    ["dark", ["dark"]],
    ["light", ["light"]],
    ["light,dark", ["light", "dark"]],
    [" dark , light ", ["light", "dark"]],
  ])("accepts --color-schemes %j", async (value, expected) => {
    writeProject();
    write("node_modules/.bin/eslint", "");
    const { exitCode } = await runInitCli(
      "--components",
      "none",
      "--no-install",
      "--no-skills",
      "--color-schemes",
      value,
    );
    expect(exitCode).toBe(0);
    expect(readDesignKitConfig(app).colorSchemes).toEqual(expected);
  });

  it.each([
    [["--disable-telemetry"], true],
    [[], undefined],
  ])("passes %j to design-kit.json", async (flags, expected) => {
    writeProject();
    write("node_modules/.bin/eslint", "");
    const { exitCode } = await runInitCli(
      "--components",
      "none",
      "--no-install",
      "--no-skills",
      ...flags,
    );
    expect(exitCode).toBe(0);
    expect(readDesignKitConfig(app).disableTelemetry).toBe(expected);
  });

  it("exits 130 and writes nothing when the user cancels the color schemes", async () => {
    writeProject();
    const before = snapshot();
    vi.stubEnv("CI", undefined);
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
    const streams = [process.stdin, process.stdout];
    const states = streams.map((stream) => stream.isTTY);
    prompts.multiselect.mockResolvedValueOnce(Symbol("cancel"));
    try {
      for (const stream of streams) stream.isTTY = true;
      expect(await runInitCli("--components", "none")).toMatchObject({
        exitCode: 130,
        stdout: "",
      });
    } finally {
      streams.forEach((stream, index) => {
        stream.isTTY = states[index]!;
      });
      vi.unstubAllEnvs();
    }
    expect(prompts.multiselect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "Which color schemes does this app support?",
        options: [{ value: "light" }, { value: "dark" }],
        initialValues: ["light", "dark"],
        required: true,
      }),
    );
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ["--color-schemes", ""],
    ["--color-schemes", "light,"],
    ["--color-schemes", "sepia"],
    ["--color-schemes", "dark,dark"],
    ["--color-schemes", "light,dark,light"],
    ["--framework", " "],
    ["--custom-tokens", "maybe"],
    ["--package-manager", "deno"],
    ["--components", ","],
    ["--unknown"],
  ])("exits 2 for %s %s", async (...args) => {
    writeProject();
    expect(await runInitCli("--yes", ...args)).toMatchObject({
      exitCode: 2,
      stdout: "",
    });
  });
});

describe("--json with arguments that Commander handles", () => {
  const runJson = async (...argv: string[]) => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out.push(String(text));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const exitCode = await runCli(argv, {});
    const processExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    const stdout = out.join("");
    const result = JSON.parse(stdout) as CommandResult;
    expect(stdout).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(result.exitCode).toBe(exitCode);
    expect(processExitCode).toBe(exitCode);
    expect(Object.keys(result).sort()).toEqual(
      Object.keys(emptyResult("add")).sort(),
    );
    return result;
  };

  it.each<[string, string[], string]>([
    ["add", ["add", "--json"], "missing required argument 'component'"],
    ["promote", ["--json", "promote"], "unknown option '--json'"],
    ["init", ["init", "--framework", "", "--json"], "--framework"],
    ["init", ["init", "--json", "--components", ","], "separated by commas"],
    [
      "init",
      ["init", "--json", "--color-schemes", "dark,dark"],
      "name each scheme once",
    ],
    ["skill", ["skill", "--json"], "unknown option '--json'"],
    ["doctor", ["nothing", "--json"], "unknown option '--json'"],
  ])("reports a wrong argument of %s: %j", async (command, argv, message) => {
    expect(await runJson(...argv)).toMatchObject({
      command,
      ok: false,
      exitCode: 2,
      diagnostics: [
        {
          id: "cli.invalid-arguments",
          severity: "error",
          message: expect.stringContaining(message),
        },
      ],
      nextSteps: [],
    });
  });

  it.each<[string, string[], string]>([
    ["promote", ["promote", "--json", "--help"], "Usage: design-kit promote"],
    ["doctor", ["--help", "--json"], "Usage: design-kit"],
    ["doctor", ["--version", "--json"], KIT_VERSION],
  ])(
    "puts the help or version of %s in the result: %j",
    async (command, argv, text) => {
      expect(await runJson(...argv)).toMatchObject({
        command,
        ok: true,
        exitCode: 0,
        diagnostics: [],
        nextSteps: [expect.stringContaining(text)],
      });
    },
  );

  it("still prints plain help without --json", async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out.push(String(text));
      return true;
    });
    const exitCode = await runCli(["promote", "--help"], {});
    vi.restoreAllMocks();
    expect(exitCode).toBe(0);
    expect(out.join("")).toMatch(/^Usage: design-kit promote/);
  });
});
