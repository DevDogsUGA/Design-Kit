/** Vite keeps a prepared copy of each package. No start may use an old one. */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { optimizeDeps, resolveConfig } from "vite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { viteFinal } from "../../src/addon/preset";

const CACHE = "node_modules/.cache/copies";
let root: string;

function write(path: string, text: string | object): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    typeof text === "string" ? text : JSON.stringify(text),
  );
}
/** As Storybook, which gives the config of the app to the addon at each start. */
async function start(app: string, name: string): Promise<string> {
  const config = await resolveConfig(
    {
      ...viteFinal({ plugins: [] }),
      ...{ root: join(root, app), configFile: false, logLevel: "silent" },
      cacheDir: join(root, CACHE),
      optimizeDeps: { include: [name], noDiscovery: true },
    },
    "serve",
  );
  await optimizeDeps(config, config.optimizeDeps.force);
  const deps = join(root, CACHE, "deps");
  return readdirSync(deps)
    .filter((file) => file.endsWith(".js"))
    .map((file) => readFileSync(join(deps, file), "utf8"))
    .join("\n");
}
const link = (name: string) =>
  symlinkSync(
    join(root, "packages", name),
    join(root, "node_modules", name),
    "junction",
  );

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "design-kit-copies-")));
  vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "http://127.0.0.1:4173");
  // The variable is set when these tests run, and stands for story tests.
  vi.stubEnv("VITEST", "");
  mkdirSync(join(root, "node_modules"));
  write("package.json", { workspaces: ["apps/*", "packages/*"] });
  write("apps/web/package.json", {});
  write("packages/tokens/package.json", {
    ...{ name: "tokens", type: "module", main: "dist/index.js" },
  });
  write("packages/tokens/dist/index.js", 'export const gap = "OLD";\n');
  link("tokens");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it.each<[string, string, string, () => void]>([
  [
    "a built workspace package, with the app at the root (B1)",
    ".",
    "tokens",
    () => {},
  ],
  [
    "a workspace package inside another one (F2)",
    "apps/web",
    "kit",
    () => {
      write("packages/kit/package.json", { name: "kit", main: "index.js" });
      write("packages/kit/index.js", 'exports.kit = require("tokens").gap;\n');
      link("kit");
    },
  ],
  [
    "a workspace package that an installed one imports without naming it (B10)",
    "apps/web",
    "common",
    () => {
      write("node_modules/common/package.json", {
        ...{ name: "common", type: "module", main: "index.js" },
      });
      write(
        "node_modules/common/index.js",
        'import { gap } from "tokens";\nexport const common = `gap ${gap}`;\n',
      );
    },
  ],
])("has the new code of %s", async (_, app, name, install) => {
  install();
  expect(await start(app, name)).toContain("OLD");
  write("packages/tokens/dist/index.js", 'export const gap = "NEW";\n');
  const next = await start(app, name);
  expect(next).toContain("NEW");
  expect(next).not.toContain("OLD");
});
