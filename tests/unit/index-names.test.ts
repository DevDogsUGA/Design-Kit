/**
 * The names that an item takes from an index file, with the graph of the real
 * Vite, the real reader and the real lists.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createServer,
  type InlineConfig,
  normalizePath,
  type ViteDevServer,
} from "vite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createLoadedFiles } from "../../src/addon/loaded";
import { createModuleGraph } from "../../src/addon/module-graph";
import { DEFAULT_PATHS, type DesignKitConfig } from "../../src/core/config";
import { createItemFiles } from "../../src/review/item-files";
import { parseReport } from "../../src/review/preview-report";
import type { ReviewItem } from "../../src/review/items";
import { createSourceReader } from "../../src/review/sources";

const config: DesignKitConfig = {
  ...{ schemaVersion: 1, kitVersion: "0.6.0", framework: "vite" },
  paths: {
    ...DEFAULT_PATHS,
    ...{ ui: "src/ui", draft: "src/drafts", theme: "src/app.css" },
  },
};
const FORM: ReviewItem = {
  ...{ id: "form", name: "form", group: "Other", kind: "component" },
  ...{ file: "src/form.stories.tsx", status: null, otherFiles: [] },
  ...{ isBuilt: true, versions: [] },
  stories: [{ id: "form--default", slug: "default", name: "Default" }],
};
const TIP = "src/ui/tooltip.tsx";
const INDEX = "src/ui/index.ts";

let app: string;
let server: ViteDevServer | null;
const at = (path: string) => join(app, path);
/** The form of Vite, which has forward slashes on Windows too. */
const viteAt = (path: string) => normalizePath(at(path));
function write(path: string, text: string): void {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
}
const append = (path: string) =>
  write(path, `${readFileSync(at(path), "utf8")}\n`);

