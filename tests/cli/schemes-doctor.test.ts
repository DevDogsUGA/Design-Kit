import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runInit } from "../../src/cli/init";
import type { ColorScheme } from "../../src/core/config";

let app: string;
beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-schemes-"));
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

const DARK = ":root { --a: #fff; }\n.dark { --a: #111; }\n";
const LIGHT = ":root { --a: #fff; }\n";

it.each<[ColorScheme[], string]>([
  [["dark"], DARK],
  [["dark"], LIGHT],
  [["light"], DARK],
  [["light"], LIGHT],
  [["light", "dark"], DARK],
  [["light", "dark"], LIGHT],
])("doctor accepts fresh files for %j with %j", async (colorSchemes, css) => {
  const write = (path: string, value: unknown) =>
    writeFileSync(
      join(app, path),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  mkdirSync(join(app, "src"));
  write("src/app.css", css);
  write("package.json", { devDependencies: { vite: "8.4.4" } });
  write("components.json", {
    style: "new-york",
    tailwind: { css: "src/app.css" },
    aliases: { components: "~/components", ui: "~/components/ui" },
  });
  write("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  });
  const result = await runInit(
    {
      cwd: app,
      yes: true,
      json: false,
      dryRun: false,
      components: "none",
      install: false,
      skills: false,
      colorSchemes,
    },
    { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
  );
  expect(
    result.diagnostics
      .filter(({ id }) => id === "kit.update-available")
      .map(({ file }) => file),
  ).toEqual([]);
});
