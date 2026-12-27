import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findDeprecatedUses } from "../../src/core/deprecations";

let app: string;

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-deprecations-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(app, { recursive: true, force: true });
});

const write = (file: string, text: string) => {
  mkdirSync(dirname(join(app, file)), { recursive: true });
  writeFileSync(join(app, file), text);
};
const find = () =>
  findDeprecatedUses({ fs, path }, app).map(({ id, file }) => `${id} ${file}`);

describe("annotations", () => {
  const PREVIEW = ".storybook/preview.tsx";
  const FOUND = [`storybook.annotations-deprecated ${PREVIEW}`];
  const config = (options: string) =>
    `import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";\n${options}\n`;

  it.each([
    ["true", "export default createStorybookPreview({ annotations: true });"],
    [
      "an options object",
      'export default createStorybookPreview({\n  tags: ["a"],\n  annotations: { endpoint: "http://localhost:4747" },\n});',
    ],
    [
      "a shorthand",
      "const annotations = true;\nexport default createStorybookPreview({ annotations });",
    ],
    [
      "a quoted key",
      'export default createStorybookPreview({ "annotations": true });',
    ],
    [
      "a part of the options",
      "const shared = { annotations: true };\nexport default createStorybookPreview({ ...shared, tags: [] });",
    ],
    [
      "an object of its own",
      "const options = { annotations: isDev };\nexport default createStorybookPreview(options);",
    ],
    [
      "a part of another object",
      "const a = { annotations: true } as const;\nconst b: Options = { ...a };\nexport default createStorybookPreview({ ...b, tags: [] });",
    ],
    [
      "a part for development",
      "export default createStorybookPreview({ ...(isDev && { annotations: true }) });",
    ],
    [
      "one side of a condition",
      "const options = isDev ? { annotations: true } : {}\nexport default createStorybookPreview({ ...options, tags: [] })",
    ],
    [
      "an object in brackets",
      "const options = ({ annotations: true } as const);\nexport default createStorybookPreview({ ...options });",
    ],
    [
      "the result of a function",
      "const read = () => ({ annotations: true });\nexport default createStorybookPreview(read());",
    ],
  ])("is found as %s", (_name, options) => {
    write(PREVIEW, config(options));
    expect(find()).toEqual(FOUND);
  });

  it.each([
    ["without it", "export default createStorybookPreview();"],
    [
      "that turns it off",
      "export default createStorybookPreview({ annotations: false });",
    ],
    [
      "with it in a comment",
      "// createStorybookPreview({ annotations: true })\n/* annotations: true */\nexport default createStorybookPreview();",
    ],
    [
      "with it in a string",
      "export default createStorybookPreview({ parameters: { note: 'annotations: true' } });",
    ],
    [
      "with another option of that name",
      "export default createStorybookPreview({ parameters: { annotations: true }, tags: [] });",
    ],
    [
      "with another option of that name after a part",
      'const common = { colorSchemes: ["dark"] as const };\nexport default createStorybookPreview({ ...common, parameters: { annotations: true } });',
    ],
    [
      "with a part from another file",
      'import { common } from "./common";\nexport default createStorybookPreview({ ...common, parameters: { annotations: true } });',
    ],
    [
      "with another option of that name in a part for development",
      "export default createStorybookPreview({ ...(isDev && { parameters: { annotations: true } }) });",
    ],
    [
      "with an object after the options",
      "const options = { tags: [] }\nconst other = { annotations: true }\nexport default createStorybookPreview({ ...options })",
    ],
    [
      "beside another object",
      "const preview = createStorybookPreview();\nexport default { ...preview, parameters: { annotations: true } };",
    ],
    [
      "with a longer name",
      "export default createStorybookPreview({ parameters: { myannotations: true, annotationsOf: 1 } });",
    ],
  ])("is not found in a config %s", (_name, options) => {
    write(PREVIEW, config(options));
    expect(find()).toEqual([]);
  });

  it("is not found in a preview that does not use Design-Kit", () => {
    write(PREVIEW, "export default { annotations: true };\n");
    expect(find()).toEqual([]);
  });

  it("keeps the text after a URL and a glob", () => {
    write(
      PREVIEW,
      config(
        'const url = "https://example.com"; const glob = "../src/**/*.ts"; export default createStorybookPreview({ annotations: true });',
      ),
    );
    expect(find()).toEqual(FOUND);
  });
});

