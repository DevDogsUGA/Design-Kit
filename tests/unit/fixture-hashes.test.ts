import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_PATHS, type DesignKitConfig } from "../../src/core/config";
import { readReviewHashes } from "../../src/gate/hashes";
import { createSourceReader } from "../../src/review/sources";

/**
 * The hashes of the items in both fixtures, as commit 7f17abc took them. People
 * approved components with such hashes, so a change of the code must not change
 * one. When someone edits a file of a fixture, take the new hash of that file
 * from the code before the edit.
 */
const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures",
);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "design-kit-fixtures-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root });

function readPackages(): object {
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const fields = ["dependencies", "devDependencies"] as const;
  const hasFields = (
    value: unknown,
  ): value is Record<(typeof fields)[number], object> =>
    typeof value === "object" &&
    value !== null &&
    fields.every((field) => field in value);
  if (!hasFields(manifest)) throw new Error("The fixture lists no packages.");
  return { ...manifest.dependencies, ...manifest.devDependencies };
}

async function hashesOf(
  fixture: string,
  framework: "vite" | "vinext",
  paths: Partial<DesignKitConfig["paths"]> & { theme: string },
  story: string,
  files: Record<string, string> = {},
) {
  const config: DesignKitConfig = {
    schemaVersion: 1,
    kitVersion: "0.5.0",
    framework,
    paths: { ...DEFAULT_PATHS, ...paths },
  };
  cpSync(join(FIXTURES, fixture), root, {
    recursive: true,
    filter: (path) => basename(path) !== "node_modules",
  });
  writeFileSync(join(root, "design-kit.json"), JSON.stringify(config));
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(root, path), text);
  // Without its packages, the gate says that it does not know the item.
  for (const name of Object.keys(readPackages())) {
    const folder = join(root, "node_modules", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name }));
  }
  git("init", "-q");
  git("add", "-A");

  const gate = await readReviewHashes({ root, app: "", installed: root });
  const studio = await createSourceReader({ appDir: root, config }).read([
    { id: story, kind: "component", file: story },
  ]);
  return { gate: gate[story], studio: studio[story] };
}

it("keeps the hashes of the item in the fixture vite-tanstack", async () => {
  const story = "src/routes/index.stories.tsx";
  expect(
    await hashesOf(
      "vite-tanstack",
      "vite",
      { theme: "src/styles/app.css" },
      story,
      {
        [story]:
          'import { Route } from "./index";\nexport default { component: Route };\n',
      },
    ),
  ).toMatchInlineSnapshot(`
    {
      "gate": {
        "files": {
          "src/routes/index.stories.tsx": "00f97e3545d48259b3d78843549f2b170a0cc57f5788a5db4226d3e08c1719b9",
          "src/routes/index.tsx": "8a66fd3d07d583b4633c88dc98fb3df252d64b7cbb86377e1246b4a913fb9462",
          "src/styles/app.css": "379b6c0ed51eaeaf89aedf344a1bad16ca7ec217d64d45b5569393c11ecd7487",
        },
        "hash": "d1a7249d6f2be8713547991a4a1f657ef727bd8c6fbe720a5ef302a9c9251868",
        "kind": "known",
        "standIns": [],
      },
      "studio": {
        "files": {
          "src/routes/index.stories.tsx": "3a44f8b661bad6dd56c0ae2a4f601dbc1f4071a1c8c188da74570eae0e928702",
          "src/routes/index.tsx": "8a66fd3d07d583b4633c88dc98fb3df252d64b7cbb86377e1246b4a913fb9462",
          "src/styles/app.css": "379b6c0ed51eaeaf89aedf344a1bad16ca7ec217d64d45b5569393c11ecd7487",
        },
        "uses": [],
      },
    }
  `);
});

it("keeps the hashes of the item in the fixture vinext-cloudflare", async () => {
  expect(
    await hashesOf(
      "vinext-cloudflare",
      "vinext",
      { ui: "src/ui", theme: "src/styles/globals.css" },
      "src/ui/nav-link.stories.tsx",
    ),
  ).toMatchInlineSnapshot(`
    {
      "gate": {
        "files": {
          ".storybook/main.ts": "05b2e867ef866f17f113ab3e4caccc2deeac65849196548b003422b328275a02",
          ".storybook/preview.ts": "9247cc69b8f3aa53b922ede081494f63c41cecdb98433b6c4176d42c4936fe82",
          "src/styles/globals.css": "e394023740e8a6ae23ff56316cff6a0e94b877086ee98cbc0bbc212589c6d363",
          "src/ui/nav-link.stories.tsx": "1f2e2398f5c7c692600514be798ab173c71f53b175f569baccba2664734ec32b",
          "src/ui/nav-link.tsx": "d03c96d190df2021dffafba83f9b8e50b88e69b144fe84a5bfcaadea3d0cddb1",
        },
        "hash": "a9c5070a00edf9128f35a168a10c252ea2562b680170e6e39b5398493f01fd14",
        "kind": "known",
        "standIns": [],
      },
      "studio": {
        "files": {
          "src/styles/globals.css": "e394023740e8a6ae23ff56316cff6a0e94b877086ee98cbc0bbc212589c6d363",
          "src/ui/nav-link.stories.tsx": "eab4d12ab0a86a9c5da524c02f8329f053686eaba21d41112bdfcd7d50a0e4cf",
          "src/ui/nav-link.tsx": "d03c96d190df2021dffafba83f9b8e50b88e69b144fe84a5bfcaadea3d0cddb1",
        },
        "uses": [],
      },
    }
  `);
});
