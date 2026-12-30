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
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import {
  findStorybookFramework,
  storybookUsesVite,
} from "../../src/core/storybook-framework";
import { detectFramework, findPlugin } from "../../src/plugins";
import { readPages } from "../../src/review/site-pages";

const root = fileURLToPath(new URL("../..", import.meta.url));
let app: string;

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-plugins-")));
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

function write(path: string, content: unknown) {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(
    join(app, path),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

describe("the plugin of an app", () => {
  it.each([
    [{ vite: "npm:@voidzero-dev/vite-plus-core@1.3.0" }],
    [{ "vite-plus": "1.3.0" }],
  ])("requires TanStack Router with Vite+: %j", (devDependencies) => {
    write("package.json", { devDependencies });
    expect(detectFramework(app)).toBeNull();
    write("package.json", {
      devDependencies,
      dependencies: { "@tanstack/react-router": "1.168.0" },
    });
    expect(detectFramework(app)).toBe("vite");
  });

  it("does not exist for another name, or without a name", () => {
    expect(findPlugin("vinext")?.name).toBe("vinext");
    expect(findPlugin("toString")).toBeNull();
    expect(findPlugin(undefined)).toBeNull();
  });

  it.each([undefined, "sveltekit"])(
    "gives no list of pages for the framework %s",
    (framework) => {
      write("src/routes/index.tsx", "export const Route = 1;");
      const paths = { ...DEFAULT_PATHS, theme: "src/app.css" };
      expect(readPages(app, { framework, paths })).toBeNull();
    },
  );
});

/** Every file that a file of the source imports, except for types. */
function importsOf(file: string, found = new Set<string>()): Set<string> {
  if (found.has(file)) return found;
  found.add(file);
  const text = readFileSync(file, "utf8");
  const specifiers = text.matchAll(
    /^(?:import|export)(?! type )[^;]*?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']/gm,
  );
  for (const [, first, second] of specifiers) {
    const path = resolve(dirname(file), first ?? second ?? "");
    const source = ["", ".ts", ".tsx", "/index.ts"]
      .map((end) => path + end)
      .find((name) => /\.tsx?$/.test(name) && existsSync(name));
    if (source) importsOf(source, found);
  }
  return found;
}

it("keeps the plugins out of the code that the gate loads", () => {
  const gate = join(root, "src/gate");
  const found = new Set<string>();
  for (const file of readdirSync(gate, { recursive: true, encoding: "utf8" }))
    if (/\.tsx?$/.test(file)) importsOf(join(gate, file), found);
  expect(found).toContain(join(root, "src/core/config.ts"));
  expect(
    [...found].filter((file) => file.startsWith(join(root, "src/plugins"))),
  ).toEqual([]);
});

describe("the framework of Storybook", () => {
  it.each([
    [`export default { framework: "@storybook/html-vite" };`],
    [`export default { framework: { name: '@storybook/html-vite' } };`],
    [`export default { framework: "@storybook/html-vite" as const };`],
    [
      `export default { framework: { name: getAbsolutePath("@storybook/html-vite/package.json") as string } } satisfies StorybookConfig;`,
    ],
    [
      `const framework = ({ name: ("@storybook/html-vite") } as const); const config = { framework }; export default (config satisfies StorybookConfig);`,
    ],
    [
      `export default { addons: [{ options: { framework: "@acme/other" } }], framework: "@storybook/html-vite" };`,
    ],
    [
      `export default { framework: { name: getAbsolutePath("@storybook/html-vite"), options: {} } };`,
    ],
    [
      `// framework: "@storybook/react-vite"\nexport default createStorybookMain({ framework: "@storybook/html-vite" });`,
    ],
    [`export default defineMain({ framework: "@storybook/html-vite" });`],
    [
      `export default withTheme(defineMain({ framework: { name: "@storybook/html-vite" } }), {});`,
    ],
    [
      `export default { framework: { name: dirname(require.resolve(join("@storybook/html-vite", "package.json"))) } };`,
    ],
  ])("comes from the config: %s", (text) => {
    write(".storybook/main.ts", text);
    write("package.json", {
      devDependencies: { "@storybook/react-vite": "11.0.7" },
    });
    expect(findStorybookFramework(app)).toBe("@storybook/html-vite");
  });

  it("does not take a framework from addon options", () => {
    write(
      ".storybook/main.ts",
      'export default { addons: [{ options: { framework: "@acme/other" } }] };',
    );
    write("package.json", {});
    expect(findStorybookFramework(app)).toBeNull();
  });

  it("is React with Vite for the entry that loads it", () => {
    write(
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookMain();',
    );
    write("package.json", {});
    expect(findStorybookFramework(app)).toBe("@storybook/react-vite");
  });

  it.each([
    ["@storybook/vue3-vite"],
    ["@storybook/angular"],
    ["@storybook/sveltekit"],
    ["storybook-solidjs-vite"],
    ["@storybook/web-components-vite"],
  ])("comes from package.json: %s", (name) => {
    write("package.json", {
      devDependencies: {
        ...{ storybook: "11.0.7", "@storybook/addon-docs": "11.0.7" },
        ...{ "@storybook/builder-vite": "11.0.7", [name]: "11.0.7" },
      },
    });
    expect(findStorybookFramework(app)).toBe(name);
  });

  it("does not exist without Storybook", () => {
    write("package.json", { dependencies: { vue: "3.6.0" } });
    expect(findStorybookFramework(app)).toBeNull();
  });

  it("uses Vite when its package needs the builder for Vite", () => {
    const manifest = (name: string, dependencies: Record<string, string>) =>
      write(`node_modules/${name}/package.json`, { name, dependencies });
    manifest("@acme/framework", { "@storybook/builder-vite": "11.0.7" });
    manifest("@acme/framework-old", {
      "@storybook/builder-webpack5": "11.0.7",
    });
    expect(storybookUsesVite(app, "@acme/framework")).toBe(true);
    expect(storybookUsesVite(app, "@acme/framework-old")).toBe(false);
  });

  it("uses the name when the package is not installed", () => {
    expect(storybookUsesVite(app, "@storybook/html-vite")).toBe(true);
    expect(storybookUsesVite(app, "@storybook/sveltekit")).toBe(true);
    expect(storybookUsesVite(app, "@storybook/angular")).toBe(false);
  });
});

describe("the Vite of an app", () => {
  const install = (folder: string, name: string) => {
    write(`${folder}/package.json`, {
      ...{ name, version: "1.3.0" },
      exports: { ".": "./index.js", "./package.json": "./package.json" },
    });
    write(`${folder}/index.js`, "");
    return join(app, folder, "index.js");
  };

  // pnpm sets NODE_PATH, which holds the Vite of this repository.
  const resolveInApp = () =>
    spawnSync(
      process.execPath,
      [
        ...["--experimental-strip-types", "--no-warnings"],
        ...["--input-type=module", "--eval"],
        `import { resolveVite } from ${JSON.stringify(pathToFileURL(join(root, "src/core/vite.ts")).href)};
process.stdout.write(resolveVite(${JSON.stringify(app)}));`,
      ],
      { encoding: "utf8", env: { ...process.env, NODE_PATH: "" } },
    );

  it("is the one that the app lists", () => {
    const vite = install("node_modules/vite", "@voidzero-dev/vite-plus-core");
    install("node_modules/vite-plus", "vite-plus");
    expect(resolveInApp().stdout).toBe(vite);
  });

  it("is the one of Vite+ when the app lists only vite-plus", () => {
    install("node_modules/vite-plus", "vite-plus");
    const vite = install("node_modules/vite-plus/node_modules/vite", "vite");
    expect(resolveInApp().stdout).toBe(vite);
  });

  it("throws the error for vite without both", () => {
    expect(resolveInApp().stderr).toContain("Cannot find module 'vite'");
  });
});