describe("PrototypeCanvas", () => {
  const FILE = "src/prototypes/list.tsx";
  const FOUND = [`prototype.canvas-deprecated ${FILE}`];
  const MODULE = "@devdogsuga/design-kit/prototype";

  it.each([
    ["an import", `import { PrototypeCanvas } from "${MODULE}";`],
    ["another name", `import { PrototypeCanvas as Canvas } from '${MODULE}';`],
    [
      "a namespace",
      `import * as kit from "${MODULE}";\nexport const Page = kit.PrototypeCanvas;`,
    ],
    [
      "an import on demand",
      `const Page = lazy(() => import("${MODULE}").then((m) => ({ default: m.PrototypeCanvas })));`,
    ],
    ["an export", `export { PrototypeCanvas } from "${MODULE}";`],
  ])("is found as %s", (_name, text) => {
    write(FILE, `${text}\n`);
    expect(find()).toEqual(FOUND);
  });

  it.each([
    [
      "only its types",
      `import type { PrototypeCanvasProps } from "${MODULE}";`,
    ],
    [
      "its types and a component of the app",
      `import { type PrototypeCanvas as Kit, formatPrototypeBatch } from "${MODULE}";\nimport type { PrototypeCanvasProps } from "${MODULE}";\nexport function PrototypeCanvas() {}`,
    ],
    ["only a helper", `import { formatPrototypeBatch } from "${MODULE}";`],
    ["a comment", `// import { PrototypeCanvas } from "${MODULE}";`],
    ["a component of the app", 'import { PrototypeCanvas } from "./canvas";'],
  ])("is not found in a file with %s", (_name, text) => {
    write(FILE, `${text}\n`);
    expect(find()).toEqual([]);
  });

  it("is found in an MDX page", () => {
    write(
      "src/compare.mdx",
      `import { PrototypeCanvas } from "${MODULE}";\n\n# It's a page\n\n<PrototypeCanvas variants={[]} />\n`,
    );
    expect(find()).toEqual(["prototype.canvas-deprecated src/compare.mdx"]);
  });

  it("is not found in the code examples of an MDX page", () => {
    const example = `import { PrototypeCanvas } from "${MODULE}";`;
    write(
      "src/compare.mdx",
      `# Before\n\n\`\`\`ts\n${example}\n\`\`\`\n\n- A list\n  ~~~~tsx\n  ${example}\n  ~~~~\n- \`\`\`ts\n  ${example}\n  \`\`\`\n1. > \`\`\`\`\n   > \`\`\`\n   > ${example}\n   > \`\`\`\`\n\nWrite \`${example}\` here.\n\n\`\`\`ts\n${example}\n`,
    );
    expect(find()).toEqual([]);
    write(
      "src/compare.mdx",
      `import { Source } from "@storybook/addon-docs/blocks";\n\n<Source language="tsx" code={'${example}'} />\n`,
    );
    expect(find()).toEqual([]);
    write(
      "src/compare.mdx",
      `- \`\`\`ts\n  const a = 1;\n  \`\`\`\n\n${example}\n\nUse \`it\`.\n`,
    );
    expect(find()).toEqual(["prototype.canvas-deprecated src/compare.mdx"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is found beside a folder that this user may not read",
    () => {
      write(FILE, `import { PrototypeCanvas } from "${MODULE}";\n`);
      write("private/a.ts", "");
      fs.chmodSync(join(app, "private"), 0);
      try {
        expect(find()).toEqual(FOUND);
      } finally {
        fs.chmodSync(join(app, "private"), 0o700);
      }
    },
  );

  it("looks outside src, and in no folder with packages or output", () => {
    const text = `import { PrototypeCanvas } from "${MODULE}";\n`;
    write("app/compare.jsx", text);
    for (const folder of [
      "node_modules/a",
      "dist",
      "storybook-static",
      ".next",
    ])
      write(`${folder}/page.js`, text);
    write("notes.md", text);
    expect(find()).toEqual(["prototype.canvas-deprecated app/compare.jsx"]);
  });
});

// The bundler replaces the text process.env.NODE_ENV in files for the browser,
// so the source alone does not show what an app gets.
describe("the built /storybook entry", () => {
  const entry = pathToFileURL(
    resolve(import.meta.dirname, "../../dist/storybook.js"),
  ).href;

  it.each([
    ["development", 1],
    ["production", 0],
  ])("in %s, prints %i warnings", (mode, count) => {
    write(
      "src/page.tsx",
      'import { PrototypeCanvas } from "@devdogsuga/design-kit/prototype";\n',
    );
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { createStorybookMain } from ${JSON.stringify(entry)};
import { copyFileSync } from "node:fs";
createStorybookMain();
copyFileSync("src/page.tsx", "src/other.tsx");
createStorybookMain();`,
      ],
      {
        cwd: app,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: mode },
      },
    );
    expect(stderr.split("PrototypeCanvas is deprecated.")).toHaveLength(
      count + 1,
    );
    expect(status).toBe(0);
  });
});
