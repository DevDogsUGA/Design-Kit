import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import { createSourceReader } from "../../src/review/sources";

/**
 * Approval files hold these hashes. When one of them changes, every approval
 * that people committed ends. `src/gate/hashes.ts` reads with other options, and
 * those options must not change anything here.
 */
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "design-kit-default-"));
  const files: Record<string, string> = {
    ".git/HEAD": "ref: refs/heads/main\n",
    "packages/sdk/package.json":
      '{ "name": "@acme/sdk", "exports": { ".": "./src/index.ts", "./palette.css": "./dist/palette.css", "./gone": "./dist/gone.js" } }',
    "packages/sdk/src/index.ts": 'export { Logo } from "./logo";\n',
    "packages/sdk/src/logo.ts": "export const Logo = 1;\n",
    "packages/sdk/dist/palette.css": ":root { --brand: red; --other: blue; }\n",
    "node_modules/tones/package.json": '{ "name": "tones" }',
    "node_modules/tones/index.js": 'export const tone = "var(--other)";\n',
    "apps/web/package.json":
      '{ "name": "web", "imports": { "#lib/*": "./src/lib/*.ts" } }',
    "apps/web/tsconfig.json":
      '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
    "apps/web/.storybook/preview.ts": 'import "../src/theme.css";\n',
    "apps/web/src/theme.css":
      '@import "../../../packages/sdk/dist/palette.css";\n@theme { --color-brand: var(--brand); --color-card: white; }\n',
    "apps/web/src/lib/size.ts": "export const size = 1;\n",
    "apps/web/src/ui/card.tsx":
      'import { size } from "#lib/size";\nimport "missing-package";\nimport "./missing-file";\nexport const Card = () => `bg-card ${size}`;\n',
    "apps/web/src/ui/card.stories.tsx":
      'import { Card } from "./card";\nexport default { component: Card };\n',
    "apps/web/src/ui/logo.tsx":
      'import { Logo } from "../../../../packages/sdk/src/index";\nimport { tone } from "tones";\nimport { Card } from "~/ui/card";\nexport const Mark = () => `text-brand ${Logo} ${tone} ${Card}`;\n',
    "apps/web/src/ui/logo.stories.tsx":
      'import { Mark } from "./logo";\nexport default { component: Mark };\n',
    "apps/web/src/ui/lost.stories.tsx":
      'import "../../../../packages/sdk/dist/gone";\nexport default {};\n',
    "apps/web/src/design/Colors.mdx": "# Colors\n",
  };
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("keeps the hashes that approval files hold", async () => {
  const reader = createSourceReader({
    appDir: join(root, "apps/web"),
    config: {
      schemaVersion: 1,
      kitVersion: "0.5.0",
      framework: "vite",
      paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
    },
  });
  const items = [
    "src/ui/card.stories.tsx",
    "src/ui/logo.stories.tsx",
    "src/ui/lost.stories.tsx",
    "src/design/Colors.mdx",
  ].map((file) => ({
    id: file,
    file,
    kind: file.endsWith(".mdx") ? ("docs" as const) : ("component" as const),
  }));
  expect(await reader.read(items)).toMatchInlineSnapshot(`
    {
      "src/design/Colors.mdx": {
        "files": {
          "../../packages/sdk/dist/palette.css": "caeb94b3234fc3ff825d7c1653efca9c3e0a1a25c9efddd39f3752925e59b718",
          "src/design/Colors.mdx": "45319cef9729d6dd5c7764c445ec9ec6c465f699ce0ca826ebd17b4be4994640",
          "src/theme.css": "e1e9210238ff4d481224d73e1fb8e1ed8c184cd255e955d51989946ecc7f0b3c",
        },
        "uses": [],
      },
      "src/ui/card.stories.tsx": {
        "files": {
          "package.json": "d528b5f678c6d6df0620e07af0d95be8fdcfc4a28f960a99ecac8efd32c5fbd2",
          "src/lib/size.ts": "c850482dd1195ecf77cc201decec36838a8b330810c336dd9180906ad335d591",
          "src/theme.css": "0529f147883ce5162a437352b6bcbd33c7e7a7e67345529b804bb3e5374cc2ec",
          "src/ui/card.stories.tsx": "7f859184fd0310fd68fcda6fb0d73c0a9062247dd6dc5f5eeeaae396597eea0c",
          "src/ui/card.tsx": "bac6032b4903f381d782387b15ec9a524968b6389d9dbd87dbf2f452462a9426",
        },
        "uses": [],
      },
      "src/ui/logo.stories.tsx": {
        "files": {
          "../../packages/sdk/dist/palette.css": "caeb94b3234fc3ff825d7c1653efca9c3e0a1a25c9efddd39f3752925e59b718",
          "../../packages/sdk/src/index.ts": "2847a5ef8eee9bf07491fed6cdfeded4352e5ad79a1763b2a7af62d2fffd3b0c",
          "../../packages/sdk/src/logo.ts": "af0bcfd89e4c9a5c6ca836f43a0b23c16e681aae3a669f93c2effd76f2333901",
          "package.json": "d528b5f678c6d6df0620e07af0d95be8fdcfc4a28f960a99ecac8efd32c5fbd2",
          "src/lib/size.ts": "c850482dd1195ecf77cc201decec36838a8b330810c336dd9180906ad335d591",
          "src/theme.css": "e1e9210238ff4d481224d73e1fb8e1ed8c184cd255e955d51989946ecc7f0b3c",
          "src/ui/card.tsx": "bac6032b4903f381d782387b15ec9a524968b6389d9dbd87dbf2f452462a9426",
          "src/ui/logo.stories.tsx": "f8ec27c4d0f853d1b2cf7a68e0d1e458acaa09b8f5bf60d57a28b5cdee4a8f86",
          "src/ui/logo.tsx": "05465b0bd58b9f1defd686200e2e309c28c35750eda6cd8c23fbcc83f4d8dd23",
        },
        "uses": [
          "src/ui/card.stories.tsx",
        ],
      },
      "src/ui/lost.stories.tsx": {
        "files": {
          "src/ui/lost.stories.tsx": "474342505bb0a20d1bcb7c35bc79f3cdc61d987a6673c56ddb17b4c0cd6ae6ba",
        },
        "missing": [
          {
            "file": "packages/sdk/dist/gone",
            "package": "@acme/sdk",
          },
        ],
        "uses": [],
      },
    }
  `);
});