beforeEach(() => {
  app = realpathSync.native(mkdtempSync(join(tmpdir(), "design-kit-names-")));
  server = null;
  write("package.json", '{ "name": "web" }');
  write(".gitignore", "node_modules\ngenerated\n");
  write("src/app.css", "");
  write("src/link.ts", "export default 1;\n");
  write("src/locales/en.ts", "export default {};\n");
  write("src/ui/button.tsx", "export const Button = 1;\n");
  write(TIP, "export const Tooltip = 1;\n");
  write(
    INDEX,
    'export { Button } from "./button";\nexport { Tooltip } from "./tooltip";\n',
  );
  write("src/generated/parts.ts", 'export { Tooltip } from "../ui";\n');
  write("node_modules/widgets/package.json", '{ "name": "widgets" }');
  write("node_modules/widgets/index.js", "export const Tooltip = 0;\n");
  write(
    "src/form.stories.tsx",
    'import { form } from "./form";\nexport default { component: form };\nexport const Default = {};\n',
  );
  execFileSync("git", ["init", "--quiet"], { cwd: app });
});
afterEach(async () => {
  await server?.close();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

/** Opens the page of the form, and gives what an edit makes stale. */
async function open(code: string, more: InlineConfig = {}) {
  write("src/form.tsx", `import { Button } from "./ui";\n${code}\n`);
  await sleep(150);
  const files = createItemFiles({ appDir: app });
  const reader = createSourceReader({ appDir: app, config });
  await files.takeSnapshot();
  files.start();
  const graph = createModuleGraph();
  const vite = await createServer({
    ...{ root: app, configFile: false, logLevel: "silent" },
    ...{ optimizeDeps: { noDiscovery: true }, ...more },
    plugins: [graph.plugin, ...(more.plugins ?? [])],
    server: { middlewareMode: true, ws: false, watch: null },
  });
  server = vite;
  const loaded = createLoadedFiles(
    app,
    { sourcesOf: (address) => [viteAt(address.replace(/^\/|\?.*$/g, ""))] },
    graph.importersOf,
  );
  const seen = new Set(["/src/form.stories.tsx"]);
  for (const url of seen) {
    await vite.transformRequest(url);
    const module =
      await vite.environments.client?.moduleGraph.getModuleByUrl(url);
    for (const next of module?.importedModules ?? [])
      if (next.file?.startsWith(viteAt("src/"))) seen.add(next.url);
  }
  loaded.name({
    ...{ page: "1", story: "form--default", isGone: false },
    addresses: [...seen],
  });
  const tell = () => {
    const report = parseReport(JSON.parse(JSON.stringify(loaded.report([]))));
    if (!report) throw new Error("Nobody can read the report.");
    files.report(report);
    return report.files.map(({ file }) => file);
  };
  expect(tell()).toContain(at(TIP));
  const changed = async () => {
    tell();
    await files.look();
    const lists = await files.read(
      [FORM],
      await reader.read([FORM]),
      reader,
      config,
    );
    return lists.changed("form")?.file ?? null;
  };
  expect(await changed()).toBeNull();
  return { vite, changed };
}

const SHOW = "export const form = [Button, Tooltip];";
const alias = (find: string) => ({
  resolve: { alias: [{ find, replacement: viteAt(INDEX) }] },
});
/** A plugin that adds an import to the form when Vite compiles it. */
const writer = () => ({
  plugins: [
    {
      name: "writer",
      transform: (code: string, id: string) =>
        id.endsWith("/form.tsx")
          ? `import { Tooltip as Extra } from "./ui";\n${code}\nexport const extra = Extra;`
          : null,
    },
  ],
});

it.each<[string, string, () => InlineConfig]>([
  [
    "an alias that the reader cannot see (N1)",
    `import { Tooltip } from "~kit";\n${SHOW}`,
    () => alias("~kit"),
  ],
  [
    "an alias over an installed package (N2)",
    `import { Tooltip } from "widgets";\n${SHOW}`,
    () => alias("widgets"),
  ],
  [
    "a glob over the index files (N3)",
    'const all = import.meta.glob("./*/index.ts", { eager: true });\nexport const form = [Button, all];',
    () => ({}),
  ],
  [
    "a file that Git ignores",
    `import { Tooltip } from "./generated/parts";\n${SHOW}`,
    () => ({}),
  ],
  [
    "a lazy import behind an alias",
    'export const form = [Button, () => import("~kit")];',
    () => alias("~kit"),
  ],
  [
    "an import that a plugin writes",
    "export const form = Button;",
    () => writer(),
  ],
])(
  "counts what the item takes from an index file through %s (C1)",
  async (_, code, more) => {
    const { changed } = await open(code, more());
    append(TIP);
    expect(await changed()).toBe(TIP);
  },
);

it("counts the index file itself then, because it can lead to another file (C1)", async () => {
  const { changed } = await open(
    `import { Tooltip } from "~kit";\n${SHOW}`,
    alias("~kit"),
  );
  write("src/ui/other.tsx", "export const Tooltip = 2;\n");
  write(
    INDEX,
    'export { Button } from "./button";\nexport { Tooltip } from "./other";\n',
  );
  expect(await changed()).toBe(INDEX);
});

it.each<[string, string]>([
  ["only the button", "export const form = Button;"],
  [
    "a glob over other files and `next/link` (B4)",
    'import Link from "next/link";\nconst all = import.meta.glob("./locales/*.ts");\nexport const form = [Button, Link, all];',
  ],
])("does nothing for the tooltip when the item takes %s", async (_, code) => {
  const { vite, changed } = await open(code, {
    plugins: [
      {
        name: "link",
        enforce: "pre",
        resolveId: (id) => (id === "next/link" ? viteAt("src/link.ts") : null),
      },
    ],
  });
  append(TIP);
  expect(await changed()).toBeNull();
  // Vite drops the finished code of every importer then.
  const graph = vite.environments.client?.moduleGraph;
  graph?.onFileChange(viteAt(TIP));
  for (const path of ["src/form.tsx", INDEX])
    for (const module of graph?.getModulesByFile(viteAt(path)) ?? [])
      expect(module.transformResult?.code ?? null).toBeNull();
  expect(await changed()).toBeNull();
});
