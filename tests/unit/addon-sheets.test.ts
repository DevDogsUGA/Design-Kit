/** What the module graph of the real Vite adds to the report of the addon. */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_devServer, viteFinal } from "../../src/addon/preset";
import { PREVIEW_FILES_PATH } from "../../src/review/frame-messages";
import { parseReport } from "../../src/review/preview-report";

type Handler = Parameters<
  Parameters<typeof experimental_devServer>[0]["use"]
>[0];

let app: string;
let server: ViteDevServer | null;
let handler: Handler | null;

const at = (path: string) => join(app, path);
function write(path: string, text: string): void {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
}

beforeEach(() => {
  vi.stubEnv("VITEST", "");
  vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "http://127.0.0.1:4173");
  app = realpathSync.native(mkdtempSync(join(tmpdir(), "design-kit-sheets-")));
  server = handler = null;
  write("package.json", "{}");
  write(
    "builder.mjs",
    `export const changeDetectionAdapter = () => ({
  getResolveConfig: async () => ({ projectRoot: ${JSON.stringify(app)}, alias: [] }),
  onFileChange() {},
});`,
  );
});
afterEach(async () => {
  await server?.close();
  vi.unstubAllEnvs();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

/** As Storybook, which gives the config of the app to the addon. */
async function start(config: InlineConfig): Promise<ViteDevServer> {
  server = await createServer({
    ...viteFinal(config),
    ...{ root: app, configFile: false, logLevel: "silent" },
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  experimental_devServer(
    { use: (own) => (handler = own) },
    { presets: { apply: async () => ({ builder: at("builder.mjs") }) } },
  );
  return server;
}
/** What the server of the addon answers to an address. */
const ask = (url: string) =>
  new Promise<string>((resolve) =>
    handler?.(
      { method: "GET", url, headers: {}, async *[Symbol.asyncIterator]() {} },
      { statusCode: 0, setHeader() {}, once() {}, end: resolve },
      () => resolve("next"),
    ),
  );
async function report(): Promise<string[]> {
  const found = parseReport(JSON.parse(await ask(PREVIEW_FILES_PATH)));
  return (found?.files ?? []).map(({ file }) => file).sort();
}

const vars = "$gap: 1px;\n";
it.each<[string, string, string, string, InlineConfig]>([
  [
    "`additionalData` of Sass",
    "src/button.scss",
    ".button { gap: $gap; }\n",
    "src/styles/_vars.scss",
    {
      css: {
        preprocessorOptions: {
          scss: { additionalData: '@use "/src/styles/vars" as *;\n' },
        },
      },
    },
  ],
  [
    "`loadPaths` of Sass",
    "src/button.scss",
    '@use "vars" as *;\n.button { gap: $gap; }\n',
    "src/styles/_vars.scss",
    {
      css: { preprocessorOptions: { scss: { loadPaths: ["src/styles"] } } },
    },
  ],
  [
    "`paths` of Less",
    "src/button.less",
    '@import "vars";\n.button { gap: @gap; }\n',
    "src/styles/vars.less",
    {
      css: { preprocessorOptions: { less: { paths: ["src/styles"] } } },
    },
  ],
])(
  "names a sheet that Vite finds through %s, and what it imports (F5)",
  async (_, sheet, text, behind, config) => {
    const isSass = sheet.endsWith(".scss");
    const base = isSass ? "src/styles/_base.scss" : "src/styles/base.less";
    write(sheet, text);
    write(base, isSass ? vars : "@gap: 1px;\n");
    write(behind, isSass ? '@forward "base";\n' : '@import "base";\n');
    // Sass looks for `loadPaths` from the folder of the process.
    const scss = config.css?.preprocessorOptions?.scss;
    const less = config.css?.preprocessorOptions?.less;
    if (scss && "loadPaths" in scss) scss.loadPaths = [at("src/styles")];
    if (less && "paths" in less) less.paths = [at("src/styles")];
    const vite = await start(config);
    expect(await report()).toEqual([]);
    // The page asks for the sheet, and Vite has not compiled it yet.
    expect(await ask(`/${sheet}`)).toBe("next");
    expect(await report()).not.toContain(at(behind));
    await vite.transformRequest(`/${sheet}`);
    expect(await report()).toEqual([sheet, behind, base].map(at).sort());
  },
);

const TIP = "/src/ui/tooltip.tsx";
it.each<[string, string, boolean]>([
  ["nothing else", "", false],
  ["a glob (F3)", 'export const a = import.meta.glob("./ui/*.tsx");', true],
  [
    "a computed path (F3)",
    "export const a = (name: string) => import(`./ui/${name}.tsx`);",
    true,
  ],
  [
    "an alias from a helper (F3)",
    'export { Tooltip } from "parts/tooltip";',
    true,
  ],
  [
    "an alias over an installed package (B3)",
    'export { Tooltip } from "widgets/tooltip";',
    true,
  ],
  [
    "a glob over other files (B4)",
    'export const a = import.meta.glob("./locales/*.ts");',
    false,
  ],
  [
    "an import that only a plugin finds (B4)",
    'export { default as Link } from "next/link";',
    false,
  ],
])(
  "says who imports a script when the item has %s",
  async (_, code, isImported) => {
    write("node_modules/widgets/package.json", '{ "name": "widgets" }');
    write("node_modules/widgets/tooltip.js", "export const Tooltip = 0;\n");
    write("src/link.ts", "export default 1;\n");
    write("src/locales/en.ts", "export default {};\n");
    write("src/ui/tooltip.tsx", "export const Tooltip = 1;\n");
    write("src/ui/index.ts", 'export { Tooltip } from "./tooltip";\n');
    write("src/form.tsx", `import "./ui";\n${code}\n`);
    const vite = await start({
      resolve: {
        alias: [
          { find: /^parts\/(.*)$/, replacement: at("src/ui/$1.tsx") },
          { find: "widgets/tooltip", replacement: at("src/ui/tooltip.tsx") },
        ],
      },
      plugins: [
        {
          name: "link",
          enforce: "pre",
          resolveId: (id) => (id === "next/link" ? at("src/link.ts") : null),
        },
      ],
    });
    await report();
    for (const url of ["/src/form.tsx", "/src/ui/index.ts", TIP]) {
      await ask(url);
      await vite.transformRequest(url);
    }
    const found = parseReport(JSON.parse(await ask(PREVIEW_FILES_PATH)));
    const tip = found?.files.find(
      ({ file }) => file === at("src/ui/tooltip.tsx"),
    );
    expect(tip?.importers?.toSorted()).toEqual(
      [...(isImported ? ["src/form.tsx"] : []), "src/ui/index.ts"].map(at),
    );
  },
);

it("names no script that a plugin only searches for classes", async () => {
  write("src/app.css", ".a { color: red; }\n");
  write("src/card.tsx", "export {};\n");
  const vite = await start({
    plugins: [
      {
        name: "search",
        transform(_code, id) {
          if (id.endsWith("app.css")) this.addWatchFile(at("src/card.tsx"));
        },
      },
    ],
  });
  await report();
  await ask("/src/app.css");
  await vite.transformRequest("/src/app.css");
  expect(await report()).toEqual([at("src/app.css")]);
});
