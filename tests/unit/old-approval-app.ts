/** An app whose card was approved with Design-Kit 0.5.0. */
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_PATHS } from "../../src/core/config";
import { mergeDevices } from "../../src/review/project";

export const APP = "apps/web";
export const STORY = "src/ui/card.stories.tsx";
export const CONFIG = {
  schemaVersion: 1 as const,
  kitVersion: "0.5.0",
  framework: "vite" as const,
  paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
};
/** By their paths from the root of the repository. */
export const FILES: Record<string, string> = {
  "packages/sdk/package.json":
    '{ "name": "@acme/sdk", "exports": { ".": "./src/index.ts", "./types": "./src/types.ts", "./built": "./dist/built.ts" } }',
  "packages/sdk/src/index.ts": "export const Logo = 1;\n",
  "packages/sdk/src/types.ts": "export type Mark = 1;\n",
  "packages/sdk/dist/built.ts": "export type Built = 1;\n",
  "apps/web/.gitignore": "*.local.ts\nnode_modules\n",
  "apps/web/package.json": '{ "name": "web" }',
  "apps/web/tsconfig.json":
    '{ "compilerOptions": { "paths": { "~/*": ["./src/*"], "tone": ["./src/lib/tone.ts"] } } }',
  "apps/web/design-kit.json": JSON.stringify(CONFIG),
  "apps/web/node_modules/tone/package.json": '{ "name": "tone" }',
  "apps/web/node_modules/tone/index.js": "export const tone = 1;\n",
  "apps/web/src/theme.css":
    "@theme { --color-card: white; --color-rim: blue; --color-spare: red; }\n",
  "apps/web/src/lib/size.ts": "export const size = 1;\n",
  "apps/web/src/lib/tone.ts": "export const tone = 1;\n",
  "apps/web/src/lib/deep.ts": "export type Deep = 1;\n",
  // The name of the token is in the hash of the theme of the old approval.
  "apps/web/src/lib/types.ts":
    'import type { Deep } from "./deep";\nexport type Edge = "text-rim" | Deep;\n',
  "apps/web/src/lib/index.ts":
    'export { size } from "./size";\nexport type { Edge } from "./types";\n',
  "apps/web/src/ui/card.tsx": `import { tone } from "tone";
import { Logo } from "@acme/sdk";
import type { Mark } from "@acme/sdk/types";
import type { Built } from "@acme/sdk/built";
import type { Edge } from "../lib/types";
import { size, type Edge as Border } from "~/lib";
import { size as other } from "../lib/size";
export const Card = (_: Mark & Edge & Border & Built) =>
  \`bg-card \${tone} \${Logo} \${size} \${other}\`;
`,
  "apps/web/src/ui/card.stories.tsx":
    'import { Card } from "./card";\nexport default { component: Card, tags: ["agreed"] };\n',
};

/** What the source reader of the release 0.5.0 wrote for these files. */
export const APPROVAL = {
  schemaVersion: 1 as const,
  item: "ui-card",
  name: "Card",
  proposedBy: "Ada",
  approvedAt: "2026-12-25T10:00:00.000Z",
  decisions: [],
  variations: ["default/desktop/light" as const],
  devices: mergeDevices(),
  waived: [],
  storyFile: STORY,
  files: {
    "../../packages/sdk/dist/built.ts":
      "49f81765a2432c263d09893db969317b7370ab5761403833aaf7aa20b0866630",
    "../../packages/sdk/package.json":
      "c8499e5f0560db02b436320e1db836085059e927fc985a0b5a9812052539d695",
    "../../packages/sdk/src/index.ts":
      "af0bcfd89e4c9a5c6ca836f43a0b23c16e681aae3a669f93c2effd76f2333901",
    "../../packages/sdk/src/types.ts":
      "39e4c005d4cff0081f5a87cb54d819207134612a162933cd1ff1a977b7662e09",
    "src/lib/deep.ts":
      "b24d3f82618b68e6fcb3d947ff7543859140ad5fef3333bdbd5e33fa9ce4b244",
    "src/lib/index.ts":
      "1b192858ccaacc45e0ba6ece6b65c76fea3b5a93c52e70dfc82f3f464add65c6",
    "src/lib/size.ts":
      "c850482dd1195ecf77cc201decec36838a8b330810c336dd9180906ad335d591",
    "src/lib/tone.ts":
      "8e8594a918c688c7420c52d940b8113aab0f92d9da4570210261820f518205c1",
    "src/lib/types.ts":
      "39f7bb304bc58668294fd2768495ce0b4dba6fbcfc2cce3bc4d5de461d9e4e41",
    "src/theme.css":
      "33b04fecdefca9355052b63ccc3c89bd67a84381ee5809a8ef9d367260d55edb",
    "src/ui/card.stories.tsx":
      "75996722aa681e6ab12e706ee4db318e56cec787bb8d79949f2d89d1a2be4c3d",
    "src/ui/card.tsx":
      "649a7a3403b6ea193dbc493aa8c2a3a638cbf950fa6b990bec9f8d23111b7aba",
  },
};

/** Writes the app into an empty folder, and returns the folder of the app. */
export function writeOldApp(root: string): string {
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, APP, "node_modules/@acme"), { recursive: true });
  symlinkSync(
    join(root, "packages/sdk"),
    join(root, APP, "node_modules/@acme/sdk"),
    "junction",
  );
  mkdirSync(join(root, APP, "design-approvals"));
  writeFileSync(
    join(root, APP, "design-approvals/ui-card.json"),
    JSON.stringify(APPROVAL),
  );
  return join(root, APP);
}
