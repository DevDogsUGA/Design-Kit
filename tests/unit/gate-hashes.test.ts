import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DEFAULT_PATHS, DesignKitConfigError } from "../../src/core/config";
import {
  compareItems,
  readReviewHashes,
  type ReviewHash,
  type ReviewHashes,
} from "../../src/gate/hashes";
import { readDecideItems } from "../../src/gate/items";
import { hashSource } from "../../src/review/approval-file";
import { readCommitFiles } from "../../src/review/commit-files";
import { createSourceReader } from "../../src/review/sources";

type Files = Record<string, string>;

/** How a checkout differs from the default branch. */
interface Edit {
  /** Null removes a file. */
  files?: Record<string, string | null>;
  /** On the disk, and not in Git. */
  untracked?: Files;
  /** As Git writes them with `core.symlinks=false`: a file with the path. */
  links?: Files;
  /** Links on the disk. */
  realLinks?: Files;
  submodules?: string[];
}

/** Windows has no names with a line break or a backslash. */
const onUnix = it.skipIf(process.platform === "win32");

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const WEB = {
  name: "web",
  dependencies: {
    "@acme/sdk": "workspace:*",
    react: "^19.0.0",
    tones: "catalog:",
    fades: "^1.0.0",
  },
};
const SDK = {
  name: "@acme/sdk",
  exports: { ".": "./dist/index.js", "./theme.css": "./dist/theme.css" },
  dependencies: { "@acme/shared": "workspace:*" },
};
const WORKSPACE = `packages:
  - "apps/*"
  - "packages/*"
catalog:
  tones: ^1.0.0
  other: ^1.0.0
`;
const THEME =
  "@theme { --color-brand: red; --color-card: white; --color-edge: blue; }\n";
const CARD =
  'import { memo } from "react";\nimport { tone } from "tones";\nexport const Card = memo(() => `bg-card ${tone}`);\n';
const BADGE =
  'import { Logo } from "@acme/sdk";\nexport const Badge = () => Logo;\n';
const PLAIN =
  'import { size } from "~/lib/size";\nexport const Plain = () => size;\n';
const story = (name: string, file: string) =>
  `import { ${name} } from "./${file}";\nexport default { component: ${name} };\n`;

const MAIN: Files = {
  ".gitignore": "dist\nnode_modules\n",
  "package.json": json({ name: "acme", private: true }),
  "pnpm-workspace.yaml": WORKSPACE,
  "apps/web/package.json": json(WEB),
  "apps/web/tsconfig.json": json({
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  }),
  "apps/web/design-kit.json": json({
    schemaVersion: 1,
    kitVersion: "0.5.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
  }),
  "apps/web/src/theme.css": THEME,
  "apps/web/src/lib/size.ts": 'export const size = "p-1";\n',
  "apps/web/src/ui/card.tsx": CARD,
  "apps/web/src/ui/card.stories.tsx": story("Card", "card"),
  "apps/web/src/ui/badge.tsx": BADGE,
  "apps/web/src/ui/badge.stories.tsx": story("Badge", "badge"),
  "apps/web/src/ui/plain.tsx": PLAIN,
  "apps/web/src/ui/plain.stories.tsx": story("Plain", "plain"),
  "packages/sdk/package.json": json(SDK),
  "packages/sdk/README.md": "# SDK\n",
  "packages/sdk/src/index.ts":
    'import { mark } from "@acme/shared";\nexport const Logo = () => `text-edge ${mark}`;\n',
  "packages/sdk/src/unused.ts": "export const unused = 1;\n",
  "packages/shared/package.json": json({
    name: "@acme/shared",
    exports: "./src/index.ts",
  }),
  "packages/shared/src/index.ts": 'export const mark = "m-1";\n',
};

/** An install in the default branch. React is not there on purpose. */
const INSTALL: Edit = {
  untracked: {
    "apps/web/node_modules/tones/package.json": json({ name: "tones" }),
    "apps/web/node_modules/tones/index.js":
      'export const tone = "var(--color-brand)";\n',
    "apps/web/node_modules/@types/shapes/package.json": json({
      name: "@types/shapes",
    }),
  },
  realLinks: {
    "apps/web/node_modules/@acme/sdk": "../../../../packages/sdk",
    "packages/sdk/node_modules/@acme/shared": "../../../shared",
  },
};

let folder: string;
let trusted: string;
let base: ReviewHashes;
/** The checkouts of the test that runs. A hook such as `beforeAll` keeps its own. */
let made: string[] = [];

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-gate-"));
  trusted = checkout(INSTALL);
  base = await read(checkout());
});
// Windows needs more than 30 seconds to delete the checkouts of all tests at once.
beforeEach(() => {
  made = [];
});
afterEach(() => made.forEach(remove));
afterAll(() => remove(folder));

const remove = (path: string) =>
  rmSync(path, { recursive: true, force: true, maxRetries: 5 });

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    ...(input !== undefined && { input }),
  }).trim();
}

function write(root: string, path: string, content: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A new checkout of the default branch with an edit. */
function checkout({
  files = {},
  untracked = {},
  links = {},
  realLinks = {},
  submodules = [],
}: Edit = {}): string {
  const root = mkdtempSync(join(folder, "repo-"));
  made.push(root);
  git(root, ["init", "-q"]);
  for (const [path, content] of Object.entries({ ...MAIN, ...files }))
    if (content !== null) write(root, path, content);
  git(root, ["add", "--all", "--force"]);
  for (const [path, target] of Object.entries(links)) {
    write(root, path, target);
    const id = git(root, ["hash-object", "-w", "--stdin"], target);
    git(root, ["update-index", "--add", "--cacheinfo", `120000,${id},${path}`]);
  }
  for (const path of submodules) {
    mkdirSync(join(root, path), { recursive: true });
    const id = "1".repeat(40);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${id},${path}`]);
  }
  for (const [path, content] of Object.entries(untracked))
    write(root, path, content);
  for (const [path, target] of Object.entries(realLinks)) {
    rmSync(join(root, path), { recursive: true, force: true });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }
  return root;
}

const read = (root: string, installed = trusted) =>
  readReviewHashes({ root, app: "apps/web", installed });

const listChanges = (before: ReviewHashes, after: ReviewHashes) =>
  Object.fromEntries(
    Object.entries(compareItems(before, after))
      .filter(([, change]) => change !== "unchanged")
      .map(([path, change]) => [
        path.replace("apps/web/src/", "").replace(".stories.tsx", ""),
        change,
      ]),
  );

/** A checkout takes more than a second on Windows, so a loop makes it once. */
const known = new WeakMap<object, Promise<ReviewHashes>>();

/** The items that are not the same in two checkouts with these files. */
async function between(
  files: Record<string, string | null>,
  edit: Record<string, string | null>,
  installed = trusted,
) {
  const isUsual = installed === trusted;
  const reading =
    (isUsual && known.get(files)) || read(checkout({ files }), installed);
  if (isUsual) known.set(files, reading);
  const before = await reading;
  const after = await read(
    checkout({ files: { ...files, ...edit } }),
    installed,
  );
  return { before, after, changes: listChanges(before, after) };
}

/** The items of a pull request, and those that are not the same as before. */
async function review(edit: Edit, installed = trusted) {
  const items = await read(checkout(edit), installed);
  const changes = listChanges(base, items);
  const item = (name: string): ReviewHash => {
    const found = items[`apps/web/src/ui/${name}.stories.tsx`];
    if (!found) throw new Error(`No item ${name}`);
    return found;
  };
  return { items, changes, item };
}

const reasonsOf = (item: ReviewHash) =>
  item.kind === "unknown" ? item.reasons : [];
const standInsOf = (item: ReviewHash) =>
  item.kind === "known" ? item.standIns : null;

describe("the review hash", () => {
  it("reads a story whose component comes from an index in another folder", async () => {
    const entry = "apps/web/src/pages/one.stories.tsx";
    const component = "apps/web/src/ui/plain.tsx";
    const { after, changes } = await between(
      {
        "apps/web/src/ui/index.ts": 'export { Plain } from "./plain";',
        [entry]:
          'import { Plain } from "../ui"; export default { component: Plain };',
      },
      { [component]: "export const Plain = () => 2;" },
    );
    expect(after[entry]).toMatchObject({
      kind: "known",
      files: {
        [component]: hashSource(Buffer.from("export const Plain = () => 2;")),
      },
    });
    expect(changes["pages/one"]).toBe("changed");
  });

  it("covers the files of an item by their paths from the root", () => {
    const item = base["apps/web/src/ui/plain.stories.tsx"];
    if (item?.kind !== "known") throw new Error("The item is unknown");
    const hashOf = (text: string) => hashSource(Buffer.from(text));
    // It names nothing of the theme, so the theme is not here.
    expect(item.files).toEqual({
      "apps/web/src/lib/size.ts": hashOf(MAIN["apps/web/src/lib/size.ts"]!),
      // Each story counts as if it had this status.
      "apps/web/src/ui/plain.stories.tsx": hashOf(
        story("Plain", "plain").replace(
          "default {",
          'default {\n  tags: ["proposed"],',
        ),
      ),
      "apps/web/src/ui/plain.tsx": hashOf(PLAIN),
    });
    const lines = Object.entries(item.files).map((entry) => entry.join(" "));
    const text = ["design-kit-review-hash 1", ...lines.sort()].join("\n");
    expect(item.hash).toBe(createHash("sha256").update(text).digest("hex"));
  });

  it("is the same in another folder, and with every item known", async () => {
    expect((await review({})).items).toEqual(base);
    expect(Object.values(base).map(({ kind }) => kind)).toEqual([
      "known",
      "known",
      "known",
    ]);
  });

  it("changes only for the items that use a file", async () => {
    const edits: [path: string, content: string, changes: string[]][] = [
      ["apps/web/src/ui/card.tsx", `${CARD}// New\n`, ["ui/card"]],
      ["apps/web/src/lib/size.ts", "export const size = 2;\n", ["ui/plain"]],
      ["apps/web/src/theme.css", THEME.replace("white", "gray"), ["ui/card"]],
      // The package `tones` reads this token.
      ["apps/web/src/theme.css", THEME.replace("red", "pink"), ["ui/card"]],
    ];
    for (const [path, content, expected] of edits) {
      const { changes } = await review({ files: { [path]: content } });
      expect(Object.keys(changes)).toEqual(expected);
      expect(new Set(Object.values(changes))).toEqual(new Set(["changed"]));
    }
  });
});

describe("the status tag of a story", () => {
  const PATH = "apps/web/src/ui/plain.stories.tsx";
  const START = 'import { Plain } from "./plain";\n';
  const meta = (tags: string) =>
    `${START}export default {\n  component: Plain,\n  tags: ${tags},\n};\n`;
  const changesOf = async (before: string | Buffer, after: string | Buffer) => {
    const [old, now] = [checkout(), checkout()];
    for (const [root, content] of [
      [old, before],
      [now, after],
    ] as const)
      writeFileSync(join(root, PATH), content);
    return listChanges(await read(old), await read(now));
  };
  const changed = { "ui/plain": "changed" };
  const chain = (line: (now: number, last: number) => string) =>
    Array.from({ length: 40 }, (_, at) => `${line(at + 1, at)}\n`).join("");
  const shown = (tag: string) =>
    `${START}const meta = { component: Plain, tags: ["${tag}"] };\nexport default meta;\n`;

  it.each<[string, string, string]>([
    ["another status", meta('["proposed"]'), meta('["agreed"]')],
    [
      "another status beside other tags",
      meta('["autodocs", "agreed", "beta"]'),
      meta('["autodocs", "open", "beta"]'),
    ],
    ["the first status", meta('["autodocs"]'), meta('["autodocs", "agreed"]')],
    [
      "the first tags, as Approve writes them",
      `${START}export default { component: Plain };\n`,
      `${START}export default {\n  tags: ["agreed"], component: Plain };\n`,
    ],
    [
      "a status in a constant of the tags",
      `${START}const tags = ["proposed"];\nexport default { component: Plain, tags };\n`,
      `${START}const tags = ["agreed"];\nexport default { component: Plain, tags };\n`,
    ],
    [
      "another status with Windows line endings",
      meta('["proposed"]').replaceAll("\n", "\r\n"),
      meta('["agreed"]'),
    ],
  ])("asks for no review: %s", async (_, before, after) => {
    expect(await changesOf(before, after)).toEqual({});
  });

  it.each<[string, string | Buffer, string | Buffer]>([
    ["another tag", meta('["proposed", "a"]'), meta('["agreed", "b"]')],
    [
      "another edit of the story",
      meta('["proposed"]'),
      `${meta('["agreed"]')}export const New = {};\n`,
    ],
    [
      "the status of one story",
      `${meta('["agreed"]')}export const A = { tags: ["open"] };\n`,
      `${meta('["agreed"]')}export const A = { tags: ["proposed"] };\n`,
    ],
    [
      "a status that the story shows",
      `${shown("proposed")}export const A = { args: { label: meta.tags[0] } };\n`,
      `${shown("agreed")}export const A = { args: { label: meta.tags[0] } };\n`,
    ],
    [
      "tags that code puts together",
      meta('["proposed"].concat([])'),
      meta('["agreed"].concat([])'),
    ],
    [
      "a byte that is no text",
      Buffer.concat([Buffer.from(`${meta('["agreed"]')}// `), Buffer.of(0xff)]),
      Buffer.concat([Buffer.from(`${meta('["agreed"]')}// `), Buffer.of(0xfe)]),
    ],
  ])("asks for a review: %s", async (_, before, after) => {
    expect(await changesOf(before, after)).toEqual(changed);
  });

  /** The changes after another status, in a story with this text around it. */
  const changesWith = async (
    content: (tag: string) => string,
    files: Files = {},
  ) =>
    (
      await between(
        { ...files, [PATH]: content("open") },
        { [PATH]: content("agreed") },
      )
    ).changes;
  const inMeta =
    (more: string, before = "") =>
    (tag: string) =>
      `${START}${before}const meta = { component: Plain, tags: ["${tag}"], ${more} };\nexport default meta;\n`;
  const inStory = (more: string) => (tag: string) => `${shown(tag)}${more}\n`;
  const inFactory = (more: string) => (tag: string) =>
    `import { preview, schema } from "../lib/preview";\n${START}${more.replace("TAG", tag)}\n`;
  const preview = {
    "apps/web/src/lib/preview.ts":
      "export const preview = { meta: (a) => ({ ...a, story: (b) => b }) };\nexport const schema = preview;\n",
  };
  const MARK = "apps/web/src/lib/mark.tsx";
  const PREVIEW = "apps/web/.storybook/preview.tsx";
  const decorator = (parameter: string, value: string) =>
    `export const mark = (Story, ${parameter}) => <><Story />{${value}}</>;\n`;
  const withMark = (more: string) => (tag: string) =>
    `import { mark } from "../lib/mark";\n${inMeta(more)(tag)}`;
  const LABEL = {
    "apps/web/src/lib/label.ts":
      "export const label = (context) => context.tags[0];\n",
  };

  it.each<[string, (tag: string) => string, Files?]>([
    [
      "in an object of a story",
      inStory("export const A = { render: () => show({ tags: meta.tags }) };"),
    ],
    [
      "in a list of a story",
      inStory("export const A = { args: { all: [{ tags: meta.tags }] } };"),
    ],
    [
      "from the context of render",
      inMeta("render: (args, context) => context.tags.join()"),
    ],
    ["from a part of the context", inMeta("render: (args, { tags }) => tags")],
    ["from the context by a name", inMeta('play: (a) => get(a, "tags")')],
    ["from this", inMeta("label() { return this.tags[0]; }")],
    [
      "from the composed meta",
      inFactory(
        'const meta = preview.meta({ component: Plain, tags: ["TAG"] });\nexport const A = meta.story({ args: meta.composed });',
      ),
      preview,
    ],
    [
      "from a list that is not of the meta",
      inFactory(
        'const field = schema.meta({ tags: ["TAG"] });\nconst meta = preview.meta({ component: Plain });\nexport const A = meta.story({ args: field });',
      ),
      preview,
    ],
    [
      "in a decorator of the story",
      withMark("decorators: [mark]"),
      { [MARK]: decorator("context", "context.tags") },
    ],
    [
      "in a decorator of Storybook",
      shown,
      {
        [PREVIEW]:
          'import { mark } from "../src/lib/mark";\nexport default { decorators: [mark] };\n',
        [MARK]: decorator("{ tags }", "tags"),
      },
    ],
    [
      "in a named export of the preview",
      shown,
      {
        [PREVIEW]:
          'import { mark } from "../src/lib/mark";\nexport const decorators = [mark];\n',
        [MARK]: `import { label } from "./label";\n${decorator("context", "label(context)")}`,
        ...LABEL,
      },
    ],
    [
      "in an addon of the repository",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'export default { addons: ["../src/lib/mark"] };\n',
        [MARK]: `import { label } from "./label";\nexport const decorators = [(Story, context) => label(context)];\n`,
        ...LABEL,
      },
    ],
    [
      "in an addon that is a package of the repository",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'export default { addons: [{ name: "@acme/sdk", options: {} }] };\n',
        "packages/sdk/src/mark.ts":
          "export const decorators = [(Story, context) => context.tags[0]];\n",
      },
    ],
    [
      "in a file that a function of the config names",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'export default { previewAnnotations: (all = []) => all.concat("../src/lib/mark") };\n',
        [MARK]: decorator("{ tags }", "tags"),
      },
    ],
    [
      "in a decorator that another file of the config makes",
      shown,
      {
        [PREVIEW]:
          'import { withLabel } from "./decorators";\nexport default { decorators: [withLabel("a")] };\n',
        "apps/web/.storybook/decorators.tsx":
          'import { label } from "../src/lib/label";\nexport const withLabel = (a) => (Story, context) => <>{a}{label(context)}</>;\n',
        ...LABEL,
      },
    ],
    [
      "in a list of decorators that another file of the config makes",
      shown,
      {
        [PREVIEW]:
          'import { all } from "./decorators";\nexport default { decorators: all() };\n',
        "apps/web/.storybook/decorators.tsx":
          'import { mark } from "../src/lib/mark";\nexport const all = () => [mark];\n',
        [MARK]: decorator("{ tags }", "tags"),
      },
    ],
    [
      "in a function that changes the args",
      shown,
      {
        [PREVIEW]:
          'import { label } from "../src/lib/label";\nexport default { argsEnhancers: [label] };\n',
        ...LABEL,
      },
    ],
    [
      "in what a loader gives to the story",
      inMeta(
        "loaders: [async (context) => ({ info: JSON.stringify(context) })], render: (args, { loaded }) => loaded.info",
      ),
    ],
    [
      "in a decorator with a name of its own",
      inMeta(
        "decorators: [withInfo]",
        "function withInfo(Story, context) { return JSON.stringify(context); }\n",
      ),
    ],
    [
      "in a preview that adds a decorator",
      (tag) =>
        `import { own } from "../lib/mark";\n${START}const meta = own.meta({ component: Plain, tags: ["${tag}"] });\nexport const A = meta.story({});\n`,
      {
        [MARK]: `${decorator("{ tags }", "tags")}export const own = { meta: (a) => ({ ...a, decorators: [mark], story: (b) => b }) };\n`,
      },
    ],
    [
      "in a function that gets the whole meta",
      (tag) =>
        `import { label } from "../lib/label";\n${shown(tag)}export const A = { args: { text: label(meta) } };\n`,
      LABEL,
    ],
    ...[
      ["container", "docs: { container: mark }"],
      ["page", "docs: { page: () => <Mark /> }"],
      ["source", "docs: { source: { transform: mark } }"],
      [
        "container in the file",
        "docs: { container: ({ context, children }) => show(context, mark) }",
      ],
    ].map(([name, docs]): [string, typeof shown, Files] => [
      `in the ${name} of a docs page`,
      shown,
      {
        [PREVIEW]: `import { mark, mark as Mark } from "../src/lib/mark";\nexport default { parameters: { ${docs} } };\n`,
        [MARK]: "export const mark = (context) => context.tags[0];\n",
      },
    ]),
    [
      "with the whole context in the source of a docs page",
      inMeta(
        "parameters: { docs: { source: { transform: (code, context) => code + JSON.stringify(context) } } }",
      ),
    ],
    ...[
      ["an element", "<p><Story />{useLabel()}</p>"],
      ["a call for an element", 'createElement("p", null, useLabel())'],
      ["a name", "{ const title = useLabel(); return title; }"],
    ].map(([name, body]): [string, typeof shown, Files] => [
      `in a function that a decorator calls in ${name}`,
      shown,
      {
        [PREVIEW]: `import { useLabel } from "../src/lib/label";\nexport default { decorators: [(Story) => ${body}] };\n`,
        "apps/web/src/lib/label.ts":
          "export const useLabel = () => useStoryContext().tags[0];\n",
      },
    ]),
    [
      "in a decorator with the name of a setting",
      inMeta(
        "decorators: [title]",
        "const title = (Story, context) => JSON.stringify(context);\n",
      ),
    ],
    [
      "in a loader with a name of its own",
      inMeta(
        "loaders: [load], render: (args, { loaded }) => loaded.info",
        "const load = async (context) => ({ info: JSON.stringify(context) });\n",
      ),
    ],
    [
      "in a decorator with other names",
      inMeta(
        "decorators: [frame]",
        "const frame = (Inner, all) => <><Inner />{JSON.stringify(all)}</>;\n",
      ),
    ],
    ...[
      [
        "a function that makes the config",
        'import { make } from "../src/lib/mark";\nexport default make();\n',
      ],
      [
        "a list of the config",
        'const more = ["../src/lib/mark"];\nexport default { addons: [...more] };\n',
      ],
      [
        "a function of the config",
        'function add(all = []) { return [...all, "../src/lib/mark"]; }\nexport default { previewAnnotations: add };\n',
      ],
    ].map(([name, config]): [string, typeof shown, Files] => [
      `in a file behind ${name}`,
      shown,
      {
        "apps/web/.storybook/main.ts": config!,
        [MARK]: decorator("{ tags }", "tags"),
      },
    ]),
    [
      "in a decorator with the whole context in the preview",
      shown,
      {
        [PREVIEW]:
          "export default { decorators: [(Story, context) => JSON.stringify(context)] };\n",
      },
    ],
    [
      "in a file behind a decorator",
      withMark("decorators: [mark]"),
      {
        [MARK]: `import { label } from "./label";\n${decorator("context", "label(context)")}`,
        ...LABEL,
      },
    ],
    [
      "in a story that a function makes",
      (tag) =>
        `import { make } from "../lib/mark";\n${shown(tag)}export const A = make({});\n`,
      {
        [MARK]: `import { label } from "./label";\nexport const make = (story) => ({ ...story, render: (args, context) => label(context) });\n`,
        ...LABEL,
      },
    ],
    [
      "in a story of another file",
      (tag) =>
        `import { base } from "../lib/mark";\n${shown(tag)}export const A = { ...base };\n`,
      { [MARK]: "export const base = { render: (a, { tags }) => tags[0] };\n" },
    ],
    [
      "with the whole context",
      inMeta("render: (args, context) => JSON.stringify(context)"),
    ],
    [
      "with the rest of the context",
      inMeta("render: (args, { id, ...rest }) => JSON.stringify(rest)"),
    ],
    [
      "in an old story",
      (tag) =>
        `import { mark } from "../lib/mark";\n${shown(tag)}export const A = (args) => null;\nA.decorators = [mark];\n`,
      { [MARK]: decorator("{ tags }", "tags") },
    ],
  ])(
    "asks for a review when code shows the tag %s",
    async (_, story, files) => {
      expect(await changesWith(story, files)).toMatchObject(changed);
    },
  );

  it("asks for a review of a component that shows the tag of another story", async () => {
    const files = {
      "apps/web/src/ui/card.tsx":
        'import meta from "./plain.stories";\nexport const Card = () => meta.tags.join();\n',
    };
    expect(await changesWith(shown, files)).toEqual({ "ui/card": "changed" });
    const given = {
      "apps/web/src/ui/card.tsx":
        "export const Card = ({ meta }) => meta.tags.join();\n",
      "apps/web/src/ui/card.stories.tsx": `import meta from "./plain.stories";\n${story("Card", "card")}export const A = { args: { meta } };\n`,
    };
    expect(await changesWith(shown, given)).toEqual({ "ui/card": "changed" });
    const handedOn = {
      "apps/web/src/lib/all.ts":
        'import * as Plain from "../ui/plain.stories";\nexport const all = { meta: Plain.default };\n',
      "apps/web/src/ui/card.tsx":
        'import { all } from "../lib/all";\nexport const Card = () => all.meta.tags.join();\n',
    };
    expect(await changesWith(shown, handedOn)).toEqual({
      "ui/card": "changed",
    });
  });

  it.each<[string, (tag: string) => string, Files?]>([
    ["nothing", shown],
    ["args", inStory('export const A = { args: { tags: ["new"] } };')],
    [
      "functions that show no context",
      inMeta(
        "decorators: [(Story) => <Story />, (Story, context) => Story(context), (Story, context) => Story({ ...context, args: {} })], render: (args, { id }) => id, play: async ({ canvas }) => canvas.focus()",
      ),
    ],
    [
      "a part of the context in a name",
      inMeta(
        "decorators: [(Story, context) => { const { globals } = context; return <Story key={globals.locale} />; }]",
      ),
    ],
    [
      "imports that get no context",
      (tag) =>
        `import { Row, first } from "../lib/mark";\n${inMeta(
          "args: { row: first([]) }, parameters: { row: Row }, render: (args) => <Row {...args}>{[1].map((item, index) => <i key={index}>{String(index)}</i>)}</Row>",
        )(
          tag,
        )}type Story = StoryObj<typeof meta>;\nexport const A: Story = { args: { ...meta.args } };\n`,
      {
        [MARK]:
          "export const Row = ({ tags }) => tags;\nexport const first = (post) => post.tags;\n",
      },
    ],
    ...[
      ["a helper", "const name = (first, last) => `${first} ${last}`;"],
      ["a helper with a list", 'const join = (...parts) => parts.join(" ");'],
      [
        "a promise",
        "const wait = () => new Promise((resolve, reject) => { setTimeout(resolve, 1); on(reject); });",
      ],
      [
        "a ref",
        "const Box = forwardRef((props, ref) => <div ref={ref} {...props} />);",
      ],
      [
        "a decorator with settings",
        "const pad = (x, y) => (Story) => <div style={{ padding: [x, y] }}><Story /></div>;",
      ],
      [
        "a play function that starts another",
        "const play = async (context) => { await A.play(context); };",
      ],
    ].map(([name, code]): [string, typeof shown] => [
      name!,
      inMeta("args: {}", `${code}\n`),
    ]),
    [
      "the config that Storybook writes",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'import { dirname } from "path";\nimport { fileURLToPath } from "url";\nfunction getAbsolutePath(value) {\n  return dirname(fileURLToPath(import.meta.resolve(`${value}/package.json`)));\n}\nexport default {\n  stories: ["../src/**/*.stories.@(js|jsx|mjs|ts|tsx)"],\n  addons: [getAbsolutePath("@storybook/addon-docs")],\n  framework: getAbsolutePath("@storybook/react-vite"),\n};\n',
        [PREVIEW]:
          'const preview = { parameters: { controls: { matchers: { date: /Date$/i } }, a11y: { test: "todo" } } };\nexport default preview;\n',
      },
    ],
    [
      "an option of an addon that names nothing",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'const root = fileURLToPath(new URL("..", import.meta.url));\nexport default { addons: [{ name: "@storybook/addon-themes", options: { theme: "light" } }] };\n',
      },
    ],
    [
      "a config that imports a file that reads tags",
      shown,
      {
        "apps/web/.storybook/main.ts":
          'import { first } from "../src/lib/mark";\nexport default { addons: ["@storybook/addon-docs"], viteFinal: (config, options) => first(config, options) };\n',
        [MARK]: "export const first = (post) => post.tags[0];\n",
      },
    ],
    [
      "a preview that gives no context to a file that reads tags",
      shown,
      {
        [PREVIEW]:
          'import { COLOR } from "../src/lib/mark";\nexport default { parameters: { color: COLOR }, decorators: [(Story) => <Story />] };\n',
        [MARK]:
          'export const COLOR = "red";\nexport const first = (post) => post.tags[0];\n',
      },
    ],
    [
      "a part of the context",
      inMeta("render: (args, context) => context.globals.locale"),
    ],
    [
      "an old story",
      inStory(
        "const Template = (args) => <Plain {...args} />;\nexport const A = Template.bind({});",
      ),
    ],
    [
      "a story from another one",
      inStory(
        "export const A = { args: {} };\nexport const B = { ...A, args: { ...A.args } };",
      ),
    ],
    [
      "a factory",
      inFactory(
        'const meta = preview.meta({ component: Plain, tags: ["TAG"] });\nexport const A = meta.story({ args: {} });\nexport const B = meta.story();',
      ),
      preview,
    ],
  ])(
    "asks for no review of a component with tags of its own, and a story with %s",
    async (_, content, files = {}) => {
      const own = {
        "apps/web/src/ui/plain.tsx":
          "export const Plain = ({ tags }) => <Row tags={tags} />;\n",
        [PREVIEW]: 'export default { tags: ["autodocs"] };\n',
      };
      expect(await changesWith(content, { ...own, ...files })).toEqual({});
    },
  );

  it("asks for no review of a story with a decorator that reads no tags", async () => {
    const files = { [MARK]: decorator("context", "context.globals.locale") };
    const importer = {
      "apps/web/src/ui/card.stories.tsx": `import * as Other from "./plain.stories";\n${story("Card", "card")}export const A = { args: Other.A.args };\n`,
    };
    expect(
      await changesWith(withMark("decorators: [mark]"), {
        ...files,
        ...importer,
      }),
    ).toEqual({});
  });

  it.each<[string, (tag: string) => string]>([
    [
      "arrays in one another",
      (tag) =>
        `${START}const a0 = ["${tag}"];\n${chain((now, last) => `const a${now} = [...a${last}, ...a${last}];`)}export default { component: Plain, tags: a40 };\n`,
    ],
    [
      "objects in one another",
      (tag) =>
        `${START}const a0 = { component: Plain, tags: ["${tag}"] };\n${chain((now, last) => `const a${now} = { ...a${last}, ...a${last} };`)}export default { ...a40 };\n`,
    ],
    [
      "a name with two values",
      (tag) =>
        `${START}var a0 = ["${tag}"];\n${chain((now, last) => `var a${now} = [...a${last}, ...a${last}];`)}var tags = a40;\nvar tags = ["${tag}"];\nexport default { component: Plain, tags };\n`,
    ],
    [
      "a list of names behind other names",
      (tag) =>
        `${START}var a0 = "${tag}";\n${Array.from({ length: 900 }, (_, at) => `var a${at + 1} = a${at};\n`).join("")}var tags = [${"a900, ".repeat(900)}];\nvar tags = ["${tag}"];\nexport default { component: Plain, tags };\n`,
    ],
    [
      "a story that makes itself",
      (tag) =>
        `${START}export default { component: Plain, tags: ["${tag}", "a"].concat() };\nexport const A = meta.story(A);\n`,
    ],
    [
      "a meta that names itself",
      (tag) =>
        `${START}const meta = preview.meta(meta);\nexport const A = { tags: ["${tag}"] };\n`,
    ],
  ])("reads a hostile story in a short time: %s", async (_, content) => {
    const start = performance.now();
    expect(await changesWith(content)).toEqual(changed);
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it("keeps the review hash, so an approval stays", async () => {
    const [before, after] = [
      await review({ files: { [PATH]: meta('["proposed"]') } }),
      await review({ files: { [PATH]: meta('["agreed"]') } }),
    ];
    expect(after.item("plain")).toEqual(before.item("plain"));
  });
});

describe("an import", () => {
  it("leads to the index file of a folder, with settings from another file", async () => {
    const { item } = await review({
      files: {
        "apps/web/tsconfig.json": json({ extends: "./base.json" }),
        "apps/web/base.json": json({
          compilerOptions: { paths: { "~/*": ["./src/*"] } },
        }),
        "apps/web/src/ui/plain.tsx":
          'import { a } from "~/parts";\nexport const Plain = () => a;\n',
        "apps/web/src/parts/index.ts": "export const a = 1;\n",
      },
    });
    expect(standInsOf(item("plain"))).toEqual([]);
    expect(Object.keys(item("plain").files ?? {})).toEqual([
      "apps/web/src/parts/index.ts",
      "apps/web/src/ui/plain.stories.tsx",
      "apps/web/src/ui/plain.tsx",
    ]);
  });
});

describe("the order of the exports in an index file", () => {
  const INDEX = "apps/web/src/lib/index.ts";
  const lines = ['export { size } from "./size";', 'export { a } from "./a";'];
  const swap = { [INDEX]: `${[...lines].reverse().join("\n")}\n` };
  const withCode = (code: string) => ({
    "apps/web/src/ui/plain.tsx": `${code}\n${PLAIN}`,
    "apps/web/src/lib/a.ts": "export const a = 1;\n",
    [INDEX]: `${lines.join("\n")}\n`,
  });

  it.each([
    'import "~/lib";',
    'import * as lib from "~/lib";',
    'import { size } from "~/lib";\nimport "~/lib";',
    'export * from "~/lib";',
    'const lib = import("~/lib");',
  ])("counts for an import without a name: %s", async (code) => {
    const { changes } = await between(withCode(code), swap);
    expect(changes).toEqual({ "ui/plain": "changed" });
  });

  it("does not count for an import of a name", async () => {
    const code = 'import { size } from "~/lib";';
    expect((await between(withCode(code), swap)).changes).toEqual({});
  });

  it("counts a new directive for an import of a name", async () => {
    const code = 'import { size } from "~/lib";';
    const edit = { [INDEX]: `"use client";\n${lines.join("\n")}\n` };
    expect((await between(withCode(code), edit)).changes).toEqual({
      "ui/plain": "changed",
    });
  });

  it("counts in an index file behind the first one", async () => {
    const inner = "apps/web/src/lib/inner.ts";
    const files = {
      ...withCode('import "~/lib";'),
      [INDEX]: 'export { size } from "./inner";\n',
      [inner]: `${lines.join("\n")}\n`,
    };
    const plain = { "ui/plain": "changed" };
    const other = { "apps/web/src/lib/a.ts": "export const a = 2;\n" };
    expect((await between(files, { [inner]: swap[INDEX]! })).changes).toEqual(
      plain,
    );
    expect((await between(files, other)).changes).toEqual(plain);
  });
});

describe("an import of a type", () => {
  const TYPES = "apps/web/src/lib/types.ts";
  const withCode = (code: string) => ({
    "apps/web/src/ui/plain.tsx": `${code}\n${PLAIN}`,
    "apps/web/src/lib/index.ts":
      'export { size } from "./size";\nexport type { T } from "./types";\n',
    [TYPES]: "export type T = 1;\n",
  });
  const edit = { [TYPES]: "export type T = 2;\n" };

  it.each([
    'import type { T } from "~/lib/types";',
    'export type { T } from "~/lib/types";',
    'export const a: import("~/lib/types").T = 1;',
    'import * as lib from "~/lib";',
    'import { type T } from "~/lib";',
  ])("asks for no new review after an edit there: %s", async (code) => {
    const { before, changes } = await between(withCode(code), edit);
    expect(before["apps/web/src/ui/plain.stories.tsx"]?.kind).toBe("known");
    expect(changes).toEqual({});
  });

  describe("that some builds keep", () => {
    const settings = (compilerOptions: object) => ({
      "apps/web/tsconfig.json": json({
        compilerOptions: { paths: { "~/*": ["./src/*"] }, ...compilerOptions },
      }),
    });
    const inline = 'import { type T } from "~/lib/types";';
    const runs = {
      "apps/web/src/lib/index.ts":
        'export type { T } from "./types";\nexport { t } from "./types";\n',
    };
    const DECORATED =
      'import type { T } from "~/lib/types";\nexport class Box { @prop size!: T; }';

    it.each<[string, Record<string, string>, string[]]>([
      ["the default settings", withCode(inline), []],
      [
        "verbatimModuleSyntax",
        { ...withCode(inline), ...settings({ verbatimModuleSyntax: true }) },
        ["ui/plain"],
      ],
      [
        "settings that nobody can read",
        {
          ...withCode(inline),
          "apps/web/tsconfig.json": json({
            extends: "@acme/not-installed/web.json",
            compilerOptions: { paths: { "~/*": ["./src/*"] } },
          }),
        },
        ["ui/plain"],
      ],
      [
        "an index file that runs the file",
        {
          ...withCode('import { type T } from "~/lib";'),
          ...{ ...runs, ...settings({ verbatimModuleSyntax: true }) },
        },
        ["ui/plain"],
      ],
      [
        "an index file and the default settings",
        { ...withCode('import { type T } from "~/lib";'), ...runs },
        [],
      ],
      [
        "metadata for decorators",
        {
          ...withCode(DECORATED),
          ...settings({ emitDecoratorMetadata: true }),
        },
        ["ui/plain"],
      ],
      ["a decorator without metadata", withCode(DECORATED), []],
    ])("follows the settings of the app: %s", async (_, files, expected) => {
      const { before, changes } = await between(files, edit);
      expect(before["apps/web/src/ui/plain.stories.tsx"]?.kind).toBe("known");
      expect(Object.keys(changes)).toEqual(expected);
    });

    it("notices another order behind an index file, with metadata", async () => {
      const inner = "apps/web/src/boot/inner.ts";
      const lines = (two: string) =>
        `export { one } from "./state";\nexport { two } from "../lib/${two}";\n`;
      const files = {
        ...withCode(
          `import "~/boot";\nimport "~/lib/alpha";\nimport "~/lib/beta";\n${DECORATED}`,
        ),
        ...settings({ emitDecoratorMetadata: true }),
        "apps/web/src/boot/index.ts": 'export { one } from "./inner";\n',
        [inner]: lines("alpha"),
        "apps/web/src/boot/state.ts": "export const one = 1;\n",
        "apps/web/src/lib/alpha.ts": "export const two = 1;\n",
        "apps/web/src/lib/beta.ts": "export const two = 2;\n",
      };
      const { changes } = await between(files, { [inner]: lines("beta") });
      expect(changes).toEqual({ "ui/plain": "changed" });
    });

    it.each([
      ["with the setting", true, ["ui/plain"]],
      ["without it", false, []],
    ])(
      "counts what else the index file runs %s",
      async (_, verbatimModuleSyntax, expected) => {
        const path = "apps/web/src/lib/init.ts";
        const files = {
          ...withCode('import { type T } from "~/lib";'),
          ...settings({ verbatimModuleSyntax }),
          "apps/web/src/lib/index.ts":
            'export type { T } from "./types";\nexport { config } from "./init";\n',
          [path]: 'export const config = { color: "red" };\n',
        };
        const { changes } = await between(files, {
          [path]: 'export const config = { color: "blue" };\n',
        });
        expect(Object.keys(changes)).toEqual(expected);
      },
    );
  });

  it("counts when the file is also imported for its code", async () => {
    const code = 'import type { T } from "~/lib/types";\nimport "~/lib/types";';
    expect((await between(withCode(code), edit)).changes).toEqual({
      "ui/plain": "changed",
    });
  });

  it("makes no item unknown when the file is hidden", async () => {
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx": `import type { T } from "./linked";\n${PLAIN}`,
      },
      links: { "apps/web/src/ui/linked.ts": "../../../../linked.ts" },
    });
    expect(item("plain").kind).toBe("known");
  });
});

describe("the items", () => {
  it("are the stories of the app and the MDX files in its source", async () => {
    const { changes } = await review({
      files: {
        "apps/web/src/design/Colors.mdx": "# Colors\n",
        "apps/web/other/menu.stories.jsx": "export default {};\n",
        "apps/web/README.mdx": "# Web\n",
        "packages/sdk/src/logo.stories.tsx": "export default {};\n",
        "apps/web/src/ui/plain.stories.tsx": null,
      },
      untracked: { "apps/web/src/ui/new.stories.tsx": "export default {};\n" },
    });
    expect(changes).toEqual({
      "apps/web/other/menu.stories.jsx": "added",
      "design/Colors.mdx": "added",
      "ui/plain": "removed",
      // Every file of the package counts, so its new story does too.
      "ui/badge": "changed",
    });
  });
});

describe("packages", () => {
  it("come from the default branch and never from the pull request", async () => {
    const { items } = await review({
      untracked: {
        "apps/web/node_modules/tones/package.json": json({ name: "tones" }),
        "apps/web/node_modules/tones/index.js": "export const tone = 'new';\n",
        "apps/web/node_modules/@acme/sdk/package.json": json(SDK),
        "node_modules/tones/package.json": json({ name: "tones" }),
      },
    });
    expect(items).toEqual(base);
  });

  it("make an item unknown when the commit has its own copy", async () => {
    const { item, changes } = await review({
      files: { "apps/web/src/node_modules/tones/index.js": "" },
    });
    expect(item("card")).toEqual({
      kind: "unknown",
      reasons: [
        "The commit has its own copy of tones in node_modules, and apps/web/src/ui/card.tsx imports it",
      ],
      files: null,
    });
    expect(changes).toEqual({ "ui/card": "unknown" });
  });

  it("make an item unknown when the default branch lacks them", async () => {
    const { item, changes } = await review({
      files: { "apps/web/src/ui/plain.tsx": `import "fades";\n${PLAIN}` },
    });
    expect(reasonsOf(item("plain"))).toEqual([
      "fades is not installed on the default branch",
    ]);
    expect(changes).toEqual({ "ui/plain": "unknown" });
  });

  it("count for nothing when they only have types", async () => {
    const plain = `import type { Fade } from "fades";\nimport { type Shape } from "shapes";\n${PLAIN}`;
    const { item } = await review({
      files: { "apps/web/src/ui/plain.tsx": plain },
    });
    expect(item("plain").kind).toBe("known");
    expect(standInsOf(item("plain"))).toEqual([]);
  });

  it("make an item unknown when the commit asks for another range", async () => {
    const tones = (range: string) =>
      json({ ...WEB, dependencies: { ...WEB.dependencies, tones: range } });
    const { item, changes } = await review({
      files: { "apps/web/package.json": tones("^2.0.0") },
    });
    expect(reasonsOf(item("card"))).toEqual([
      "The pull request asks for tones ^2.0.0, and the default branch asks for tones catalog:",
    ]);
    expect(item("plain").kind).toBe("known");
    // Its files are the same. The reason names the package for the reviewer.
    expect(changes).toEqual({});

    const both = await review({
      files: {
        "apps/web/package.json": tones("^2.0.0"),
        "apps/web/src/ui/card.tsx": `${CARD}// New\n`,
      },
    });
    expect(both.changes).toEqual({ "ui/card": "unknown" });
  });

  it("make an item unknown when a shared setting changes the range", async () => {
    const reasonFor = async (files: Files) =>
      reasonsOf((await review({ files })).item("card"));
    expect(
      await reasonFor({
        "pnpm-workspace.yaml": WORKSPACE.replace("tones: ^1", "tones: ^2"),
      }),
    ).toEqual([
      "pnpm-workspace.yaml can set another version of tones than on the default branch",
    ]);
    expect(
      await reasonFor({
        "package.json": json({
          name: "acme",
          pnpm: { overrides: { tones: "2.0.0" } },
        }),
      }),
    ).toEqual([
      "package.json can set another version of tones than on the default branch",
    ]);
    expect(
      await reasonFor({
        "pnpm-workspace.yaml": WORKSPACE.replace("other: ^1", "other: ^2"),
        "package.json": json({ name: "acme", scripts: { build: "x" } }),
      }),
    ).toEqual([]);
  });

  it("make an item unknown when a package of the repository is gone", async () => {
    const { item } = await review({
      files: Object.fromEntries(
        Object.keys(MAIN)
          .filter((path) => path.startsWith("packages/sdk/"))
          .map((path) => [path, null]),
      ),
    });
    expect(item("badge")).toMatchObject({ kind: "unknown", files: null });
    expect(reasonsOf(item("badge"))[0]).toContain(
      "packages/sdk has @acme/sdk on the default branch, and not in the pull request",
    );
  });
});

describe("a package that a build writes", () => {
  it("counts with every file that a build can read", async () => {
    const item = base["apps/web/src/ui/badge.stories.tsx"]!;
    expect(standInsOf(item)).toEqual(["@acme/sdk"]);
    expect(Object.keys(item.files ?? {})).toEqual(
      expect.arrayContaining([
        "packages/sdk/package.json",
        "packages/sdk/src/index.ts",
        "packages/sdk/src/unused.ts",
        "packages/shared/src/index.ts",
      ]),
    );
    expect(standInsOf(base["apps/web/src/ui/card.stories.tsx"]!)).toEqual([]);
  });

  it("gives the same hash with and without the built files", async () => {
    const { items } = await review({
      untracked: {
        "packages/sdk/dist/index.js": "export const Logo = 'built';\n",
        "packages/sdk/dist/theme.css": ":root { --color-edge: green; }\n",
      },
    });
    expect(items).toEqual(base);
  });

  it("changes with its files, its packages and the tokens it names", async () => {
    const edits: Files[] = [
      { "packages/sdk/src/unused.ts": "export const unused = 2;\n" },
      { "packages/sdk/src/words.md": "# New\n" },
      { "packages/sdk/src/added.ts": "" },
      { "packages/shared/src/index.ts": 'export const mark = "m-2";\n' },
      { "apps/web/src/theme.css": THEME.replace("blue", "navy") },
    ];
    for (const files of edits)
      expect((await review({ files })).changes).toEqual({
        "ui/badge": "changed",
      });
  });

  const readme = {
    "packages/sdk/README.md": "# New, see src/logo.test.ts\n",
    "packages/sdk/LICENSE": "MIT\n",
    "packages/sdk/src/logo.test.ts": "export const logo = 1;\n",
  };

  it("does not count its README and its tests", async () => {
    expect((await review({ files: readme })).changes).toEqual({});
    const files = {
      "packages/sdk/package.json": json({ ...SDK, files: ["README.md"] }),
    };
    const { changes } = await between(files, readme);
    expect(changes).not.toHaveProperty(["ui/badge"]);
  });

  it.each<[string, Files]>([
    [
      "an import",
      { "packages/sdk/src/index.ts": 'import text from "../README.md?raw";\n' },
    ],
    [
      "an import, beside another file with the same name",
      {
        "packages/sdk/src/index.ts": 'import text from "../README.md?raw";\n',
        // It comes later in the list.
        "packages/sdk/src/z/README.md": "# Z\n",
      },
    ],
    [
      "an import through package.json",
      {
        "packages/sdk/src/index.ts": 'import text from "#copy?raw";\n',
        "packages/sdk/package.json": json({
          ...SDK,
          imports: { "#copy": "./README.md" },
        }),
      },
    ],
    [
      "an export",
      { "packages/sdk/src/index.ts": 'export * from "./logo.test";\n' },
    ],
    [
      "a script",
      {
        "packages/sdk/package.json": json({
          ...SDK,
          scripts: { build: "node build.js README.md" },
        }),
      },
    ],
  ])("counts its README or a test that %s names", async (_, files) => {
    const { changes } = await between(files, readme);
    expect(changes).toMatchObject({ "ui/badge": "changed" });
  });

  it("counts no file of the page around the previews, unless a preview imports it", async () => {
    const manager = {
      "apps/web/.storybook/manager.ts": "export const tag = 1;\n",
      "apps/web/.storybook/manager-head.html": "<title>Kit</title>\n",
    };
    expect((await review({ files: manager })).changes).toEqual({});
    const files = {
      "apps/web/.storybook/preview.ts": 'import "./manager";\n',
      "apps/web/.storybook/manager.ts": "export const tag = 0;\n",
    };
    const before = await read(checkout({ files }));
    const after = await read(checkout({ files: { ...files, ...manager } }));
    expect(Object.values(compareItems(before, after))).toEqual([
      ...["changed", "changed", "changed"],
    ]);
  });

  it("takes no words from a font that a script embeds", async () => {
    const theme = `${THEME}.kbd { color: red; }\n`;
    const files = (font: string, color = "red") => ({
      "apps/web/src/theme.css": theme.replace("color: red", `color: ${color}`),
      "apps/web/.storybook/preview.ts": 'import "@acme/sdk";\n',
      "packages/sdk/src/font.ts": `export const font = "${font}";\n`,
      "apps/web/src/ui/plain.tsx": 'export const Plain = () => "kbd";\n',
    });
    const changed = async (font: string) => {
      const before = await read(checkout({ files: files(font) }));
      const after = await read(checkout({ files: files(font, "blue") }));
      return Object.entries(compareItems(before, after)).flatMap(
        ([story, state]) => (state === "changed" ? [story] : []),
      );
    };
    const text = `${"d09GMgAB".repeat(20)}/Kbd+${"AAAABbQA".repeat(20)}==`;
    expect(await changed(`data:font/woff2;base64,${text}`)).toEqual([
      "apps/web/src/ui/plain.stories.tsx",
    ]);
    expect(await changed("a Kbd is a key")).toHaveLength(3);
  });

  it("counts for the theme with every token that it names", async () => {
    const theme = `@import "@acme/sdk/theme.css";\n${THEME}`;
    const files = {
      "apps/web/src/theme.css": theme,
      "packages/sdk/src/theme.css": ":root { --page: var(--color-edge); }\n",
    };
    const before = await read(checkout({ files }));
    const after = await read(
      checkout({
        files: {
          ...files,
          "apps/web/src/theme.css": theme.replace("blue", "navy"),
        },
      }),
    );
    expect(Object.values(compareItems(before, after))).toEqual([
      "changed",
      "changed",
      "changed",
    ]);
    expect(standInsOf(before["apps/web/src/ui/plain.stories.tsx"]!)).toEqual([
      "@acme/sdk",
    ]);
  });

  it("does not follow the settings of a linter or a test", async () => {
    const files = {
      "packages/sdk/eslint.config.js": 'import "lint-rules";\n',
      "packages/sdk/src/index.test.ts": 'import "test-tools";\n',
      "packages/sdk/package.json": json({
        ...SDK,
        devDependencies: { "lint-rules": "^1.0.0", "test-tools": "^1.0.0" },
      }),
    };
    const { item, changes } = await review({ files });
    expect(item("badge").kind).toBe("known");
    expect(Object.keys(item("badge").files ?? {})).toEqual(
      expect.arrayContaining([
        "packages/sdk/eslint.config.js",
        "packages/sdk/package.json",
      ]),
    );
    expect(changes).toEqual({ "ui/badge": "changed" });
    // The settings of a build can decide what is in the built file.
    const build = await review({
      files: {
        "packages/sdk/tsdown.config.ts": 'import "build-tools";\n',
        "packages/sdk/package.json": json({
          ...SDK,
          devDependencies: { "build-tools": "^1.0.0" },
        }),
      },
    });
    expect(reasonsOf(build.item("badge"))).toEqual([
      "build-tools is not installed on the default branch",
    ]);
  });

  it("follows the package.json of the pull request", async () => {
    const { item, changes } = await review({
      files: {
        "packages/sdk/package.json": json({
          ...SDK,
          exports: { ".": "./src/index.ts" },
        }),
      },
    });
    expect(changes).toEqual({ "ui/badge": "changed" });
    expect(standInsOf(item("badge"))).toEqual([]);
  });

  it("is the app itself for a file that the app lacks", async () => {
    const files = {
      "apps/web/src/ui/plain.tsx": `import "~/made/icons";\n${PLAIN}`,
      "apps/web/design-approvals/ui/plain.json": "{}\n",
    };
    const { item } = await review({ files });
    expect(standInsOf(item("plain"))).toContain("web");
    const paths = Object.keys(item("plain").files ?? {});
    expect(paths).toContain("apps/web/src/ui/card.tsx");
    expect(paths.filter((path) => path.includes("design-approvals"))).toEqual(
      [],
    );
  });

  it("is not needed for the class table that Design-Kit writes", async () => {
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx": `import "~/lib/cn-tables";\n${PLAIN}`,
      },
    });
    expect(standInsOf(item("plain"))).toEqual([]);
  });
});

describe("a package whose sources the app names", () => {
  const SOURCES = {
    "@acme/sdk": {
      "dist/*.js": "src/*",
      "dist/theme.css": "scripts/theme.ts",
      "src/generated/*": ["scripts/icons.ts", "artwork"],
    },
  };
  const INDEX =
    'export { Logo } from "./logo";\nexport { other } from "./other";\n';
  const files = {
    "packages/sdk/src/index.ts": INDEX,
    "packages/sdk/src/logo.ts":
      'import { mark } from "@acme/shared";\nimport { icon } from "./generated/icons.js";\nexport const Logo = () => `${mark} ${icon}`;\n',
    "packages/sdk/src/other.ts": "export const other = 1;\n",
    "packages/sdk/scripts/theme.ts": 'import "./colors";\n',
    "packages/sdk/scripts/colors.ts": "export const red = 1;\n",
    "packages/sdk/scripts/icons.ts": "export const icons = 1;\n",
    "packages/sdk/artwork/dog/a.svg": "<svg />\n",
  };
  const readWith = async (edit: Edit, packageSources = SOURCES) => {
    const notes = new Set<string>();
    const items = await readReviewHashes({
      ...{ root: checkout(edit), app: "apps/web", installed: trusted },
      ...{ packageSources, onNote: (note) => void notes.add(note) },
    });
    return { items, notes: [...notes] };
  };
  const changesOf = async (edit: Files, more: Files = {}, sources = SOURCES) =>
    listChanges(
      (await readWith({ files: { ...files, ...more } }, sources)).items,
      (await readWith({ files: { ...files, ...more, ...edit } }, sources))
        .items,
    );

  // One test for each edit, because Git is slow on Windows.
  it.each([
    ["sdk/src/logo.ts", "export const Logo = 2;\n"],
    ["sdk/src/index.ts", INDEX.replace("./logo", "./other")],
    // Behind the generated file, which Git does not have.
    ["sdk/scripts/icons.ts", "export const icons = 2;\n"],
    ["sdk/artwork/dog/a.svg", "<svg>2</svg>\n"],
    ["sdk/artwork/new.svg", "<svg />\n"],
    ["shared/src/index.ts", "export const mark = 2;\n"],
  ])("counts %s, which the named source leads to", async (path, content) => {
    expect(await changesOf({ [`packages/${path}`]: content })).toEqual({
      "ui/badge": "changed",
    });
  });

  it.each([
    // Another name of the index file.
    ["src/other.ts", "export const other = 2;\n"],
    ["src/unused.ts", "export const unused = 2;\n"],
    ["README.md", "# New\n"],
    ["package.json", json({ ...SDK, version: "2.0.0" })],
  ])("does not count %s next to the named source", async (path, content) => {
    expect(await changesOf({ [`packages/sdk/${path}`]: content })).toEqual({});
  });

  it("notices a directive in the index file that an entry names", async () => {
    const index = "packages/sdk/src/index.ts";
    const client = `"use client";\n${INDEX}`;
    const badge = { "ui/badge": "changed" };
    expect(await changesOf({ [index]: client })).toEqual(badge);
    // After other code, or with an escape, it is no directive for React.
    for (const text of [
      `${INDEX}"use client";\n`,
      `"use\\x20client";\n${INDEX}`,
    ])
      expect([
        text,
        await changesOf({ [index]: text }, { [index]: client }),
      ]).toEqual([text, badge]);
    expect(await changesOf({ [index]: `${INDEX}"use client";\n` })).toEqual({});
  });

  describe("waits for no package that the default branch has as optional and did not install", () => {
    const adapter = {
      "packages/sdk/src/adapter.ts": 'export * from "renderer";\n',
    };
    const asks = (range: string, optional = true): Files => ({
      "packages/sdk/package.json": json({
        ...SDK,
        peerDependencies: { renderer: range },
        ...(optional && {
          peerDependenciesMeta: { renderer: { optional: true } },
        }),
      }),
    });
    const kindWith = async (there: Files, now: Files) => {
      const items = await readReviewHashes({
        root: checkout({ files: { ...files, ...adapter, ...now } }),
        app: "apps/web",
        installed: checkout({ ...INSTALL, files: { ...files, ...there } }),
      });
      return items["apps/web/src/ui/badge.stories.tsx"]?.kind;
    };
    const own = {
      "packages/renderer/package.json": json({ name: "renderer" }),
      "packages/renderer/index.js": "export const a = 1;\n",
    };
    const override = {
      ...asks("^1.0.0"),
      "pnpm-workspace.yaml": `${WORKSPACE}overrides:\n  renderer: link:packages/render\n`,
    };
    const cases: [string, Files, Files, string][] = [
      ["both", asks("^1.0.0"), asks("^1.0.0"), "known"],
      // A pull request cannot give the mark, or a range, on its own.
      ["new mark", asks("^1.0.0", false), asks("^1.0.0"), "unknown"],
      ["new package", {}, asks("^1.0.0"), "unknown"],
      ["new range", asks("^1.0.0"), asks("^2.0.0"), "unknown"],
      ["no mark", asks("^1.0.0", false), asks("^1.0.0", false), "unknown"],
      // The package manager links a package of the repository.
      ["own", asks("^1.0.0"), { ...asks("^1.0.0"), ...own }, "unknown"],
      ["override", override, override, "unknown"],
      [
        "at the root too",
        asks("^1.0.0"),
        {
          ...asks("^1.0.0"),
          "package.json": json({
            ...{ name: "acme", private: true },
            dependencies: { renderer: "file:./packages/render" },
          }),
        },
        "unknown",
      ],
      [
        "in another package too",
        asks("^1.0.0"),
        {
          ...asks("^1.0.0"),
          "packages/shared/package.json": json({
            ...{ name: "@acme/shared", exports: "./src/index.ts" },
            dependencies: { renderer: "file:../render" },
          }),
        },
        "unknown",
      ],
      [
        "at the root with another range",
        asks("^1.0.0"),
        {
          ...asks("^1.0.0"),
          "package.json": json({
            ...{ name: "acme", private: true },
            optionalDependencies: { renderer: "^2.0.0" },
          }),
        },
        "unknown",
      ],
      [
        "in node_modules of the pull request",
        asks("^1.0.0"),
        {
          ...asks("^1.0.0"),
          "packages/sdk/node_modules/renderer/index.js": "export {};\n",
        },
        "unknown",
      ],
    ];
    for (const range of ["workspace:*", "file:../render", "../render", ".."])
      cases.push([range, asks(range), asks(range), "unknown"]);
    it.each(cases)("%s", async (_, there, now, kind) => {
      expect(await kindWith(there, now)).toBe(kind);
    });
  });

  it("notices when exports lead to another built file", async () => {
    const exports = { ...SDK.exports, ".": "./dist/other.js" };
    expect(
      await changesOf({
        "packages/sdk/package.json": json({ ...SDK, exports }),
      }),
    ).toEqual({ "ui/badge": "changed" });
  });

  it("holds for a style sheet of the theme", async () => {
    const theme = {
      "apps/web/src/theme.css": `@import "@acme/sdk/theme.css";\n${THEME}`,
    };
    const edit = (path: string, content: string) =>
      changesOf({ [`packages/sdk/${path}`]: content }, theme);
    const all = {
      ...{ "ui/badge": "changed", "ui/card": "changed" },
      "ui/plain": "changed",
    };
    expect(await edit("scripts/colors.ts", "export const red = 2;\n")).toEqual(
      all,
    );
    expect(await edit("src/unused.ts", "export const unused = 2;\n")).toEqual(
      {},
    );
  });

  it("holds for a file that a build of the app writes", async () => {
    const more = {
      "apps/web/src/ui/plain.tsx": `import "../made/routes";\n${PLAIN}`,
      "apps/web/src/pages/a.txt": "a\n",
    };
    const sources = { web: { "src/made/routes": "src/pages" } };
    const edit = (path: string) =>
      changesOf({ [path]: "new\n" }, more, sources as never);
    expect(await edit("apps/web/src/pages/a.txt")).toEqual({
      "ui/plain": "changed",
    });
    expect(await edit("apps/web/src/lib/new.ts")).toEqual({});
  });

  it("counts the whole package when a source is not there", async () => {
    const gone = { "@acme/sdk": { "dist/*.js": ["src/*", "gone"] } };
    const unused = {
      "packages/sdk/src/unused.ts": "export const unused = 2;\n",
    };
    expect(await changesOf(unused, {}, gone as never)).toEqual({
      "ui/badge": "changed",
    });
    // The whole package then has a script that imports a generated file.
    expect((await readWith({ files }, gone as never)).notes).toEqual([
      "review.packageSources names gone as the source of dist/index.js in @acme/sdk, and there is no such file. So every file of the package counts.",
      expect.stringContaining("and none for src/generated/icons.js"),
    ]);
  });

  it("says that a built file has no entry, and that no package has the name", async () => {
    const other = { "@acme/sdk": { "dist/theme.css": "scripts/theme.ts" } };
    expect((await readWith({ files }, other as never)).notes).toEqual([
      expect.stringContaining("@acme/sdk, and none for dist/index.js."),
    ]);
    const typo = { ...SOURCES, "@acme/sdks": { "dist/*.js": "src/*" } };
    expect((await readWith({ files }, typo as never)).notes).toEqual([
      "review.packageSources names the package @acme/sdks, and no package.json of the repository has that name. So these entries do nothing.",
    ]);
    expect((await readWith({ files })).notes).toEqual([]);
  });

  it("counts what is behind a link, and no link out of the repository", async () => {
    const readLink = async (target: string, more: Files = {}) => {
      const { items } = await readWith({
        files: { ...files, "shared/index.ts": "1;\n", ...more },
        links: { "packages/sdk/src/index.ts": target },
      });
      return items;
    };
    const inside = "../../../shared/index.ts";
    expect(
      listChanges(
        await readLink(inside),
        await readLink(inside, { "shared/index.ts": "2;\n" }),
      ),
    ).toEqual({ "ui/badge": "changed" });
    const outside = await readLink("../../../../index.ts");
    expect(reasonsOf(outside["apps/web/src/ui/badge.stories.tsx"]!)[0]).toBe(
      "packages/sdk/src/index.ts is a link that leads out of the repository",
    );
  });

  it("stays readable for a named file next to a link out of the repository", async () => {
    const kindWith = async (source: string) => {
      const { items } = await readWith(
        {
          files: {
            ...files,
            "packages/sdk/src/index.ts": "export const Logo = 1;\n",
          },
          links: { "packages/sdk/src/docs": "../../../../docs" },
        },
        { "@acme/sdk": { "dist/index.js": source } } as never,
      );
      return items["apps/web/src/ui/badge.stories.tsx"]?.kind;
    };
    expect(await kindWith("src/index.ts")).toBe("known");
    expect(await kindWith("src")).toBe("unknown");
  });

  it("never leads out of the package", async () => {
    const more = {
      "packages/sdk/package.json": json({
        ...SDK,
        exports: { ...SDK.exports, ".": "./dist/a..Z.js" },
      }),
      "packages/shared.ts": "export const shared = 1;\n",
    };
    for (const source of [
      "*/shared.ts",
      "node_modules/@acme/shared/src/index.ts",
    ]) {
      const sources = { "@acme/sdk": { "dist/a*Z.js": source } } as never;
      const { items, notes } = await readWith(
        { files: { ...files, ...more } },
        sources,
      );
      expect(notes[0]).toContain("and there is no such file");
      const item = items["apps/web/src/ui/badge.stories.tsx"]!;
      expect(Object.keys(item.files ?? {})).toContain(
        "packages/sdk/src/unused.ts",
      );
      expect(Object.keys(item.files ?? {})).not.toContain("packages/shared.ts");
    }
  });

  it("notices a switch between two built files of the same source", async () => {
    const both = {
      "dist/red.js": "src/index.ts",
      "dist/blue.js": "src/index.ts",
    };
    const badge = { "ui/badge": "changed" };
    const to = (color: string) => ({
      "packages/sdk/package.json": json({
        ...SDK,
        exports: { ...SDK.exports, ".": `./dist/${color}.js` },
      }),
    });
    const sources = { "@acme/sdk": both } as never;
    expect(await changesOf(to("blue"), to("red"), sources)).toEqual(badge);
    const alias = (color: string) => ({
      "apps/web/tsconfig.json": json({
        compilerOptions: {
          paths: {
            "~/*": ["./src/*"],
            "@acme/sdk": [`../../packages/sdk/dist/${color}.js`],
          },
        },
      }),
    });
    for (const source of ["src/index.ts", ["src/index.ts", "src/logo.ts"]])
      expect(
        await changesOf(alias("blue"), alias("red"), {
          "@acme/sdk": { "dist/red.js": source, "dist/blue.js": source },
        } as never),
      ).toEqual(badge);
  });

  it("counts a whole folder, also one with an index file", async () => {
    const more = {
      "packages/sdk/tokens/index.ts": "export {};\n",
      "packages/sdk/tokens/palettes/dark.json": "{}\n",
    };
    const edit = { "packages/sdk/tokens/palettes/dark.json": "[]\n" };
    for (const source of ["tokens", "tokens/"]) {
      const sources = { "@acme/sdk": { "dist/index.js": source } } as never;
      expect(await changesOf(edit, more, sources)).toEqual({
        "ui/badge": "changed",
      });
    }
  });

  describe("with an alias of the package", () => {
    const sources = {
      "@acme/sdk": { "dist/index.js": "src/index.ts", "dist/red.js": "gone" },
    } as never;
    const alias = (...targets: string[]): Files => ({
      // It imports nothing that is generated, or the whole package would count.
      "packages/sdk/src/index.ts": "export const Logo = 1;\n",
      "apps/web/tsconfig.json": json({
        compilerOptions: {
          paths: { "~/*": ["./src/*"], "@acme/sdk": targets },
        },
      }),
    });
    const badge = { "ui/badge": "changed" };
    const README = { "packages/sdk/README.md": "# New\n" };

    const PLACES = ["../../packages/sdk", "./node_modules/@acme/sdk"];

    it.each(["red.js", "red", "index.cjs", "index"])(
      "counts everything there for another built file: %s",
      async (name) => {
        for (const place of PLACES)
          expect([
            place,
            await changesOf(README, alias(`${place}/dist/${name}`), sources),
          ]).toEqual([place, badge]);
      },
    );

    it.each(["index.js", "index.d.ts", "red.d.ts"])(
      "counts nothing more for the same file or for types: %s",
      async (name) => {
        for (const place of PLACES)
          expect([
            place,
            await changesOf(README, alias(`${place}/dist/${name}`), sources),
          ]).toEqual([place, {}]);
      },
    );

    it("counts each place of an alias that a build can write", async () => {
      const sdk = "../../packages/sdk";
      const local = "./local/sdk.js";
      const cases: [string[], object][] = [
        [[local, `${sdk}/dist/red.js`], badge],
        [[local, `${sdk}/dist/index.js`], {}],
        // The build takes its own file, and the commit has only the second one.
        [[`${sdk}/dist/index.js`, `${sdk}/src/index.ts`], badge],
        [[`${sdk}/src/index.ts`, `${sdk}/dist/red.js`], {}],
      ];
      for (const [targets, expected] of cases)
        expect([
          targets,
          await changesOf(README, alias(...targets), sources),
        ]).toEqual([targets, expected]);
    });

    it("notices a switch between two built files in node_modules", async () => {
      const to = (name: string) =>
        alias(`./node_modules/@acme/sdk/dist/${name}.js`);
      expect(await changesOf(to("blue"), to("red"), sources)).toEqual(badge);
    });

    it("notices a switch between two generated files elsewhere", async () => {
      const to = (name: string) => alias(`./.storybook/generated/${name}.js`);
      expect(await changesOf(to("b"), to("a"), sources)).toEqual(badge);
    });

    it("stays readable when the alias leads to types behind a link", async () => {
      const { items } = await readWith(
        {
          files: { ...alias("./types/sdk"), "shared/types/sdk.d.ts": "" },
          links: { "apps/web/types": "../../shared/types" },
        },
        sources,
      );
      expect(items["apps/web/src/ui/badge.stories.tsx"]?.kind).toBe("known");
    });
  });

  it("keeps the sources of one folder with two names apart", async () => {
    const dependencies = {
      ...WEB.dependencies,
      "@acme/legacy": "workspace:@acme/sdk@*",
    };
    const more = {
      "packages/sdk/src/index.ts": "export const Logo = 1;\n",
      "apps/web/package.json": json({ ...WEB, dependencies }),
      "apps/web/src/ui/plain.tsx": `import "@acme/legacy";\n${PLAIN}`,
    };
    const root = checkout({
      ...{ ...INSTALL, files: more },
      realLinks: {
        ...INSTALL.realLinks,
        "apps/web/node_modules/@acme/legacy": "../../../../packages/sdk",
      },
    });
    const sources = {
      "@acme/sdk": { "dist/index.js": "src/index.ts" },
      "@acme/legacy": { "dist/index.js": "src/legacy.ts" },
    };
    const legacy = (text: string) =>
      readReviewHashes({
        root: checkout({
          files: { ...more, "packages/sdk/src/legacy.ts": text },
        }),
        ...{ app: "apps/web", installed: root, packageSources: sources },
      });
    const plain = "apps/web/src/ui/plain.stories.tsx";
    const [before, after] = [await legacy("1;\n"), await legacy("2;\n")];
    expect(reasonsOf(after[plain]!)).toEqual([]);
    expect(after[plain]).not.toEqual(before[plain]);
    const badge = "apps/web/src/ui/badge.stories.tsx";
    expect(after[badge]).toEqual(before[badge]);
  });

  it("counts a file behind a link to a folder", async () => {
    const readme = "shared/tokens/README.md";
    for (const source of ["tokens", "tokens/", "tokens/README.md"]) {
      const at = async (text: string) => {
        const { items, notes } = await readWith(
          {
            files: { ...files, [readme]: text, "shared/tokens/a.json": "1\n" },
            links: { "packages/sdk/tokens": "../../shared/tokens" },
          },
          { "@acme/sdk": { "dist/index.js": source } } as never,
        );
        expect(notes[0]).toContain(
          "and a link is on that path or in that folder. So",
        );
        return items;
      };
      expect(listChanges(await at("One\n"), await at("Two\n"))).toEqual({
        "ui/badge": "changed",
      });
    }
  });

  it("takes the whole package for a dot, and no file beside it", async () => {
    const { items } = await readWith(
      { files: { ...files, "packages/sdk.ts": "export {};\n" } },
      { "@acme/sdk": { "dist/index.js": "." } } as never,
    );
    const item = items["apps/web/src/ui/badge.stories.tsx"]!;
    const paths = Object.keys(item.files ?? {});
    expect(paths).toContain("packages/sdk/src/unused.ts");
    expect(paths).not.toContain("packages/sdk.ts");
  });

  it("names each source that is not there", async () => {
    const gone = { "@acme/sdk": { "dist/*.js": ["one", "src/*", "two"] } };
    const { notes } = await readWith({ files }, gone as never);
    expect(
      notes.filter((note) => note.includes("there is no such file")),
    ).toHaveLength(2);
  });

  it.each(["src/staged.ts", "src/staged.ts/"])(
    "takes no file with another extension for %s",
    async (source) => {
      const sources = { "@acme/sdk": { "dist/index.js": source } } as never;
      const more = {
        "packages/sdk/src/staged.tsx": "export {};\n",
        "packages/sdk/src/staged.ts.ts": "export {};\n",
        "packages/sdk/seeds.json": "{}\n",
      };
      const badge = { "ui/badge": "changed" };
      // The setting can name a README, so that counts too.
      for (const path of ["seeds.json", "README.md"]) {
        const edit = { [`packages/sdk/${path}`]: "[]\n" };
        expect(await changesOf(edit, more, sources)).toEqual(badge);
      }
      const { notes } = await readWith(
        { files: { ...files, ...more } },
        sources,
      );
      expect(notes[0]).toContain("names src/staged.ts as the source");
    },
  );

  it("counts everything for a built file without an entry", async () => {
    const sources = { "@acme/sdk": { "dist/theme.css": "scripts/theme.ts" } };
    const edit = { "packages/sdk/README.md": "# New\n" };
    expect(await changesOf(edit, {}, sources as never)).toEqual({
      "ui/badge": "changed",
    });
  });

  it("comes from the merge base, so a pull request hides no change", async () => {
    const config = (packageSources?: object) => ({
      "apps/web/design-kit.json": json({
        ...(JSON.parse(MAIN["apps/web/design-kit.json"]!) as object),
        ...(packageSources && { review: { packageSources } }),
      }),
    });
    const compare = async (before: Files, after: Files) => {
      const { items, notes } = await readDecideItems({
        base: checkout({ files: { ...files, ...before } }),
        head: checkout({ files: { ...files, ...before, ...after } }),
        ...{ app: "apps/web", installed: trusted },
      });
      const changed = items.filter(({ state }) => state !== "unchanged");
      return { stories: changed.map(({ story }) => story), notes };
    };
    const badge = "apps/web/src/ui/badge.stories.tsx";
    const logo = { "packages/sdk/src/logo.ts": "export const Logo = 2;\n" };
    const harmless = config({ "@acme/sdk": { "dist/*.js": "src/unused" } });
    const note = expect.stringContaining("changes review.packageSources");
    expect(
      await compare(config(SOURCES), { ...harmless, ...logo }),
    ).toMatchObject({ stories: [badge], notes: [note] });
    // A pull request that only adds the setting asks for no review.
    expect(await compare(config(), config(SOURCES))).toMatchObject({
      ...{ stories: [], notes: [note] },
    });
    expect(await compare(config(SOURCES), logo)).toMatchObject({
      ...{ stories: [badge], notes: [] },
    });
    // An empty map is no setting. So a README does not count, and no note comes.
    const empty = config({ "@acme/sdk": {} });
    const readme = { "packages/sdk/README.md": "# New\n" };
    for (const [before, after] of [
      [config(), empty],
      [empty, readme],
    ] as const)
      expect(await compare(before, after)).toMatchObject({
        ...{ stories: [], notes: [] },
      });
  });
});

describe("the files of .storybook", () => {
  const files = {
    "apps/web/.storybook/preview.ts":
      'import "../src/theme.css";\nimport { frame } from "../src/frame";\nexport default { decorators: [frame] };\n',
    "apps/web/.storybook/preview-head.html": "<style></style>\n",
    "apps/web/.storybook/logo.svg": "<svg />\n",
    "apps/web/.storybook/storybook.lock": "{}\n",
    "apps/web/src/frame.ts": "export const frame = 1;\n",
  };
  const changesOf = async (edit: Files) =>
    new Set(
      Object.values(
        compareItems(
          await read(checkout({ files })),
          await read(checkout({ files: { ...files, ...edit } })),
        ),
      ),
    );

  it("count for every item, with what they import", async () => {
    for (const path of Object.keys(files))
      expect([path, await changesOf({ [path]: "// New\n" })]).toEqual([
        path,
        new Set([path.endsWith(".lock") ? "unchanged" : "changed"]),
      ]);
  });

  it("make every item unknown when one is a link", async () => {
    const { items } = await review({
      links: { "apps/web/.storybook/preview.ts": "../src/frame.ts" },
    });
    for (const item of Object.values(items))
      expect(item).toEqual({
        kind: "unknown",
        reasons: ["apps/web/.storybook/preview.ts is a link"],
        files: null,
      });
  });
});

describe("the files of the commit", () => {
  it("count when .gitignore names them", async () => {
    const ignore = { ".gitignore": "dist\nnode_modules\nsize.ts\n*.tsx\n" };
    expect((await review({ files: ignore })).items).toEqual(base);
    const { changes } = await review({
      files: {
        ...ignore,
        "apps/web/src/lib/size.ts": "export const size = 2;\n",
      },
    });
    expect(changes).toEqual({ "ui/plain": "changed" });
  });

  it("are only those in the index of Git", async () => {
    const { item } = await review({
      files: { "apps/web/src/lib/size.ts": null },
      untracked: {
        "apps/web/src/lib/size.ts": MAIN["apps/web/src/lib/size.ts"]!,
      },
    });
    expect(standInsOf(item("plain"))).toContain("web");
  });

  it("make an item unknown when an import leads to a link", async () => {
    const size = "apps/web/src/lib/size.ts";
    const edits: [edit: Edit, reason: string][] = [
      [{ links: { [size]: "../../../../README.md" } }, `${size} is a link`],
      [{ realLinks: { [size]: "../theme.css" } }, `${size} is a link`],
      [
        { files: { [size]: null }, links: { "apps/web/src/lib": "ui" } },
        "apps/web/src/lib is a link",
      ],
      [
        { files: { [size]: null }, submodules: ["apps/web/src/lib"] },
        "apps/web/src/lib is a submodule",
      ],
    ];
    for (const [edit, reason] of edits) {
      const { item, changes } = await review(edit);
      expect(item("plain")).toEqual({
        kind: "unknown",
        reasons: [`${reason}, and apps/web/src/ui/plain.tsx imports it`],
        files: null,
      });
      expect(changes).toEqual({ "ui/plain": "unknown" });
    }
  });

  it("make an item unknown when its story becomes a link", async () => {
    const { item, changes } = await review({
      links: { "apps/web/src/ui/plain.stories.tsx": "card.stories.tsx" },
    });
    expect(item("plain")).toMatchObject({
      kind: "unknown",
      reasons: [
        expect.stringContaining(
          "apps/web/src/ui/plain.stories.tsx is a link to apps/web/src/ui/card.stories.tsx",
        ),
      ],
    });
    expect(changes).toEqual({ "ui/plain": "unknown" });
  });

  describe("a story that was a link before", () => {
    const LINK = "apps/web/src/ui/old.stories.tsx";
    const TAG = "apps/web/src/ui/tag.stories.marko";
    const files: Files = {
      "apps/web/.storybook/main.ts":
        'export default { stories: ["../src/**/*.stories.@(tsx|marko)"] };\n',
      // Nobody can read what a .marko file imports, so its package counts.
      "shared/package.json": json({ name: "tags" }),
      "shared/tag.marko": "<p>One</p>\n",
      "shared/link.marko": "<p>One</p>\n",
    };
    const links: Files = {
      [LINK]: "card.stories.tsx",
      [TAG]: "../../../../shared/link.marko",
      "shared/link.marko": "tag.marko",
    };
    const edit = async (edit: Edit) =>
      listChanges(
        await read(checkout({ files, links })),
        await read(
          checkout({
            files: { ...files, ...edit.files },
            links: { ...links, ...edit.links },
          }),
        ),
      );

    it("holds nothing back while nothing behind it changes", async () => {
      expect(await edit({ files: { "README.md": "New\n" } })).toEqual({});
    });

    it("stays when a rule changes that only another story names", async () => {
      const css = `${THEME}.badge { color: red; }\n`;
      const badge = 'export const Badge = () => "badge";\n';
      const more = {
        ...files,
        "apps/web/src/theme.css": css,
        "apps/web/src/ui/badge.tsx": badge,
      };
      const after = {
        "apps/web/src/theme.css": css.replace("color: red;", "color: blue;"),
      };
      expect(
        listChanges(
          await read(checkout({ files: more, links })),
          await read(checkout({ files: { ...more, ...after }, links })),
        ),
      ).toEqual({ "ui/badge": "changed" });
    });

    it("stays when the other story reaches the class through an index file", async () => {
      const css = `${THEME}.marker { color: red; }\n`;
      const more = {
        ...files,
        "apps/web/src/theme.css": css,
        // The story beside it owns the index file, so all of it counts there.
        "apps/web/src/ui/outer.ts":
          'export { one } from "../lib/one";\nexport { two } from "../lib/two";\n',
        "apps/web/src/ui/outer.stories.ts":
          'import { one } from "./outer";\nexport default { title: one };\n',
        "apps/web/src/lib/one.ts": 'export const one = "One";\n',
        "apps/web/src/lib/two.ts": 'export const two = "marker";\n',
      };
      const after = {
        "apps/web/src/theme.css": css.replace("color: red;", "color: blue;"),
      };
      expect(
        listChanges(
          await read(checkout({ files: more, links })),
          await read(checkout({ files: { ...more, ...after }, links })),
        ),
      ).toEqual({ "ui/outer.stories.ts": "changed" });
    });

    it("waits when a file behind it changes, and so does the other story", async () => {
      expect(
        await edit({
          files: { "apps/web/src/ui/card.tsx": `${CARD}// New\n` },
        }),
      ).toEqual({ "ui/card": "changed", "ui/old": "unknown" });
      expect(
        await edit({ files: { "shared/tag.marko": "<p>2</p>\n" } }),
      ).toEqual({ "ui/tag.stories.marko": "unknown" });
    });

    it("waits when a link leads to another file", async () => {
      expect(await edit({ links: { [LINK]: "plain.stories.tsx" } })).toEqual({
        "ui/old": "unknown",
      });
      expect(
        await edit({
          files: { "shared/same.marko": "<p>One</p>\n" },
          links: { "shared/link.marko": "same.marko" },
        }),
      ).toEqual({ "ui/tag.stories.marko": "unknown" });
    });

    it.each([
      ["nothing", "gone.stories.tsx"],
      ["a place outside", "../../../../../card.stories.tsx"],
      ["itself", "old.stories.tsx"],
    ])("waits each time when it leads to %s", async (_, target) => {
      expect(
        await edit({
          links: { [LINK]: target },
          files: { "README.md": "New\n" },
        }),
      ).toEqual({ "ui/old": "unknown" });
    });
  });

  it("make an item unknown when the package.json of a package is a link", async () => {
    const { item } = await review({
      links: { "packages/sdk/package.json": "../shared/package.json" },
    });
    expect(item("badge")).toEqual({
      kind: "unknown",
      reasons: [
        "packages/sdk/package.json is a link, and apps/web/src/ui/badge.tsx imports it",
      ],
      files: null,
    });
  });

  it("never take settings from a package.json that is a link", async () => {
    write(folder, "outside.json", json({ imports: { "#x": "./src/x.ts" } }));
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx":
          'import "../../../../packages/shared/src/index";\n',
        "packages/shared/src/index.ts": 'import "#x";\n',
        "packages/shared/src/x.ts": "",
      },
      realLinks: { "packages/shared/package.json": "../../../outside.json" },
    });
    expect(item("plain")).toMatchObject({ kind: "unknown", files: null });
    expect(reasonsOf(item("plain"))).toContain(
      "packages/shared/package.json is a link that leads out of the repository",
    );
  });

  it("make an item unknown when a built package has a link out of it", async () => {
    const { item } = await review({
      links: { "packages/sdk/src/secret.ts": "../../../../secret.ts" },
    });
    expect(item("badge")).toEqual({
      kind: "unknown",
      reasons: [
        "packages/sdk/src/secret.ts is a link that leads out of the repository",
      ],
      files: null,
    });
  });

  it("never include a file outside the repository", async () => {
    write(folder, "outside.ts", "export {};\n");
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx": 'import "../../../../../outside";\n',
        "packages/sdk/package.json": json({
          ...SDK,
          exports: { ".": "./../../../outside.ts" },
        }),
      },
    });
    for (const name of ["plain", "badge"]) {
      expect(item(name)).toMatchObject({ kind: "unknown", files: null });
      expect(reasonsOf(item(name))[0]).toMatch(/outside the repository/);
    }
  });

  onUnix("make an item unknown when a name has a line break", async () => {
    const path = "apps/web/src/ui/a\nb.stories.tsx";
    const { items } = await review({
      files: { [path]: "export default {};\n" },
    });
    expect(items[path]).toEqual({
      kind: "unknown",
      reasons: [`${JSON.stringify(path)} has a line break in its name`],
      files: null,
    });
  });
});

const PLAIN_STORY = "apps/web/src/ui/plain.stories.tsx";
const plainWith = (line: string) => ({
  "apps/web/src/ui/plain.tsx": `${line}\n${PLAIN}`,
});
const webWith = (more: object, dependencies: object = {}) => ({
  "apps/web/package.json": json({
    ...WEB,
    ...more,
    dependencies: { ...WEB.dependencies, ...dependencies },
  }),
});

describe("the entries of development and production", () => {
  it("both count for a package of the repository", async () => {
    const files = {
      "packages/shared/package.json": json({
        name: "@acme/shared",
        exports: {
          development: "./src/index.ts",
          default: "./src/production.ts",
        },
      }),
      "packages/shared/src/production.ts": 'export const mark = "m-3";\n',
      "packages/shared/src/other.ts": "",
    };
    for (const path of ["index.ts", "production.ts"]) {
      const edit = { [`packages/shared/src/${path}`]: "export const a = 1;\n" };
      expect((await between(files, edit)).changes).toEqual({
        "ui/badge": "changed",
      });
    }
    const other = { "packages/shared/src/other.ts": "export {};\n" };
    expect((await between(files, other)).changes).toEqual({});
  });

  it("both count for imports in package.json and for the theme", async () => {
    const target = (name: string) => ({
      development: `./src/look/dev.${name}`,
      default: `./src/look/live.${name}`,
    });
    const files = {
      ...webWith({
        imports: { "#look": target("ts"), "#look.css": target("css") },
      }),
      ...plainWith('import "#look";'),
      "apps/web/src/look/dev.ts": "",
      "apps/web/src/look/live.ts": "",
      "apps/web/src/look/dev.css": "",
      "apps/web/src/look/live.css": "",
      "apps/web/src/theme.css": `@import "#look.css";\n${THEME}`,
    };
    for (const name of ["dev", "live"]) {
      const script = { [`apps/web/src/look/${name}.ts`]: "export {};\n" };
      expect((await between(files, script)).changes).toEqual({
        "ui/plain": "changed",
      });
      const style = { [`apps/web/src/look/${name}.css`]: "* { top: 0 }\n" };
      expect(Object.keys((await between(files, style)).changes)).toEqual([
        "ui/badge",
        "ui/card",
        "ui/plain",
      ]);
    }
  });

  it("count as another file when they change places", async () => {
    const entries = (development: string, live: string) => ({
      "packages/shared/package.json": json({
        name: "@acme/shared",
        exports: { development, default: live },
      }),
    });
    const [one, two] = ["./src/index.ts", "./src/production.ts"] as const;
    const files = {
      ...entries(one, two),
      "packages/shared/src/production.ts": 'export const mark = "m-3";\n',
    };
    expect((await between(files, entries(two, one))).changes).toEqual({
      "ui/badge": "changed",
    });
  });

  it("both count for the tokens that a package reads", async () => {
    const installed = checkout({
      ...INSTALL,
      untracked: {
        ...INSTALL.untracked,
        "apps/web/node_modules/tones/package.json": json({
          name: "tones",
          exports: { development: "./index.js", default: "./live.js" },
        }),
        "apps/web/node_modules/tones/live.js":
          'export const tone = "var(--color-edge)";\n',
      },
    });
    const edit = { "apps/web/src/theme.css": THEME.replace("blue", "navy") };
    const { changes } = await between({}, edit, installed);
    expect(changes).toMatchObject({ "ui/card": "changed" });
  });

  it("both count for the private imports of a package", async () => {
    const token = (name: string) =>
      `export const tone = "var(--color-${name})";\n`;
    const installed = checkout({
      ...INSTALL,
      untracked: {
        ...INSTALL.untracked,
        "apps/web/node_modules/tones/package.json": json({
          name: "tones",
          imports: {
            "#tone": { development: "./dev.js", default: "fades" },
          },
        }),
        "apps/web/node_modules/tones/index.js":
          'export { tone } from "#tone";\n',
        "apps/web/node_modules/tones/dev.js": token("brand"),
        "apps/web/node_modules/fades/package.json": json({ name: "fades" }),
        "apps/web/node_modules/fades/index.js": token("edge"),
      },
    });
    for (const [from, to] of [
      ["red", "pink"],
      ["blue", "navy"],
    ] as const) {
      const edit = { "apps/web/src/theme.css": THEME.replace(from, to) };
      const { changes } = await between({}, edit, installed);
      expect(changes).toMatchObject({ "ui/card": "changed" });
    }
  });
});

describe("an alias of a package", () => {
  const withFades = () =>
    checkout({
      ...INSTALL,
      untracked: {
        ...INSTALL.untracked,
        "apps/web/node_modules/fades/package.json": json({ name: "fades" }),
        "apps/web/node_modules/fades/index.js": "export const fade = 1;\n",
      },
    });

  it("counts with the package that package.json chose", async () => {
    const files = plainWith('import "#renderer";');
    const chosen = (name: string) =>
      webWith({ imports: { "#renderer": name } });
    const installed = withFades();
    for (const [from, to] of [
      ["tones", "fades"],
      ["react", "react-dom"],
    ] as const)
      expect(
        (await between({ ...files, ...chosen(from) }, chosen(to), installed))
          .changes,
      ).toEqual({ "ui/plain": "changed" });
  });

  it("counts through an index file", async () => {
    const files = {
      ...plainWith('import { tone } from "~/tones";'),
      "apps/web/src/tones.ts": 'export { tone } from "#renderer";\n',
      ...webWith({ imports: { "#renderer": "tones" } }),
    };
    const edit = webWith({ imports: { "#renderer": "fades" } });
    expect((await between(files, edit, withFades())).changes).toEqual({
      "ui/plain": "changed",
    });
  });

  it("counts with the package that tsconfig.json chose", async () => {
    const chosen = (name: string) => ({
      "apps/web/tsconfig.json": json({
        compilerOptions: {
          paths: {
            "~/*": ["./src/*"],
            renderer: [`./node_modules/${name}/index.js`],
          },
        },
      }),
    });
    const files = { ...plainWith('import "renderer";'), ...chosen("tones") };
    expect(
      (await between(files, chosen("fades"), withFades())).changes,
    ).toEqual({ "ui/plain": "changed" });
  });

  it("counts for every item when the theme loads it", async () => {
    const chosen = (name: string) =>
      webWith({ imports: { "#look.css": name } });
    const files = {
      ...chosen("tones/look.css"),
      "apps/web/src/theme.css": `@import "#look.css";\n${THEME}`,
    };
    const edit = chosen("fades/look.css");
    expect(
      Object.keys((await between(files, edit, withFades())).changes),
    ).toEqual(["ui/badge", "ui/card", "ui/plain"]);
  });

  it("can have another version behind a path into node_modules", async () => {
    const files = plainWith('import "../../node_modules/tones/index.js";');
    const edit = webWith({}, { tones: "^2.0.0" });
    const { before, after } = await between(files, edit);
    expect(before[PLAIN_STORY]?.kind).toBe("known");
    expect(reasonsOf(after[PLAIN_STORY]!)).toEqual([
      "The pull request asks for tones ^2.0.0, and the default branch asks for tones catalog:",
    ]);
  });

  it("gives the tokens of that package to the theme", async () => {
    const files = {
      ...plainWith('import "#renderer";'),
      ...webWith({ imports: { "#renderer": "tones" } }),
    };
    const edit = { "apps/web/src/theme.css": THEME.replace("red", "pink") };
    expect((await between(files, edit)).changes).toEqual({
      "ui/card": "changed",
      "ui/plain": "changed",
    });
  });
});

describe("an index file", () => {
  it("counts with the style sheets of its unused exports", async () => {
    const files = {
      ...plainWith('import { a } from "~/parts";'),
      "apps/web/src/parts/index.ts":
        'export { a } from "./a";\nexport { b } from "./b";\nexport * from "./c";\n',
      "apps/web/src/parts/a.ts": "export const a = 1;\n",
      "apps/web/src/parts/b.ts":
        'import { deep } from "./deep";\nexport const b = deep;\n',
      "apps/web/src/parts/deep.ts":
        'import "./deep.css";\nexport const deep = 1;\n',
      "apps/web/src/parts/deep.css": '@import "./deeper.css";\n',
      "apps/web/src/parts/deeper.css": "",
      "apps/web/src/parts/c.ts": 'import "./c.css";\nexport const c = 1;\n',
      "apps/web/src/parts/c.css": "",
    };
    for (const name of ["deep.css", "deeper.css", "c.css", "a.ts"]) {
      const edit = { [`apps/web/src/parts/${name}`]: "/* New */\n" };
      expect([name, (await between(files, edit)).changes]).toEqual([
        name,
        { "ui/plain": "changed" },
      ]);
    }
    for (const name of ["b.ts", "deep.ts", "c.ts"]) {
      const path = `apps/web/src/parts/${name}` as keyof typeof files;
      const edit = { [path]: `${files[path]}// New\n` };
      expect([name, (await between(files, edit)).changes]).toEqual([name, {}]);
    }
  });

  it("does not count with the style sheets behind a type", async () => {
    const files = {
      ...plainWith('import { a } from "~/parts";'),
      "apps/web/src/parts/index.ts":
        'export { a } from "./a";\nexport type { B } from "./b";\nexport { c } from "./c";\n',
      "apps/web/src/parts/a.ts": "export const a = 1;\n",
      "apps/web/src/parts/b.ts": 'import "./b.css";\nexport type B = 1;\n',
      "apps/web/src/parts/b.css": "",
      "apps/web/src/parts/c.ts":
        'import type { D } from "./d";\nexport const c: D = 1;\n',
      "apps/web/src/parts/d.ts": 'import "./d.css";\nexport type D = 1;\n',
      "apps/web/src/parts/d.css": "",
    };
    for (const name of ["b.css", "d.css"]) {
      const edit = { [`apps/web/src/parts/${name}`]: "/* New */\n" };
      expect([name, (await between(files, edit)).changes]).toEqual([name, {}]);
    }
  });
});

describe("an import in Sass or Less", () => {
  const UI = "apps/web/src/ui";
  /** The component imports `entry`. The other files are beside it. */
  const withSheet = (entry: string, text: string, files: Files = {}) => ({
    [`${UI}/plain.tsx`]: `import "./${entry}";\n${PLAIN}`,
    [`${UI}/${entry}`]: text,
    [`${UI}/_unused.scss`]: ".unused { color: red }\n",
    ...Object.fromEntries(
      Object.entries(files).map(([path, content]) => [
        join(UI, path).replaceAll("\\", "/"),
        content,
      ]),
    ),
  });
  const plainOf = (items: ReviewHashes): ReviewHash =>
    items[`${UI}/plain.stories.tsx`]!;

  /** Each form imports the last file. */
  it.each<[entry: string, text: string, file: string]>([
    ["a.scss", '@use "./dep.scss";', "dep.scss"],
    ["a.scss", '@use "dep";', "dep.scss"],
    ["a.scss", '@use "./dep";', "_dep.scss"],
    ["a.scss", '@use "./dep.scss";', "_dep.scss"],
    ["a.scss", '@use "./dep";', "dep/_index.scss"],
    ["a.scss", '@use "dep";', "dep/index.sass"],
    ["a.scss", '@use "./dep";', "dep.css"],
    ["a.scss", '@use "dep" with ($a: 1);', "_dep.sass"],
    ["a.scss", '@forward "dep" show b;', "_dep.scss"],
    ["a.scss", '@import "gone.css?x", "dep";', "_dep.scss"],
    ["a.scss", '@import url("./dep.css");', "dep.css"],
    ["a.scss", '@use "sass:meta"; @include meta.load-css("dep");', "_dep.scss"],
    ["a.scss", '@use "~/ui/dep";', "_dep.scss"],
    ["a.scss", '@use "/src/ui/dep";', "_dep.scss"],
    ["a.module.scss", '@use "../lib/dep";', "../lib/_dep.scss"],
    ["a.sass", '@use "dep"\n', "_dep.scss"],
    ["a.sass", "@import other, dep\n", "_dep.sass"],
    ["a.less", '@import "dep";', "dep.less"],
    ["a.less", '@import (reference) "./dep.less";', "dep.less"],
    ["a.less", '@import (inline) url("dep.css");', "dep.css"],
    ["a.module.less", '@import "~/ui/dep";', "dep.less"],
    ["a.css", '@import "./dep.scss";', "dep.scss"],
    ["a.scss", ".a { background: url(./dep.svg#b) }", "dep.svg"],
    ["a.scss", '.a { background: url("dep.svg") }', "dep.svg"],
    ["a.sass", ".a\n  src: url(~/lib/dep.woff2)\n", "../lib/dep.woff2"],
    ["a.less", ".a { background: url('../lib/dep.svg') }", "../lib/dep.svg"],
    ["a.scss", '@import "dep";', "_dep.import.scss"],
    ["a.scss", '@import "dep";', "dep/_index.import.scss"],
    ["a.scss", '@use "./my%20dep" as d;', "_my dep.scss"],
    ["a.scss", '@use "lib"; @include lib.load-css("dep");', "_dep.scss"],
    ["a.scss", '.a { background: url("./my dep (1).svg") }', "my dep (1).svg"],
    ["a.scss", ".a { background: url(my\\ dep.svg) }", "my dep.svg"],
    ["a.sass", ".a\n  background: url(my%20dep.svg)\n", "my dep.svg"],
    ["a.scss", '.a { background: image-set("my dep.svg" 1x) }', "my dep.svg"],
    ["a.less", '.a { background: data-uri("my dep.svg") }', "my dep.svg"],
  ])("counts in %s with %s for %s", async (entry, text, file) => {
    const files = withSheet(entry, text, {
      ...{ "gone.css": "", "other.sass": "", "_lib.scss": "" },
      [file]: ".a { color: red }\n",
    });
    const path = join(UI, file).replaceAll("\\", "/");
    const { before, changes } = await between(files, {
      [path]: ".a { color: blue }\n",
    });
    expect(plainOf(before)).toMatchObject({
      kind: "known",
      standIns: [],
      files: { [path]: expect.any(String) },
    });
    expect(changes).toEqual({ "ui/plain": "changed" });
    const other = { [`${UI}/_unused.scss`]: ".unused { color: blue }\n" };
    expect((await between(files, other)).changes).toEqual({});
  });

  it("counts at any depth, and through every kind of sheet", async () => {
    const files = withSheet("a.scss", '@use "b";', {
      "_b.scss": '@import "./c.css";',
      "c.css": '@import "./d.less";',
      "d.less": '@import "e";',
      "e.less": ".e { color: red }",
    });
    expect(
      (await between(files, { [`${UI}/e.less`]: ".e { color: blue }" }))
        .changes,
    ).toEqual({ "ui/plain": "changed" });
  });

  it("counts for both files that a version of Vite can load", async () => {
    const files = withSheet("a.scss", '@use "dep";', {
      ...{ "_dep.scss": ".a { b: 1 }", "dep/_index.scss": ".a { b: 1 }" },
    });
    for (const name of ["_dep.scss", "dep/_index.scss"])
      expect(
        (await between(files, { [`${UI}/${name}`]: ".a { b: 2 }" })).changes,
      ).toEqual({ "ui/plain": "changed" });
  });

  it.each<[text: string, files: Files, link: string]>([
    ['@import "dep";', { "_dep.scss": ".a { b: 1 }" }, "_dep.import.scss"],
    [
      '@use "lib"; @include lib.load-css("dep");',
      { "_lib.scss": '@forward "sass:meta";' },
      "_dep.scss",
    ],
  ])("is unknown when %s with %o leads to a link", async (text, more, link) => {
    const { item } = await review({
      files: withSheet("a.scss", text, more),
      links: { [`${UI}/${link}`]: "_unused.scss" },
    });
    expect(item("plain")).toMatchObject({
      kind: "unknown",
      reasons: [`${UI}/${link} is a link, and ${UI}/a.scss imports it`],
    });
  });

  it("counts behind an unused export of an index file", async () => {
    const files = {
      ...withSheet("a.scss", '@use "dep";', { "_dep.scss": ".a { b: 1 }" }),
      ...plainWith('import { a } from "~/parts";'),
      "apps/web/src/parts/index.ts":
        'export { a } from "./a";\nexport { b } from "./b";\n',
      "apps/web/src/parts/a.ts": "export const a = 1;\n",
      "apps/web/src/parts/b.ts":
        'import "../ui/a.scss";\nexport const b = 1;\n',
    };
    for (const name of ["a.scss", "_dep.scss"])
      expect(
        (await between(files, { [`${UI}/${name}`]: ".a { b: 2 }" })).changes,
      ).toEqual({ "ui/plain": "changed" });
  });

  it.each([
    ["a.scss", '// @use "gone";\n/* @import "gone"; */ @use "sass:math";'],
    ["a.scss", ".a { content: \"@import 'gone';\" }"],
    ["a.scss", '@import "https://a.b/c.css", url(//a.b/c.css);'],
    ["a.scss", '.a { background: url("#{$base}/gone.png"), url(gone.png) }'],
    ["a.scss", "@mixin load-css($a) { b: $a } .a { @include load-css($c) }"],
    ["a.scss", '.a { @include b.load-css("gone"); @include b.load-css($c) }'],
    ["a.sass", "// a\n  @import gone\n.a\n  color: red\n"],
    ["a.less", '@import (optional) "gone"; // @import "gone";'],
  ])("makes no item unknown in %s with %j", async (entry, text) => {
    const { item } = await review({ files: withSheet(entry, text) });
    expect(item("plain")).toMatchObject({ kind: "known", standIns: [] });
  });

  it.each([
    ["a.scss", '@use "abstracts/colors";', '"abstracts/colors"'],
    ["a.scss", '@use "./gone";', '"./gone"'],
    // Node has a module with this name, and the app has a script with it.
    ["a.scss", '@use "constants";', '"constants"'],
    ["a.scss", '@use "tones";', '"tones"'],
    ["a.sass", "@import gone\n", '"gone"'],
    ["a.less", '@import (reference) "gone";', '"gone"'],
  ])(
    "makes the item unknown when nothing shows where it leads: %s with %s",
    async (entry, text, path) => {
      const files = withSheet(entry, text);
      const { after, changes } = await between(files, {
        "README.md": "# New\n",
      });
      expect(plainOf(after)).toEqual({
        kind: "unknown",
        reasons: [
          `${UI}/${entry} imports ${path}, and Design-Kit finds no file for it. Write the path from ${UI}/${entry}, such as "../styles/colors", or use an alias from tsconfig.json. Design-Kit does not read loadPaths, includePaths, paths or aliases in the Vite config`,
        ],
        files: null,
      });
      expect(changes).toEqual({ "ui/plain": "unknown" });
    },
  );

  it.each([
    ["a.scss", '@import "themes/#{$name}";', '"themes/#{$name}"'],
    [
      "a.scss",
      '@use "sass:meta"; @include meta.load-css("themes/" + $name);',
      '"themes/" + $name',
    ],
    ["a.less", '@import "themes/@{name}";', '"themes/@{name}"'],
  ])(
    "makes the item unknown when the path has a variable: %s with %s",
    async (entry, text, path) => {
      const { item } = await review({
        // The part before the variable is a folder with an index file.
        files: withSheet(entry, text, { "themes/_index.scss": "" }),
      });
      expect(item("plain")).toEqual({
        kind: "unknown",
        reasons: [
          `${UI}/${entry} imports ${path}, and Design-Kit cannot tell which file that is. Write the whole path as one text, without a variable`,
        ],
        files: null,
      });
    },
  );

  describe("of a package", () => {
    const manifest = json({
      ...WEB,
      dependencies: { ...WEB.dependencies, grid: "^1.0.0" },
    });
    let installed: string;
    beforeAll(() => {
      const folder = "apps/web/node_modules/grid";
      installed = checkout({
        ...INSTALL,
        files: { "apps/web/package.json": manifest },
        untracked: {
          ...INSTALL.untracked,
          [`${folder}/package.json`]: json({
            ...{ name: "grid", main: "index.js", sass: "scss/grid.scss" },
          }),
          [`${folder}/index.js`]: "",
          [`${folder}/scss/grid.scss`]: '@import "tokens";\n',
          [`${folder}/scss/_tokens.scss`]:
            ".grid { color: var(--color-brand) }\n",
        },
      });
    });
    const withGrid = (path: string) => ({
      "apps/web/package.json": manifest,
      ...withSheet("a.scss", `@use "${path}";`),
    });

    it.each(["grid", "grid/scss/grid", "~grid/scss/grid", "pkg:grid"])(
      "counts by its version, as in CSS: %s",
      async (path) => {
        const newer = json({
          ...WEB,
          dependencies: { ...WEB.dependencies, grid: "^2.0.0" },
        });
        const { before, after } = await between(
          withGrid(path),
          { "apps/web/package.json": newer },
          installed,
        );
        expect(plainOf(before).kind).toBe("known");
        expect(reasonsOf(plainOf(after))).toEqual([
          expect.stringContaining("grid"),
        ]);
      },
    );

    it("brings the tokens of the theme that its Sass names", async () => {
      for (const [from, expected] of [
        ["red", ["ui/card", "ui/plain"]],
        // Only the badge names this one.
        ["blue", ["ui/badge"]],
      ] as const) {
        const { changes } = await between(
          withGrid("grid"),
          { "apps/web/src/theme.css": THEME.replace(from, "pink") },
          installed,
        );
        expect(Object.keys(changes)).toEqual(expected);
      }
    });

    it("counts with its files when the repository has it", async () => {
      const files = {
        ...withSheet("a.scss", '@use "@acme/shared/theme";'),
        "apps/web/package.json": json({
          ...WEB,
          dependencies: { ...WEB.dependencies, "@acme/shared": "workspace:*" },
        }),
        "packages/shared/package.json": json({
          name: "@acme/shared",
          exports: {
            ".": "./src/index.ts",
            "./theme": { sass: "./src/_theme.scss", default: "./src/index.ts" },
          },
        }),
        "packages/shared/src/_theme.scss": '@use "deep";\n',
        "packages/shared/src/_deep.scss": ".a { b: 1 }\n",
      };
      const local = checkout({
        files,
        untracked: INSTALL.untracked!,
        realLinks: {
          ...INSTALL.realLinks,
          "apps/web/node_modules/@acme/shared": "../../../../packages/shared",
        },
      });
      const { before, changes } = await between(
        files,
        { "packages/shared/src/_deep.scss": ".a { b: 2 }\n" },
        local,
      );
      expect(plainOf(before)).toMatchObject({ kind: "known", standIns: [] });
      expect(changes).toEqual({ "ui/plain": "changed" });
    });
  });
});

describe("an unused export of an index file", () => {
  it("makes an item unknown when a link hides it", async () => {
    const { item } = await review({
      files: {
        ...plainWith('import { a } from "~/parts";'),
        "apps/web/src/parts/index.ts":
          'export { a } from "./a";\nexport { b } from "./b";\n',
        "apps/web/src/parts/a.ts": "export const a = 1;\n",
      },
      links: { "apps/web/src/parts/b.ts": "../../../../b.ts" },
    });
    expect(item("plain")).toMatchObject({ kind: "unknown", files: null });
  });
});

describe("a local package", () => {
  const LOCAL = {
    "packages/one/package.json": json({ name: "@acme/local" }),
    "packages/one/index.js": "export const one = 1;\n",
    "packages/two/package.json": json({ name: "@acme/local" }),
    "packages/two/index.js": "export const two = 2;\n",
    ...plainWith('import "@acme/local";'),
  };
  const asks = (range: string) => webWith({}, { "@acme/local": range });
  const linked = (files: Files) =>
    checkout({
      ...INSTALL,
      files,
      realLinks: {
        ...INSTALL.realLinks,
        "apps/web/node_modules/@acme/local": "../../../../packages/one",
      },
    });
  const copied = (files: Files) =>
    checkout({
      ...INSTALL,
      files,
      untracked: {
        ...INSTALL.untracked,
        "apps/web/node_modules/@acme/local/package.json": json({
          name: "@acme/local",
        }),
        "apps/web/node_modules/@acme/local/index.js": "",
      },
    });

  it("makes an item unknown when package.json names another folder", async () => {
    const files = { ...LOCAL, ...asks("link:../../packages/one") };
    const { before, after, changes } = await between(
      files,
      asks("link:../../packages/two"),
      linked(files),
    );
    expect(before[PLAIN_STORY]?.kind).toBe("known");
    expect(changes).toEqual({ "ui/plain": "unknown" });
    expect(after[PLAIN_STORY]).toEqual({
      kind: "unknown",
      reasons: [
        "The pull request asks for @acme/local link:../../packages/two, and the default branch asks for @acme/local link:../../packages/one, and apps/web/src/ui/plain.tsx imports it",
      ],
      files: null,
    });
  });

  it("makes an item unknown when an override names another folder", async () => {
    const files = { ...LOCAL, ...asks("link:../../packages/one") };
    const override = {
      "package.json": json({
        name: "acme",
        pnpm: { overrides: { "@acme/local": "link:packages/two" } },
      }),
    };
    const { after } = await between(files, override, linked(files));
    expect(after[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
  });

  it("stays known when shared settings change for other packages", async () => {
    for (const section of ["overrides", "catalogs"]) {
      const edit = {
        "pnpm-workspace.yaml": `${WORKSPACE}${section}:\n  other: ^2.0.0\n`,
      };
      const { item } = await review({ files: edit });
      expect(item("badge").kind).toBe("known");
    }
    const files = { ...LOCAL, ...asks("link:../../packages/one") };
    const { after } = await between(
      files,
      {
        "pnpm-workspace.yaml": `${WORKSPACE}overrides: { "@acme/local": "link:packages/two" }\n`,
      },
      linked(files),
    );
    expect(after[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
  });

  it("makes an item unknown when two folders have its name", async () => {
    const files = { ...LOCAL, ...asks("file:../../packages/one") };
    const { before } = await between(files, {}, copied(files));
    expect(before[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });

    const { "packages/two/package.json": _, ...single } = files;
    const edit = { "packages/one/index.js": "export const one = 2;\n" };
    for (const install of [copied, linked]) {
      const { changes, after } = await between(single, edit, install(single));
      expect(after[PLAIN_STORY]?.kind).toBe("known");
      expect(changes).toEqual({ "ui/plain": "changed" });
    }
  });

  it("makes an item unknown when a copy can come from two folders", async () => {
    const files = { ...LOCAL, ...asks("file:../../packages/one") };
    // Some package managers make a link for "file:", and others a copy.
    const { before } = await between(files, {}, linked(files));
    expect(before[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
    expect(reasonsOf(before[PLAIN_STORY]!).join()).toContain(
      "2 folders have a package with the name @acme/local",
    );
  });

  const INSIDE = "node_modules/@acme/local/index.js";

  it.each<[name: string, files: Files]>([
    [
      "an alias in tsconfig.json",
      {
        ...plainWith('import "local";'),
        "apps/web/tsconfig.json": json({
          compilerOptions: {
            paths: { "~/*": ["./src/*"], local: [`./${INSIDE}`] },
          },
        }),
      },
    ],
    ["a relative path", plainWith(`import "../../${INSIDE}";`)],
  ])("is the same behind %s into node_modules", async (_, user) => {
    const range = "link:../../packages/one";
    const files = { ...LOCAL, ...user, ...asks(range) };
    const installed = linked(files);
    const edit = { "packages/one/index.js": "export const one = 2;\n" };
    const { before, changes } = await between(files, edit, installed);
    expect([before[PLAIN_STORY]?.kind, changes]).toEqual([
      "known",
      { "ui/plain": "changed" },
    ]);
    const hidden: Edit[] = [
      { links: { "apps/web/node_modules/@acme/local": "../../two" } },
      { links: { "apps/web/node_modules/@acme": "../two" } },
      { links: { "apps/web/node_modules": "../two" } },
      { files: asks("link:../../packages/two") },
    ];
    for (const change of hidden) {
      const root = checkout({
        ...change,
        files: { ...files, ...change.files },
      });
      const items = await read(root, installed);
      expect([change, items[PLAIN_STORY]]).toMatchObject([
        change,
        { kind: "unknown", files: null },
      ]);
    }
  });

  it("counts on each step of a path through several packages", async () => {
    const files = plainWith(
      'import "../../node_modules/@acme/sdk/node_modules/@acme/shared/src/index.ts";',
    );
    const before = await read(checkout({ files }));
    expect(before[PLAIN_STORY]?.kind).toBe("known");
    const links = { "apps/web/node_modules/@acme/sdk": "../../two" };
    const after = await read(checkout({ files, links }));
    expect(after[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
  });

  it("is the same behind a path in the imports of package.json", async () => {
    const web = webWith(
      {
        imports: { "#local": "./node_modules/@acme/local/index.js" },
      },
      { "@acme/local": "link:../../packages/one" },
    );
    const files = { ...LOCAL, ...plainWith('import "#local";'), ...web };
    const installed = linked(files);
    const before = await read(checkout({ files }), installed);
    expect(before[PLAIN_STORY]?.kind).toBe("known");
    const links = { "apps/web/node_modules/@acme": "../two" };
    const after = await read(checkout({ files, links }), installed);
    expect(after[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
  });

  it("is a package like any other when it is an archive", async () => {
    const files = {
      ...plainWith('import "@acme/local";'),
      ...asks("file:../../vendor/local.tgz"),
    };
    const { before } = await between(files, {}, copied(files));
    expect(before[PLAIN_STORY]?.kind).toBe("known");
  });

  it("makes an item unknown when nobody can find its folder", async () => {
    const files = { ...LOCAL, ...asks("file:../../packages/one") };
    const { "packages/two/package.json": _, ...single } = files;
    const renamed = {
      ...single,
      "packages/one/package.json": json({ name: "@acme/renamed" }),
    };
    const { before } = await between(renamed, {}, copied(single));
    expect(before[PLAIN_STORY]).toMatchObject({ kind: "unknown", files: null });
    const missing = await between(single, {});
    expect(missing.before[PLAIN_STORY]).toMatchObject({
      kind: "unknown",
      files: null,
    });
  });
});

describe("an alias in another package", () => {
  const files = {
    "packages/shared/src/index.ts":
      'import { tint } from "palette";\nexport const mark = tint;\n',
    "packages/shared/src/palette.ts": "export const tint = 1;\n",
    "packages/shared/src/other.ts": "",
  };
  const palette = {
    "packages/shared/src/palette.ts": "export const tint = 2;\n",
  };
  const other = { "packages/shared/src/other.ts": "export {};\n" };

  it("leads to the file that its own tsconfig.json names", async () => {
    const withPaths = {
      ...files,
      "packages/shared/tsconfig.json": json({ extends: "./paths.json" }),
      "packages/shared/paths.json": json({
        compilerOptions: { paths: { palette: ["./src/palette.ts"] } },
      }),
    };
    expect((await between(withPaths, palette)).changes).toEqual({
      "ui/badge": "changed",
    });
    expect((await between(withPaths, other)).changes).toEqual({});
  });

  it("covers the whole package when it leads to nothing", async () => {
    const { before, changes } = await between(files, palette);
    expect(changes).toEqual({ "ui/badge": "changed" });
    expect(standInsOf(before["apps/web/src/ui/badge.stories.tsx"]!)).toEqual([
      "@acme/sdk",
      "@acme/shared",
    ]);
    expect((await between(files, other)).changes).toEqual({
      "ui/badge": "changed",
    });
  });
});

/** What `onNote` gets for a checkout with these files. */
async function notesOf(files: Record<string, string | null>) {
  const notes: string[] = [];
  const items = await readReviewHashes({
    root: checkout({ files }),
    app: "apps/web",
    installed: trusted,
    onNote: (note) => notes.push(note),
  });
  return { notes, paths: Object.keys(items) };
}

describe("the HTML of Storybook's preview", () => {
  const files = {
    "apps/web/.storybook/preview-head.html":
      '<link rel="stylesheet" href="/look/preview.css?v=1">\n<link href="https://example.com/a.css">\n<style>@import "./more.css";</style>\n',
    "apps/web/.storybook/preview-body.html": "<script src=setup.js></script>\n",
    "apps/web/public/look/preview.css": '@import "./deep.css";\n',
    "apps/web/public/look/deep.css": "",
    "apps/web/public/preview.css": "",
    "apps/web/static/more.css": "",
    "apps/web/static/setup.js": "",
  };

  it("makes the files that it names count for every item", async () => {
    for (const path of [
      "apps/web/public/look/preview.css",
      "apps/web/public/look/deep.css",
      "apps/web/static/more.css",
      "apps/web/static/setup.js",
    ])
      expect([
        path,
        Object.keys((await between(files, { [path]: "/* New */\n" })).changes),
      ]).toEqual([path, ["ui/badge", "ui/card", "ui/plain"]]);
    const other = { "apps/web/public/preview.css": "* { top: 0 }\n" };
    expect((await between(files, other)).changes).toEqual({});
    expect((await notesOf(files)).notes).toEqual([]);
  });

  it("makes every item unknown when it names a link", async () => {
    const { items } = await review({
      files: { ...files, "apps/web/static/setup.js": null },
      links: { "apps/web/static/setup.js": "../../../../setup.js" },
    });
    for (const item of Object.values(items))
      expect(item).toEqual({
        kind: "unknown",
        reasons: ["apps/web/static/setup.js is a link"],
        files: null,
      });
  });

  it("can spell a path with character references", async () => {
    const spelled = {
      ...files,
      "apps/web/.storybook/preview-head.html":
        '<link href="&sol;look/pre&#118;iew&#x2E;css?a=1&amp;b=2">\n',
    };
    const edit = { "apps/web/public/look/preview.css": "* { top: 0 }\n" };
    expect(Object.keys((await between(spelled, edit)).changes)).toEqual([
      "ui/badge",
      "ui/card",
      "ui/plain",
    ]);
    expect((await notesOf(spelled)).notes).toEqual([]);
  });

  it("gives a note for a path without a file", async () => {
    const gone = { ...files, "apps/web/static/setup.js": null };
    expect((await notesOf(gone)).notes).toEqual([
      "apps/web/.storybook/preview-body.html names setup.js, and no file of the app has that path. A change of it is not noticed.",
    ]);
  });
});

describe("a public file that a component names by its address", () => {
  const PEEK = "apps/web/public/a/peek.png";
  const naming = (code: string, path = PEEK) => ({
    "apps/web/src/ui/plain.tsx": `${PLAIN}export const more = <>${code}</>;\n`,
    [path]: "one",
  });
  const changesOf = async (
    files: Record<string, string>,
    path = PEEK,
    content: string | null = "two",
  ) => (await between(files, { [path]: content })).changes;
  const plain = { "ui/plain": "changed" };

  it.each([
    ['<img src="/a/peek.png" />'],
    ["<img src='/a/peek.png?v=2' />"],
    ['<img srcSet="/b.png 1x, /a/peek.png 2x" />'],
    ["<i style={{ background: `url(/a/peek.png)` }} />"],
    ['<img src={asset("a/peek.png")} />'],
    ["<img src={`${base}/a/peek.png`} />"],
    ['<img src="/base/a/peek.png" />'],
    ["<img src={`/a/${name}.png`} />"],
    ["<img src={`/a/pe${name}`} />"],
    ['<img src={"/a/" + name} />'],
    ["<img src={`${BASE}/peek.png`} />"],
    ["<img src={`${BASE}peek.png`} />"],
    ['<img src={BASE + "/peek.png"} />'],
    // The same text counts only in its second place.
    ['<img alt="/peek.png" src={BASE + "/peek.png"} />'],
    ['<img alt="/a/" src={"/a/" + name} />'],
  ])("opens the component for %s", async (code) => {
    expect(await changesOf(naming(code))).toEqual(plain);
    expect(await changesOf(naming(code), PEEK, null)).toEqual(plain);
  });

  it.each([
    // An import leads to another file.
    ['<img src={new URL("./a/peek.png", import.meta.url)} />'],
    ['<img src="/a/peek.png.webp" />'],
    ['<img src="/a/other-peek.png" />'],
    ["<img src={`/${name}.png`} />"],
    ["<img src={`/b/${name}.png`} />"],
    // Only code knows more than the end of the name.
    ["<img src={`${BASE}/${name}.png`} />"],
    ["<img src={`${BASE}/other-peek.png`} />"],
    ['<img src="/peek.png" />'],
  ])("opens nothing for %s", async (code) => {
    const beside = { "apps/web/src/ui/a/peek.png": "one" };
    expect(await changesOf({ ...naming(code), ...beside })).toEqual({});
  });

  it("takes the end of an address after code also in a deeper folder", async () => {
    const deep = "apps/web/public/brand/dark/a/one.svg";
    const code = "<img src={`${BASE}/a/${name}.svg`} />";
    expect(await changesOf(naming(code, deep), deep)).toEqual(plain);
  });

  it("takes names with spaces, and no word for a name without a dot", async () => {
    const spaced = "apps/web/public/my (new) logo.png";
    for (const name of ["my (new) logo.png", "my%20(new)%20logo.png"])
      expect(
        await changesOf(naming(`<img src="/${name}" />`, spaced), spaced),
      ).toEqual(plain);
    const bare = "apps/web/public/size";
    expect(await changesOf(naming("size", bare), bare)).toEqual({});
    expect(await changesOf(naming('<a href="/size" />', bare), bare)).toEqual(
      plain,
    );
  });

  it("follows a public file to the next one, and one in a story", async () => {
    const svg = "apps/web/public/a/frame.svg";
    const files = {
      ...naming('<img src="/a/frame.svg" />', svg),
      [svg]: '<svg><image href="/a/peek.png" /></svg>',
      [PEEK]: "one",
      "apps/web/src/ui/card.stories.tsx": `${story("Card", "card")}export const Peek = { args: { src: "/a/peek.png" } };\n`,
    };
    expect(await changesOf(files)).toEqual({
      "ui/card": "changed",
      "ui/plain": "changed",
    });
    expect(await changesOf(files, svg, "<svg />")).toEqual(plain);
  });

  it("knows the folders that the configs name", async () => {
    const image = '<img src="/peek.png" />';
    const inStatic = "apps/web/static/peek.png";
    const inAssets = "apps/web/assets/peek.png";
    expect(await changesOf(naming(image, inStatic), inStatic)).toEqual({});
    expect(
      await changesOf(
        {
          ...naming(image, inStatic),
          "apps/web/vite.config.ts":
            'export default { publicDir: "static" };\n',
        },
        inStatic,
      ),
    ).toEqual(plain);
    expect(
      await changesOf(
        {
          ...naming(image, inAssets),
          "apps/web/.storybook/main.ts":
            'export default { staticDirs: ["../public", { from: "../assets", to: "/" }] };\n',
        },
        inAssets,
      ),
    ).toEqual(plain);
  });

  it.each([
    [
      "/images/check.svg",
      '["../public", { from: "../assets", to: "/images" }]',
    ],
    ["/images/${name}.svg", '[{ from: "../assets", to: "images/" }]'],
    ["/check.svg", '[\n  // from [assets]\n  "../assets",\n]'],
    ["/check.svg", '[join(import.meta.dirname, "../assets")]'],
    ["/check.svg", "folders"],
    ["/check.svg", '[join(import.meta.dirname, "..", "assets")]'],
    ["/check.svg", '[fileURLToPath(new URL("../assets", import.meta.url))]'],
    ["/images/${name}.svg", '["../assets:/images"]'],
  ])("finds %s with staticDirs: %s", async (address, value) => {
    const path = "apps/web/assets/check.svg";
    const files = {
      ...naming(`<img src={\`${address}\`} />`, path),
      "apps/web/.storybook/main.ts": `const folders = ["../assets"];\nexport default { staticDirs: ${value} };\n`,
    };
    expect(await changesOf(files, path)).toEqual(plain);
  });

  it("opens nothing else when the config of Storybook names a folder", async () => {
    const files = {
      "apps/web/.storybook/main.ts":
        'export default { alias: { "~": fileURLToPath(new URL("../src", import.meta.url)) } };\n',
    };
    const edit = { "apps/web/src/lib/size.ts": "export const size = 2;\n" };
    expect((await between(files, edit)).changes).toEqual(plain);
  });

  it.each<[string, string, string]>([
    [
      "an addon",
      'export default { addons: [fileURLToPath(new URL("../mark", import.meta.url))] };\n',
      "preset.js",
    ],
    [
      "an import",
      'import mark from "../mark";\nexport default { viteFinal: mark };\n',
      "index.cjs",
    ],
  ])("opens each component when the folder is %s", async (_, config, name) => {
    const file = `apps/web/mark/${name}`;
    const files = { "apps/web/.storybook/main.ts": config, [file]: "a();\n" };
    const { changes, after } = await between(files, { [file]: "b();\n" });
    expect(Object.keys(changes)).toEqual(
      Object.keys(after).map((id) =>
        id.replace(/^.*\/src\/|\.stories.*$/g, ""),
      ),
    );
  });

  it("takes an address from the folder of a page", async () => {
    for (const code of [
      '<img src="./a/peek.png" />',
      '<img src="../a/peek.png" />',
      "<img src={`../a/${name}.png`} />",
    ]) {
      // The source has a folder with the same name.
      const files = { ...naming(code), "apps/web/src/a/more.ts": "" };
      expect(await changesOf(files), code).toEqual(plain);
    }
  });

  it.each(["peek.png", "./peek.png", "../a/peek.png", "my (new).png"])(
    "takes %s from the folder of a public file",
    async (address) => {
      const path = `apps/web/public/a/${address.replace(/^.*\//, "")}`;
      const svg = "apps/web/public/a/frame.svg";
      const files = {
        ...naming('<img src="/a/frame.svg" />', path),
        [svg]: `<svg><image href="${address}" /></svg>`,
      };
      expect(await changesOf(files, path)).toEqual(plain);
    },
  );

  it.each<[string, Files]>([
    ["the public folder", { "apps/web/public": "../../brand" }],
    ["a folder in it", { "apps/web/public/a": "../../../brand/a" }],
    [
      "a folder behind another link",
      { "apps/web/public/a": "../shared/a", "apps/web/shared": "../../brand" },
    ],
    [
      "a loop, which has no end",
      {
        "apps/web/public/a": "../../../brand/a",
        "brand/a/again": "../../brand",
      },
    ],
  ])("follows a link to a folder: %s", async (_, links) => {
    const readWith = (content: string) =>
      checkout({
        files: {
          ...naming('<img src="/a/peek.png" />', "brand/a/peek.png"),
          "brand/a/peek.png": content,
        },
        links,
      });
    const [one, two] = [readWith("one"), readWith("two")];
    expect(listChanges(await read(one), await read(two))).toEqual(plain);
  });

  it("stops when links to folders have too many paths", async () => {
    const links: Files = { "apps/web/public/all": "../../../l0" };
    const files: Files = { "l12/peek.png": "one" };
    for (let at = 0; at < 12; at += 1) {
      files[`l${at}/one.txt`] = "one";
      links[`l${at}/a`] = `../l${at + 1}`;
      links[`l${at}/b`] = `../l${at + 1}`;
    }
    await expect(read(checkout({ files, links }))).rejects.toThrow(
      "more than 1000 links",
    );
  });

  it("counts a link and the file behind it", async () => {
    const files = {
      "apps/web/src/ui/plain.tsx": naming('<img src="/a/peek.png" />')[
        "apps/web/src/ui/plain.tsx"
      ]!,
      "brand/one.png": "one",
      "brand/two.png": "one",
    };
    const readWith = async (target: string, more: Files = {}) =>
      read(
        checkout({
          files: { ...files, ...more },
          links: { [PEEK]: `../../../../brand/${target}` },
        }),
      );
    const before = await readWith("one.png");
    expect(before["apps/web/src/ui/plain.stories.tsx"]?.kind).toBe("known");
    const edit = { "brand/one.png": "new" };
    expect(listChanges(before, await readWith("one.png", edit))).toEqual(plain);
    expect(listChanges(before, await readWith("two.png"))).toEqual(plain);
  });

  it("reads a long text without an address in a short time", async () => {
    const long = `export const picture = "data:image/png;base64,${"a/b+".repeat(500_000)}";\n`;
    const files = { ...naming(""), "apps/web/src/lib/size.ts": long };
    const start = performance.now();
    await read(checkout({ files }));
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("the stories in Storybook's config", () => {
  const files = {
    "apps/web/docs/start/Intro.mdx": "# Intro\n",
    "apps/web/guides/Guide.mdx": "# Guide\n",
    "apps/web/guides/deep/Deep.mdx": "# Deep\n",
    "apps/web/pages/Page.mdx": "# Page\n",
    "apps/web/pages/menu.story.tsx": "export default {};\n",
  };
  const main = (text: string) => ({
    ...files,
    "apps/web/.storybook/main.ts": text,
  });
  const today = Object.keys(MAIN).filter((path) => path.includes(".stories."));

  it("add documents outside the source of the app", async () => {
    const { notes, paths } = await notesOf(
      main(
        'export default { stories: ["../docs/**/*.mdx", `../pages/*.story.tsx`, { directory: "../guides", files: "*.mdx", titlePrefix: "Guides" }] } satisfies object;\n',
      ),
    );
    expect(paths.sort()).toEqual(
      [
        ...today,
        "apps/web/docs/start/Intro.mdx",
        "apps/web/guides/Guide.mdx",
        "apps/web/pages/menu.story.tsx",
      ].sort(),
    );
    expect(notes).toEqual([]);
  });

  it("can name only a folder", async () => {
    const { paths } = await notesOf(
      main(
        'export default createStorybookMain({ stories: ["../docs", { directory: "../guides" }] });\n',
      ),
    );
    expect(paths.filter((path) => path.endsWith(".mdx")).sort()).toEqual([
      "apps/web/docs/start/Intro.mdx",
      "apps/web/guides/Guide.mdx",
      "apps/web/guides/deep/Deep.mdx",
    ]);
  });

  it("keep the usual list and give a note when code decides", async () => {
    for (const value of [
      '["../docs/**/*.mdx", ...more]',
      "list()",
      '[{ directory: folder, files: "*.mdx" }]',
    ]) {
      const { notes, paths } = await notesOf(
        main(`export default { stories: ${value} };\n`),
      );
      expect(paths.sort()).toEqual([...today].sort());
      expect(notes).toEqual([
        "Nobody can read the stories in apps/web/.storybook/main.ts without running it, so a story or a document outside the usual folders may be missing here.",
      ]);
    }
    for (const text of [
      "export default config;\n",
      "export default { stories };\n",
      "export default createStorybookMain(options);\n",
      "export default createStorybookMain({ ...options });\n",
      "const config = createStorybookMain({});\nconfig.stories = list();\nexport default config;\n",
    ])
      expect((await notesOf(main(text))).notes).toHaveLength(1);
  });

  it("are the usual ones in the config of Design-Kit", async () => {
    const { notes, paths } = await notesOf(
      main(
        'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookMain({});\n',
      ),
    );
    expect(paths.sort()).toEqual([...today].sort());
    expect(notes).toEqual([]);
  });

  it.each([
    'createStorybookMain({ framework: "@storybook/vue3-vite" })',
    'createStorybookMain({ framework: { name: "@storybook/vue3-vite", options: {} } })',
  ])("are the usual ones for %s of /storybook/base", async (call) => {
    const { notes, paths } = await notesOf(
      main(
        `import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default ${call};\n`,
      ),
    );
    expect(paths.sort()).toEqual([...today].sort());
    expect(notes).toEqual([]);
  });

  it("can be in the options of /storybook/base", async () => {
    const { notes, paths } = await notesOf(
      main(
        'import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/vue3-vite", stories: ["../docs"] });\n',
      ),
    );
    expect(paths.filter((path) => path.endsWith(".mdx"))).toEqual([
      "apps/web/docs/start/Intro.mdx",
    ]);
    expect(notes).toEqual([]);
  });

  it("counts the package of a configured story whose type has no reader", async () => {
    const { items } = await review({
      files: {
        ...main(
          'export default { stories: ["../src/**/*.stories.@(ts|tsx|marko|json|storyshot)"] };\n',
        ),
        "apps/web/src/ui/tag.stories.marko": "<p>Tag</p>\n",
        "apps/web/src/ui/tag.stories.storyshot": "",
        "apps/web/src/ui/tag.stories.vue": "",
      },
    });
    expect(Object.keys(items).filter((path) => path.includes("/tag."))).toEqual(
      ["apps/web/src/ui/tag.stories.marko"],
    );
    expect(items["apps/web/src/ui/tag.stories.marko"]).toMatchObject({
      kind: "known",
      standIns: expect.arrayContaining(["web"]),
      files: {
        "apps/web/src/ui/tag.stories.marko": expect.any(String),
        "apps/web/src/lib/size.ts": expect.any(String),
      },
    });
  });

  it("count only from the list that the config ends with", async () => {
    const { notes, paths } = await notesOf(
      main(
        'const shared = { stories: ["../docs/**/*.mdx"] };\nexport default { ...shared, stories: ["../guides/*.mdx"] };\n',
      ),
    );
    expect(paths.filter((path) => path.endsWith(".mdx"))).toEqual([
      "apps/web/guides/Guide.mdx",
    ]);
    expect(notes).toEqual([]);
  });

  it("give a note when code can add to them", async () => {
    const { notes, paths } = await notesOf(
      main(
        'const config = { stories: ["../docs/**/*.mdx"] };\nconst copy = { ...config };\nchange(copy);\nexport default config;\n',
      ),
    );
    expect(paths).toContain("apps/web/docs/start/Intro.mdx");
    expect(notes).toEqual([
      expect.stringContaining(
        "Code in apps/web/.storybook/main.ts can change its list of stories",
      ),
    ]);
  });

  it("give a note when they lead out of the app", async () => {
    const { notes } = await notesOf(
      main(
        'export default { stories: ["../../../packages/sdk/**/*.stories.tsx"] };\n',
      ),
    );
    expect(notes).toEqual([
      "apps/web/.storybook/main.ts names stories outside the app, and they are not listed: ../../../packages/sdk/**/*.stories.tsx",
    ]);
  });
});

describe("a pull request that hides what it loads", () => {
  it("cannot link a folder node_modules", async () => {
    const edits: [name: string, edit: Edit][] = [
      ["card", { links: { "apps/web/src/ui/node_modules": "../copies" } }],
      ["card", { links: { "apps/web/src/node_modules/tones": "../copies" } }],
      ["card", { submodules: ["apps/web/src/node_modules"] }],
      ["badge", { links: { "apps/web/src/node_modules/@acme": "../copies" } }],
    ];
    for (const [name, edit] of edits) {
      const { item, changes } = await review(edit);
      expect(item(name)).toMatchObject({ kind: "unknown", files: null });
      expect(changes).toMatchObject({ [`ui/${name}`]: "unknown" });
    }
  });

  it("cannot read TypeScript settings outside the repository", async () => {
    write(folder, "outside-tsconfig.json", "{}");
    write(folder, "node_modules/evil/tsconfig.json", "{}");
    const settings = (value: object) => ({
      "apps/web/tsconfig.json": json(value),
    });
    const outside = [
      settings({ extends: join(folder, "outside-tsconfig.json") }),
      settings({ extends: "../../../outside-tsconfig.json" }),
      settings({ extends: join(folder, "node_modules/evil/tsconfig.json") }),
      settings({
        references: [{ path: join(folder, "outside-tsconfig.json") }],
      }),
      {
        ...settings({ extends: "./base.json" }),
        "apps/web/base.json": json({
          extends: ["./other.json", join(folder, "outside-tsconfig.json")],
        }),
        "apps/web/other.json": "{}",
      },
    ];
    const components = {
      "apps/web/components.json": json({
        tailwind: { css: "src/theme.css" },
        aliases: { ui: "~/ui" },
      }),
    };
    for (const files of outside)
      for (const more of [{}, components])
        await expect(
          read(checkout({ files: { ...files, ...more } })),
        ).rejects.toThrow("outside the repository");
  });

  it("can use TypeScript settings of a trusted package", async () => {
    const installed = checkout({
      ...INSTALL,
      untracked: {
        ...INSTALL.untracked,
        "apps/web/node_modules/settings/package.json": json({
          name: "settings",
        }),
        "apps/web/node_modules/settings/tsconfig.json": json({
          extends: "./base.json",
        }),
        "apps/web/node_modules/settings/base.json": json({
          compilerOptions: { paths: { "~/*": ["../../src/*"] } },
        }),
      },
    });
    const { items } = await review(
      {
        files: {
          "apps/web/tsconfig.json": json({ extends: "settings/tsconfig.json" }),
        },
      },
      installed,
    );
    expect(items[PLAIN_STORY]).toMatchObject({
      kind: "known",
      standIns: [],
      files: { "apps/web/src/lib/size.ts": expect.any(String) },
    });
  });

  onUnix("cannot use a backslash in a name", async () => {
    const root = checkout({ files: { "apps/web/src/ui\\plain.tsx": PLAIN } });
    await expect(read(root)).rejects.toThrow(
      'A name with a backslash is not supported: "apps/web/src/ui\\plain.tsx"',
    );
  });

  // In CI on Windows, this took over a minute, and deleting the files took more
  // than 30 seconds.
  onUnix(
    "gets a right result for a chain of 20,000 files",
    async () => {
      const size = 20_000;
      const chain: Files = Object.fromEntries(
        Array.from({ length: size }, (_, index) => [
          `apps/web/src/chain/f${index}.ts`,
          index === size - 1
            ? "export const a = 1;\n"
            : `export * from "./f${index + 1}";\n`,
        ]),
      );
      const root = checkout({
        files: {
          ...chain,
          // With two of them, the reader looks for the one that has the name.
          "apps/web/src/chain/index.ts":
            'export * from "./other";\nexport * from "./f0";\n',
          "apps/web/src/chain/other.ts": "export const b = 1;\n",
          ...plainWith('import { a } from "~/chain";'),
        },
      });
      const item = (await read(root))[PLAIN_STORY];
      expect(item?.kind).toBe("known");
      const paths = Object.keys(item?.files ?? {});
      expect(paths).toContain(`apps/web/src/chain/f${size - 1}.ts`);
      expect(paths).not.toContain("apps/web/src/chain/other.ts");
    },
    60_000,
  );
});

describe("a checkout that nobody can read", () => {
  it("throws without the index of Git", async () => {
    const root = checkout();
    rmSync(join(root, ".git"), { recursive: true });
    await expect(read(root)).rejects.toThrow("not the top folder of a Git");
  });

  it("throws when the settings of the app are a link", async () => {
    const root = checkout({
      links: { "apps/web/tsconfig.json": "other.json" },
    });
    await expect(read(root)).rejects.toThrow(
      "Nobody can read the settings. apps/web/tsconfig.json is a link.",
    );
  });

  it("throws for an app outside the repository", async () => {
    const root = checkout();
    await expect(
      readReviewHashes({ root, app: "../other", installed: trusted }),
    ).rejects.toThrow("outside the repository");
  });

  it("throws without a valid design-kit.json", async () => {
    const root = checkout({ files: { "apps/web/design-kit.json": "{}" } });
    await expect(read(root)).rejects.toThrow(DesignKitConfigError);
  });
});

describe("compareItems", () => {
  const known = (hash: string): ReviewHash => ({
    kind: "known",
    hash,
    files: { "a.tsx": hash },
    standIns: [],
  });
  const unknown = (files: Files | null): ReviewHash => ({
    kind: "unknown",
    reasons: ["Reason"],
    files,
  });

  it.each<[string, ReviewHash | null, ReviewHash | null, string]>([
    ["the same files", known("1"), known("1"), "unchanged"],
    ["another file", known("1"), known("2"), "changed"],
    ["no item before", null, known("1"), "added"],
    ["no item after", known("1"), null, "removed"],
    ["no hash and no item before", null, unknown(null), "unknown"],
    ["no hash and another file", known("1"), unknown({}), "unknown"],
    ["no hash and hidden files", unknown(null), unknown(null), "unknown"],
    [
      "another version and the same files",
      known("1"),
      unknown({ "a.tsx": "1" }),
      "unchanged",
    ],
    ["a hash for the first time", unknown(null), known("1"), "changed"],
  ])("answers for %s", (_, before, after, expected) => {
    expect(
      compareItems(
        before ? { constructor: before } : {},
        after ? { constructor: after } : {},
      ),
    ).toEqual({ constructor: expected });
  });
});

describe("Vue, Svelte and Astro files", () => {
  const storyConfig =
    'export default { stories: ["../src/**/*.stories.@(tsx|vue|svelte|astro)"] };\n';

  it("tracks edits two imports deep behind TS stories and stories of each type", async () => {
    const files: Files = {
      "apps/web/.storybook/main.ts": storyConfig,
      "apps/web/src/ui/v-icon.vue": "<template><i>v</i></template>\n",
      "apps/web/src/ui/v-box.vue":
        '<script setup lang="ts">import Icon from "./v-icon.vue";</script><template><Icon /></template>\n',
      "apps/web/src/ui/v-host.stories.tsx":
        'import Box from "./v-box.vue";\nexport default { component: Box };\n',
      "apps/web/src/ui/v-box.stories.vue":
        '<script setup lang="ts">import Box from "./v-box.vue";</script><template><Box /></template>\n',

      "apps/web/src/ui/s-icon.svelte": "<i>s</i>\n",
      "apps/web/src/ui/s-box.svelte":
        '<script lang="ts">import Icon from "./s-icon.svelte";</script><Icon />\n',
      "apps/web/src/ui/s-host.stories.tsx":
        'import Box from "./s-box.svelte";\nexport default { component: Box };\n',
      "apps/web/src/ui/s-box.stories.svelte":
        '<script lang="ts">import Box from "./s-box.svelte";</script><Box />\n',

      "apps/web/src/ui/a-icon.astro": "<i>a</i>\n",
      "apps/web/src/ui/a-box.astro":
        '---\nimport Icon from "./a-icon.astro";\n---\n<Icon />\n',
      "apps/web/src/ui/a-host.stories.tsx":
        'import Box from "./a-box.astro";\nexport default { component: Box };\n',
      "apps/web/src/ui/a-box.stories.astro":
        '---\nimport Box from "./a-box.astro";\n---\n<Box />\n',
    };

    const { before, changes: onVue } = await between(files, {
      "apps/web/src/ui/v-icon.vue": "<template><i>v2</i></template>\n",
    });
    for (const key of [
      "apps/web/src/ui/v-box.stories.vue",
      "apps/web/src/ui/s-box.stories.svelte",
      "apps/web/src/ui/a-box.stories.astro",
    ]) {
      expect(before[key]?.kind).toBe("known");
    }
    expect(onVue).toEqual({
      "ui/v-host": "changed",
      "ui/v-box.stories.vue": "changed",
    });

    const { changes: onSvelte } = await between(files, {
      "apps/web/src/ui/s-icon.svelte": "<i>s2</i>\n",
    });
    expect(onSvelte).toEqual({
      "ui/s-host": "changed",
      "ui/s-box.stories.svelte": "changed",
    });

    const { changes: onAstro } = await between(files, {
      "apps/web/src/ui/a-icon.astro": "<i>a2</i>\n",
    });
    expect(onAstro).toEqual({
      "ui/a-host": "changed",
      "ui/a-box.stories.astro": "changed",
    });

    const { changes: onUnrelated } = await between(files, {
      "README.md": "Unrelated\n",
    });
    expect(onUnrelated).toEqual({});
  });

  it("reads multiple scripts, parser modes, block src, markup import() and type imports", async () => {
    const files: Files = {
      "apps/web/src/lib/a.ts": "export const a = 1;\n",
      "apps/web/src/lib/b.ts": "export const b = 2;\n",
      "apps/web/src/lib/c.ts": "export const c = 3;\n",
      "apps/web/src/lib/d.ts": "export const d = 4;\n",
      "apps/web/src/lib/e.ts": "export const e = 5;\n",
      "apps/web/src/lib/st.css": ".x { color: red; }\n",
      "apps/web/src/lib/en.json": '{"hi":"hello"}\n',
      "apps/web/src/lib/lazy.svelte": "<p>lazy</p>\n",
      "apps/web/src/lib/types-only.ts": "export interface T { id: string }\n",
      "apps/web/src/lib/inline-type.ts": "export interface U { id: string }\n",

      "apps/web/src/ui/multi.vue": [
        '<script lang="ts">const v = <string>x; import { a } from "../lib/a";</script>',
        '<script setup lang="tsx">export const el = <div onClick={() => import("../lib/b")} />;</script>',
        '<style src="../lib/st.css"></style>',
        '<i18n src="../lib/en.json" />',
      ].join("\n"),
      "apps/web/src/ui/multi.stories.tsx":
        'import M from "./multi.vue";\nexport default { component: M };\n',

      "apps/web/src/ui/mod.svelte": [
        '<script module lang="jsx">export const el = <div onClick={() => import("../lib/c")} />;</script>',
        '<script lang="ts">',
        'import type { T } from "../lib/types-only";',
        'import { type U } from "../lib/inline-type";',
        "export type Both = T & U;",
        "</script>",
        "{#await import('../lib/lazy.svelte') then m}<div />{/await}",
      ].join("\n"),
      "apps/web/src/ui/mod.stories.tsx":
        'import M from "./mod.svelte";\nexport default { component: M };\n',

      "apps/web/src/ui/front.astro": [
        "---",
        'import { d } from "../lib/d";',
        "---",
        "<div>{await import('../lib/e')}</div>",
        '<script src="../lib/a.ts"></script>',
      ].join("\n"),
      "apps/web/src/ui/front.stories.tsx":
        'import F from "./front.astro";\nexport default { component: F };\n',
    };

    const { before, changes: onTypeOnly } = await between(files, {
      "apps/web/src/lib/types-only.ts": "export interface T { id: number }\n",
    });
    expect(onTypeOnly).toEqual({});

    const multi = before["apps/web/src/ui/multi.stories.tsx"];
    expect(multi?.kind).toBe("known");
    expect(Object.keys(multi?.files ?? {})).toEqual(
      expect.arrayContaining([
        "apps/web/src/lib/a.ts",
        "apps/web/src/lib/b.ts",
        "apps/web/src/lib/st.css",
        "apps/web/src/lib/en.json",
      ]),
    );

    const mod = before["apps/web/src/ui/mod.stories.tsx"];
    expect(mod?.kind).toBe("known");
    expect(Object.keys(mod?.files ?? {})).toEqual(
      expect.arrayContaining([
        "apps/web/src/lib/c.ts",
        "apps/web/src/lib/lazy.svelte",
        "apps/web/src/lib/inline-type.ts",
      ]),
    );
    expect(Object.keys(mod?.files ?? {})).not.toContain(
      "apps/web/src/lib/types-only.ts",
    );

    const front = before["apps/web/src/ui/front.stories.tsx"];
    expect(front?.kind).toBe("known");
    expect(Object.keys(front?.files ?? {})).toEqual(
      expect.arrayContaining([
        "apps/web/src/lib/a.ts",
        "apps/web/src/lib/d.ts",
        "apps/web/src/lib/e.ts",
      ]),
    );

    // Inline `type` in braces counts because each compiler treats it differently.
    const { changes: onInlineType } = await between(files, {
      "apps/web/src/lib/inline-type.ts": "export interface U { id: number }\n",
    });
    expect(onInlineType).toEqual({ "ui/mod": "changed" });
  });

  it("resolves css, postcss, scss, sass and less style blocks by their own loader", async () => {
    const files: Files = {
      "apps/web/src/styles/base.css": ".a { color: red; }\n",
      "apps/web/src/styles/post.css": ".b { color: blue; }\n",
      "apps/web/src/styles/_colors.scss": "$c: red;\n",
      "apps/web/src/styles/_space.sass": "$s: 4px\n",
      "apps/web/src/styles/vars.less": "@v: 1px;\n",
      "apps/web/src/ui/styled.vue": [
        "<template><div /></template>",
        '<style>@import "../styles/base.css";</style>',
        '<style lang="postcss">@import "../styles/post.css";</style>',
        '<style lang="scss">@use "../styles/colors";</style>',
        '<style lang="sass">\n@use "../styles/space"\n</style>',
        '<style lang="less">@import "../styles/vars";</style>',
      ].join("\n"),
      "apps/web/src/ui/styled.stories.tsx":
        'import S from "./styled.vue";\nexport default { component: S };\n',
    };

    const { before, changes } = await between(files, {
      "apps/web/src/styles/_colors.scss": "$c: green;\n",
    });
    const styled = before["apps/web/src/ui/styled.stories.tsx"];
    expect(styled?.kind).toBe("known");
    expect(Object.keys(styled?.files ?? {})).toEqual(
      expect.arrayContaining([
        "apps/web/src/styles/base.css",
        "apps/web/src/styles/post.css",
        "apps/web/src/styles/_colors.scss",
        "apps/web/src/styles/_space.sass",
        "apps/web/src/styles/vars.less",
      ]),
    );
    expect(changes).toEqual({ "ui/styled": "changed" });
  });

  it("counts markup assets, public files and theme names without faulting on missing asset guesses", async () => {
    const files: Files = {
      "apps/web/src/assets/logo.png": "png-1",
      "apps/web/src/assets/hero.png": "png-2",
      "apps/web/public/images/banner.png": "public-1",
      "apps/web/src/ui/media.vue": [
        "<template>",
        '  <div class="bg-card">',
        '    <img src="../assets/logo.png" />',
        '    <img src="~/assets/hero.png" />',
        '    <img src="./does-not-exist.png" />',
        '    <a href="fades">link</a>',
        '    <img src="/images/banner.png" />',
        "  </div>",
        "</template>",
      ].join("\n"),
      "apps/web/src/ui/media.stories.tsx":
        'import M from "./media.vue";\nexport default { component: M };\n',
    };

    const { before, changes: onAsset } = await between(files, {
      "apps/web/src/assets/logo.png": "png-changed",
    });
    const media = before["apps/web/src/ui/media.stories.tsx"];
    expect(media?.kind).toBe("known");
    expect(Object.keys(media?.files ?? {})).toEqual(
      expect.arrayContaining([
        "apps/web/src/assets/logo.png",
        "apps/web/src/assets/hero.png",
        "apps/web/public/images/banner.png",
        "apps/web/src/theme.css",
      ]),
    );
    expect(onAsset).toEqual({ "ui/media": "changed" });

    const { changes: onPublic } = await between(files, {
      "apps/web/public/images/banner.png": "public-2",
    });
    expect(onPublic).toEqual({ "ui/media": "changed" });

    const { changes: onTheme } = await between(files, {
      "apps/web/src/theme.css": THEME.replace(
        "--color-card: white",
        "--color-card: gray",
      ),
    });
    expect(onTheme).toEqual({
      "ui/card": "changed",
      "ui/media": "changed",
    });
  });

  it("counts a built asset, an unknown alias and a public file behind HTML references", async () => {
    const story = (name: string) =>
      `import C from "./${name}.vue";\nexport default { component: C };\n`;
    const files: Files = {
      "apps/web/public/images/logo.svg": "<svg>1</svg>\n",
      "apps/web/src/assets/hero.png": "png-1",
      "apps/web/src/lib/palette.css": ".a { color: red; }\n",
      "packages/sdk/src/logo.svg": "<svg>1</svg>\n",
      "packages/sdk/package.json": json({
        ...SDK,
        exports: { ...SDK.exports, "./logo.svg": "./dist/logo.svg" },
      }),
      "apps/web/src/ui/built.vue":
        '<template><img src="~@acme/sdk/logo.svg"></template>\n',
      "apps/web/src/ui/built.stories.tsx": story("built"),
      // Only a file that Git ignores says where "@" leads, as in Nuxt.
      "apps/web/src/ui/alias.vue":
        '<template><img src="@/assets/hero.png"></template>\n',
      "apps/web/src/ui/alias.stories.tsx": story("alias"),
      "apps/web/src/ui/shown.vue":
        '<template><img src="/images/log&#111;.svg"></template>\n',
      "apps/web/src/ui/shown.stories.tsx": story("shown"),
      "apps/web/src/ui/tint.vue":
        '<template><p /></template><style>@import /* a */ "../lib/palette.css";</style>\n',
      "apps/web/src/ui/tint.stories.tsx": story("tint"),
    };
    const before = await read(checkout({ files }));
    const after = async (edit: Files) =>
      listChanges(
        before,
        await read(checkout({ files: { ...files, ...edit } })),
      );

    // The alias leads nowhere, so every file of the app counts for that one.
    expect(await after({ "apps/web/src/assets/hero.png": "png-2" })).toEqual({
      "ui/alias": "changed",
    });
    expect(
      await after({ "packages/sdk/src/logo.svg": "<svg>2</svg>\n" }),
    ).toMatchObject({ "ui/built": "changed" });
    expect(
      await after({ "apps/web/public/images/logo.svg": "<svg>2</svg>\n" }),
    ).toMatchObject({ "ui/shown": "changed" });
    expect(
      await after({ "apps/web/src/lib/palette.css": ".a { color: blue; }\n" }),
    ).toMatchObject({ "ui/tint": "changed" });
  });

  it("handles status tags for component files and stories of these types", async () => {
    const files: Files = {
      "apps/web/.storybook/main.ts": storyConfig,
      "apps/web/src/ui/plain-v.vue": "<template><p>{{ tags }}</p></template>\n",
      "apps/web/src/ui/plain-v.stories.tsx":
        'import P from "./plain-v.vue";\nexport default { component: P, tags: ["proposed"] };\n',
      "apps/web/src/ui/wrap.svelte":
        "<script>export let composed;</script><slot />\n",
      "apps/web/src/ui/with-dec.stories.tsx":
        'import Wrap from "./wrap.svelte";\nexport default { decorators: [Wrap], tags: ["proposed"] };\n',
      "apps/web/src/ui/direct.stories.svelte":
        '<script>export const meta = { tags: ["proposed"] };</script><p>Hi</p>\n',
    };

    // Component that cannot receive Storybook tags does not break tag ignoring;
    // decorator with `composed` and a .svelte story both count as changed.
    const { changes } = await between(files, {
      "apps/web/src/ui/plain-v.stories.tsx":
        'import P from "./plain-v.vue";\nexport default { component: P, tags: ["agreed"] };\n',
      "apps/web/src/ui/with-dec.stories.tsx":
        'import Wrap from "./wrap.svelte";\nexport default { decorators: [Wrap], tags: ["agreed"] };\n',
      "apps/web/src/ui/direct.stories.svelte":
        '<script>export const meta = { tags: ["agreed"] };</script><p>Hi</p>\n',
    });
    expect(changes).toEqual({
      "ui/with-dec": "changed",
      "ui/direct.stories.svelte": "changed",
    });
  });

  it("marks unknown languages and external templates as unknown with actionable reasons", async () => {
    const { items } = await review({
      files: {
        "apps/web/src/ui/pug.vue": '<template lang="pug">p Hi</template>\n',
        "apps/web/src/ui/pug.stories.tsx":
          'import P from "./pug.vue";\nexport default { component: P };\n',
        "apps/web/src/ui/coffee.svelte":
          '<script lang="coffee">a = 1</script>\n',
        "apps/web/src/ui/coffee.stories.tsx":
          'import C from "./coffee.svelte";\nexport default { component: C };\n',
        "apps/web/src/ui/stylus.astro":
          '<style lang="stylus">.a\n  color red\n</style>\n',
        "apps/web/src/ui/stylus.stories.tsx":
          'import S from "./stylus.astro";\nexport default { component: S };\n',
        "apps/web/src/ui/outside.vue": '<template src="./outside.html" />\n',
        "apps/web/src/ui/outside.html": '<img src="./tile.svg">\n',
        "apps/web/src/ui/outside.stories.tsx":
          'import O from "./outside.vue";\nexport default { component: O };\n',
        "apps/web/src/ui/open-front.astro": '---\nimport "./a";\n',
        "apps/web/src/ui/open-front.stories.tsx":
          'import O from "./open-front.astro";\nexport default { component: O };\n',
      },
    });

    const check = (name: string, pattern: RegExp) => {
      const entry = items[`apps/web/src/ui/${name}.stories.tsx`];
      expect(entry?.kind).toBe("unknown");
      expect(entry?.files).toBeNull();
      expect(reasonsOf(entry!)).toEqual([expect.stringMatching(pattern)]);
    };
    check("pug", /apps\/web\/src\/ui\/pug\.vue.*pug/i);
    check("coffee", /apps\/web\/src\/ui\/coffee\.svelte.*coffee/i);
    check("stylus", /apps\/web\/src\/ui\/stylus\.astro.*stylus/i);
    check("outside", /apps\/web\/src\/ui\/outside\.vue.*outside\.html/i);
    check("open-front", /apps\/web\/src\/ui\/open-front\.astro.*frontmatter/i);
  });

  it("finds hidden imports in Vue, Svelte and Astro files", async () => {
    const files: Files = {
      "apps/web/src/lib/hidden-v.ts": "export const v = 1;\n",
      "apps/web/src/lib/hidden-s.ts": "export const s = 1;\n",
      "apps/web/src/lib/hidden-a.ts": "export const a = 1;\n",
      "apps/web/src/ui/hid.vue":
        '<template><div title="<!--"></div></template>\n<script>const s = "<script>"; import { v } from "../lib/hidden-v";</script>\n',
      "apps/web/src/ui/hid-v.stories.tsx":
        'import H from "./hid.vue";\nexport default { component: H };\n',
      "apps/web/src/ui/hid.svelte":
        '<!-- <script> -->\n<script>import { s } from "../lib/hidden-s";</script>\n',
      "apps/web/src/ui/hid-s.stories.tsx":
        'import H from "./hid.svelte";\nexport default { component: H };\n',
      "apps/web/src/ui/hid.astro":
        '---\nconst d = `\n---\n`;\nimport { a } from "../lib/hidden-a";\n---\n<p>---</p>\n',
      "apps/web/src/ui/hid-a.stories.tsx":
        'import H from "./hid.astro";\nexport default { component: H };\n',
    };

    const { changes } = await between(files, {
      "apps/web/src/lib/hidden-v.ts": "export const v = 2;\n",
      "apps/web/src/lib/hidden-s.ts": "export const s = 2;\n",
      "apps/web/src/lib/hidden-a.ts": "export const a = 2;\n",
    });
    expect(changes).toEqual({
      "ui/hid-v": "changed",
      "ui/hid-s": "changed",
      "ui/hid-a": "changed",
    });
  });

  describe("imports that no file can satisfy", () => {
    const unresolvedFiles: Files = {
      // Generated tsconfig is ignored by Git and absent in the commit.
      "apps/web/tsconfig.json": json({
        extends: "./.nuxt/tsconfig.json",
        compilerOptions: { paths: { "~/*": ["./src/*"] } },
      }),
      "apps/web/src/ui/unres-astro.astro":
        '---\nimport { Image } from "astro:assets";\n---\n<Image />\n',
      "apps/web/src/ui/unres-astro.stories.tsx":
        'import A from "./unres-astro.astro";\nexport default { component: A };\n',
      "apps/web/src/ui/unres-svelte.svelte":
        '<script>import { x } from "$lib/x";</script><p>{x}</p>\n',
      "apps/web/src/ui/unres-svelte.stories.tsx":
        'import S from "./unres-svelte.svelte";\nexport default { component: S };\n',
      "apps/web/src/ui/unres-vue.vue":
        '<script setup>import { ref } from "#imports";</script><template><div /></template>\n',
      "apps/web/src/ui/unres-vue.stories.tsx":
        'import V from "./unres-vue.vue";\nexport default { component: V };\n',
      "apps/web/src/ui/unres-alias.vue":
        '<script setup>import { x } from "@/lib/x";</script><template><div /></template>\n',
      "apps/web/src/ui/unres-alias.stories.tsx":
        'import V from "./unres-alias.vue";\nexport default { component: V };\n',
    };
    let unresolvedItems: ReviewHashes | null = null;
    const readUnresolved = async () =>
      (unresolvedItems ??= (await review({ files: unresolvedFiles })).items);

    it.each<[string, string]>([
      ["astro:assets in .astro", "unres-astro"],
      ["$lib/x in .svelte", "unres-svelte"],
      ["#imports in .vue", "unres-vue"],
      ["a generated tsconfig alias in .vue", "unres-alias"],
    ])(
      "falls back to every file of the app and stays known for %s",
      async (_, name) => {
        const items = await readUnresolved();
        const entry = items[`apps/web/src/ui/${name}.stories.tsx`];
        expect(entry?.kind).toBe("known");
        // Every tracked file of the app counts, and its imports reach @acme/sdk too.
        expect(standInsOf(entry!)).toEqual(["@acme/sdk", "web"]);
        expect(Object.keys(entry?.files ?? {})).toEqual(
          expect.arrayContaining([
            "apps/web/src/lib/size.ts",
            "apps/web/src/ui/plain.tsx",
            "packages/sdk/src/index.ts",
          ]),
        );
      },
    );
  });

  it("also reads Vue, Svelte and Astro files in the studio reader", async () => {
    const root = checkout({
      files: {
        "apps/web/src/ui/leaf.vue": "<template><span>leaf</span></template>\n",
        "apps/web/src/ui/stem.vue":
          '<script setup>import Leaf from "./leaf.vue";</script><template><Leaf /></template>\n',
        "apps/web/src/ui/stem.stories.tsx":
          'import Stem from "./stem.vue";\nexport default { component: Stem };\n',
        "apps/web/src/ui/bad.vue": '<template lang="pug">p hi</template>\n',
        "apps/web/src/ui/bad.stories.tsx":
          'import Bad from "./bad.vue";\nexport default { component: Bad };\n',
      },
    });
    const reader = createSourceReader({
      appDir: join(root, "apps/web"),
      config: {
        schemaVersion: 1,
        kitVersion: "0.5.0",
        framework: "vite",
        paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
      },
    });
    const result = await reader.read([
      { id: "stem", kind: "component", file: "src/ui/stem.stories.tsx" },
      { id: "bad", kind: "component", file: "src/ui/bad.stories.tsx" },
    ]);
    expect(Object.keys(result.stem?.files ?? {})).toEqual(
      expect.arrayContaining(["src/ui/stem.vue", "src/ui/leaf.vue"]),
    );
    expect(result.stem?.problems).toBeUndefined();
    expect(result.bad?.problems).toEqual([
      {
        text: expect.stringMatching(/src\/ui\/bad\.vue.*pug/i),
        isHidden: true,
      },
    ]);
  });
});

it("looks up a story's siblings without scanning the commit paths", async () => {
  const root = checkout();
  const appDir = join(root, "apps/web");
  const commit = await readCommitFiles({ root, installed: trusted });
  const list = vi.spyOn(commit, "list");
  const reader = createSourceReader({
    appDir,
    commit,
    config: {
      schemaVersion: 1,
      kitVersion: "0.5.0",
      paths: { ...DEFAULT_PATHS, theme: "src/app.css" },
    },
  });
  await reader.read([
    { id: "plain", kind: "component", file: "src/ui/plain.stories.tsx" },
    { id: "another", kind: "component", file: "src/ui/card.stories.tsx" },
  ]);
  expect(list).not.toHaveBeenCalledWith(join(appDir, "src/ui"));
});

describe("files that count by how Vite loads them", () => {
  const asset = "apps/web/src/reference";
  const storyFile = "apps/web/src/ui/matrix.stories.tsx";
  const imports = [
    { name: "an import", query: "", reads: true },
    { name: "raw", query: "?raw", reads: false },
    { name: "a URL", query: "?url", reads: false },
    { name: "inline", query: "?inline", reads: true },
    { name: "no inline", query: "?no-inline", reads: true },
    { name: "a raw value", query: "?raw=0", reads: true },
    { name: "a URL value", query: "?url=x", reads: true },
    { name: "a worker URL", query: "?worker&url", reads: true },
    { name: "a shared worker URL", query: "?url&sharedworker", reads: true },
    { name: "new URL", query: "", reads: false },
    { name: "new Worker", query: "", reads: true },
    { name: "CSS url()", query: "", reads: false },
  ];
  const types = [
    {
      name: "a script",
      ext: ".ts",
      text: 'import value from "./behind.ts"; export default value;',
      follows: true,
    },
    {
      name: "a CSS sheet",
      ext: ".css",
      text: '@import "./behind.css";',
      follows: true,
      isSheet: true,
    },
    {
      name: "a Sass sheet",
      ext: ".scss",
      text: '@use "./behind";',
      follows: true,
      isSheet: true,
    },
    {
      name: "a PostCSS sheet",
      ext: ".pcss",
      text: '@import "./behind.pcss";',
      follows: true,
      isSheet: true,
    },
    {
      name: "a .postcss sheet",
      ext: ".postcss",
      text: '@import "./behind.pcss";',
      follows: true,
      isSheet: true,
    },
    {
      name: "JSON",
      ext: ".json",
      text: '{"name":"./behind.ts"}',
      follows: false,
    },
    { name: "a JPEG asset", ext: ".jfif", text: "image bytes", follows: false },
    {
      name: "an unreadable source",
      ext: ".zig",
      text: 'const p = @import("behind.ts");',
      follows: true,
    },
    {
      name: "a file without an extension",
      ext: "",
      text: '#include "behind.ts"',
      follows: true,
    },
  ];
  const depths = ["direct", "through a script", "through an index"];

  it.each(depths)("counts the right files %s", async (depth) => {
    const matrix = imports.flatMap(({ name, query, reads }) =>
      types.map(({ name: type, ext, text, follows, isSheet }) => ({
        name: `${name} of ${type}`,
        mode: name,
        query,
        ext,
        text,
        // Vite builds a style sheet for its address too.
        behind: follows && (reads || (query === "?url" && isSheet === true)),
      })),
    );
    const files: Files = {
      [`${asset}/behind.ts`]: "export default 1;",
      [`${asset}/behind.pcss`]: ".before {}",
      [`${asset}/behind.css`]: ".before {}",
      [`${asset}/behind.scss`]: ".before {}",
      "packages/unrelated/package.json": json({ name: "unrelated" }),
      "packages/unrelated/src/other.ts": "export default 1;",
    };
    for (const [i, row] of matrix.entries()) {
      const specifier = `../reference/input${i}${row.ext}${row.query}`;
      const entry = storyFile.replace("matrix", `matrix${i}`);
      const holder = `matrix-${i}`;
      const from =
        depth === "through an index" ? `./${holder}/index` : `./${holder}`;
      files[`${asset}/input${i}${row.ext}`] = row.text;
      const route = `apps/web/src/ui/${holder}`;
      const rendered = "export default { render: () => x };";
      const isIndex = depth === "through an index";
      if (["new URL", "new Worker", "CSS url()"].includes(row.mode)) {
        const prefix = isIndex ? "../" : "";
        const address = `new URL("${prefix}${specifier}", import.meta.url)`;
        const script =
          row.mode === "new URL"
            ? `const x = ${address}.href;`
            : row.mode === "new Worker"
              ? `const x = new Worker(${address}, { type: "module" });`
              : `import "./${holder}.css"; const x = "";`;
        if (row.mode === "CSS url()") {
          const sheet = isIndex ? `${route}/${holder}.css` : `${route}.css`;
          files[sheet] = `.a { background: url("${prefix}${specifier}"); }`;
        }
        if (depth === "direct") files[entry] = `${script} ${rendered}`;
        else {
          files[entry] = `import x from "${from}"; ${rendered}`;
          const helper = isIndex ? `${route}/source.ts` : `${route}.ts`;
          files[helper] = `${script} export default x;`;
          if (isIndex)
            files[`${route}/index.ts`] = 'export { default } from "./source";';
        }
      } else if (depth === "direct") {
        files[entry] = `import x from "${specifier}"; ${rendered}`;
      } else {
        files[entry] = `import x from "${from}"; ${rendered}`;
        if (isIndex)
          files[`${route}/index.ts`] =
            `export { default } from "../${specifier}";`;
        else
          files[`${route}.ts`] =
            `import x from "${specifier}"; export default () => x;`;
      }
    }
    const before = await read(checkout({ files }));
    const behind = await read(
      checkout({
        files: {
          ...files,
          [`${asset}/behind.ts`]: "export default 2;",
          [`${asset}/behind.pcss`]: ".after {}",
          [`${asset}/behind.css`]: ".after {}",
          [`${asset}/behind.scss`]: ".after {}",
        },
      }),
    );
    const own = await read(
      checkout({
        files: {
          ...files,
          ...Object.fromEntries(
            matrix.map(({ ext, text }, i) => [
              `${asset}/input${i}${ext}`,
              `${text}\n`,
            ]),
          ),
        },
      }),
    );
    const other = await read(
      checkout({
        files: {
          ...files,
          "packages/unrelated/src/other.ts": "export default 2;",
        },
      }),
    );
    const behindChanges = compareItems(before, behind);
    const ownChanges = compareItems(before, own);
    const otherChanges = compareItems(before, other);
    for (const [i, row] of matrix.entries()) {
      const entry = storyFile.replace("matrix", `matrix${i}`);
      expect.soft(before[entry]?.kind, row.name).toBe("known");
      expect
        .soft(Object.keys(before[entry]?.files ?? {}), row.name)
        .toContain(`${asset}/input${i}${row.ext}`);
      expect.soft(ownChanges[entry], row.name).toBe("changed");
      expect
        .soft(behindChanges[entry], row.name)
        .toBe(row.behind ? "changed" : "unchanged");
      expect.soft(otherChanges[entry], row.name).toBe("unchanged");
    }
  });

  it("counts a workspace dependency and expands to the repository for an outside path", async () => {
    const input = `${asset}/input.zig`;
    const files = {
      [storyFile]:
        'import x from "../reference/input.zig"; export default { render: () => x };',
      [input]: 'const p = @import("behind.zig");',
      [`${asset}/behind.zig`]: "red",
      "packages/unrelated/package.json": json({ name: "unrelated" }),
      "packages/unrelated/src/row.ts": "export default 1;",
    };
    const sdk = "packages/shared/src/index.ts";
    const before = checkout({ files });
    const after = checkout({
      files: { ...files, [sdk]: "export const mark = 2;" },
    });
    const result = await readDecideItems({
      base: before,
      head: after,
      app: "apps/web",
      installed: trusted,
    });
    expect(result.after[storyFile]).toMatchObject({
      kind: "known",
      standIns: ["@acme/sdk", "@acme/shared", "web"],
      files: { [sdk]: expect.any(String) },
    });
    expect(result.items.find(({ story }) => story === storyFile)?.state).toBe(
      "changed",
    );
    expect(result.notes).toContain(
      `Design-Kit cannot read what ${input} imports. So every file of web, @acme/sdk, @acme/shared counts for each component that uses it.`,
    );

    const outside = {
      ...files,
      [input]: 'const p = @import("../../../packages/shared/src/index.ts");',
    };
    const { before: narrow, after: wide } = await between(outside, {
      "packages/unrelated/src/row.ts": "export default 2;",
    });
    expect(compareItems(narrow, wide)[storyFile]).toBe("changed");
    expect(Object.keys(wide[storyFile]?.files ?? {})).not.toContain(
      "packages/sdk/README.md",
    );
  });

  const usesZig =
    'import x from "../reference/input.zig"; export default { render: () => x };';
  const loose = "packages/unrelated/notes.txt";
  it.each<
    [name: string, files: Files, edit: Files, change: "changed" | "unchanged"]
  >([
    [
      "a file in .storybook that nobody imports",
      {
        [storyFile]: "export default { render: () => null };",
        "apps/web/.storybook/Dockerfile": "COPY ../../packages .\n",
      },
      { "apps/web/src/lib/size.ts": "export const size = 2;" },
      "unchanged",
    ],
    [
      "a file that nobody imports in a package without its build",
      {
        [storyFile]:
          'import { Logo } from "@acme/sdk"; export default { render: () => Logo };',
        "packages/sdk/Makefile": "all:\n\tcd ../../packages/unrelated\n",
        [loose]: "one",
      },
      { [loose]: "two" },
      "unchanged",
    ],
    [
      "a public file that the text of a page names",
      {
        [storyFile]:
          'import x from "../reference/a.html?raw"; export default { render: () => x };',
        [`${asset}/a.html`]: '<img src="/hero.png">',
        "apps/web/public/hero.png": "one",
      },
      { "apps/web/public/hero.png": "two" },
      "changed",
    ],
    [
      "a second file of the type that leads out of the package",
      {
        [storyFile]: usesZig,
        [`${asset}/input.zig`]: 'const p = @import("behind.zig");',
        [`${asset}/behind.zig`]: `const p = @import("../../../../${loose}");`,
        [loose]: "one",
      },
      { [loose]: "two" },
      "changed",
    ],
    [
      "a path without quotes that leads out of the package",
      {
        [storyFile]:
          'import "../reference/a.styl"; export default { render: () => null };',
        [`${asset}/a.styl`]: `@import ./../../../../${loose}\n`,
        [loose]: "one",
      },
      { [loose]: "two" },
      "changed",
    ],
    [
      "an address from the root of the site, which stays in the package",
      {
        [storyFile]: usesZig,
        [`${asset}/input.zig`]: 'const image = "/hero.png";',
        [loose]: "one",
      },
      { [loose]: "two" },
      "unchanged",
    ],
    [
      "the status tag of another story in the package",
      { [storyFile]: usesZig, [`${asset}/input.zig`]: "" },
      {
        "apps/web/src/ui/plain.stories.tsx": story("Plain", "plain").replace(
          "default {",
          'default {\n  tags: ["agreed"],',
        ),
      },
      "unchanged",
    ],
    [
      "an approval in the package",
      {
        [storyFile]: usesZig,
        [`${asset}/input.zig`]: "",
        "packages/shared/design-kit.json": "{}",
      },
      {
        "apps/web/design-approvals/other.json": "{}",
        "apps/web/design-review.json": "{}",
        "packages/shared/design-approvals/other.json": "{}",
        "packages/shared/design-approvals/ui/other.json": "{}",
      },
      "unchanged",
    ],
    ...[
      "apps/web/design-approvals/behind.zig",
      "apps/web/src/design-approvals/behind.json",
      "packages/shared/src/design-approvals/behind.zig",
      "packages/shared/design-review.json",
      "apps/web/.design-kit/behind.zig",
    ].map((path): [string, Files, Files, "changed"] => [
      `${path}, which is no file of the studio`,
      { [storyFile]: usesZig, [`${asset}/input.zig`]: "", [path]: "one" },
      { [path]: "two" },
      "changed",
    ]),
    [
      "the repository for a file outside every package",
      {
        [storyFile]: usesZig.replace("..", "../../../.."),
        "reference/input.zig": "",
        [loose]: "one",
      },
      { [loose]: "two" },
      "changed",
    ],
  ])("looks at %s", async (_, files, edit, change) => {
    const { before, after } = await between(files, edit);
    expect(after[storyFile]?.kind).toBe("known");
    if (change === "unchanged")
      expect(after[storyFile]?.files).toEqual(before[storyFile]?.files);
    expect(compareItems(before, after)[storyFile]).toBe(change);
  });

  it("uses the tracked package files in the studio after they change", async () => {
    const root = checkout({
      files: {
        [storyFile]:
          'import x from "../reference/input.zig"; export default { render: () => x };',
        [`${asset}/input.zig`]: 'const p = @import("behind.zig");',
        [`${asset}/behind.zig`]: "red",
      },
    });
    const reader = createSourceReader({
      appDir: join(root, "apps/web"),
      config: {
        schemaVersion: 1,
        kitVersion: "0.5.0",
        paths: { ...DEFAULT_PATHS, theme: "src/theme.css" },
      },
    });
    const readStudio = () =>
      reader.read([
        {
          id: "matrix",
          kind: "component",
          file: "src/ui/matrix.stories.tsx",
        },
      ]);
    const before = await readStudio();
    expect(before.matrix?.files["src/reference/behind.zig"]).toBe(
      hashSource(Buffer.from("red")),
    );
    write(root, `${asset}/behind.zig`, "blue");
    const after = await readStudio();
    expect(after.matrix?.files["src/reference/behind.zig"]).toBe(
      hashSource(Buffer.from("blue")),
    );
    expect(after.matrix?.files["../../packages/shared/src/index.ts"]).toEqual(
      expect.any(String),
    );
  });
});

describe("a component of a type without a reader", () => {
  const DART = 'import "theme.dart";\nclass Native extends Widget {}\n';
  const hashOf = async (files: Record<string, string>, name: string) =>
    (await read(checkout({ files })))[`apps/web/src/ui/${name}`]!;

  it.each<[name: string, story: string, files: Record<string, string>]>([
    [
      "the story imports as its component",
      'import Native from "./native.dart";\nexport default { component: Native };\n',
      { "native.dart": DART },
    ],
    [
      "is beside the story",
      'export default { render: () => "<img src=native.png>" };\n',
      { "native.dart": DART },
    ],
    [
      "is selected beside a render story",
      'import Native from "./native.zig";\nexport default { render: () => Native() };\n',
      { "native.zig": 'const palette = @import("palette.zig");\n' },
    ],
    [
      "is imported by a render story from another folder",
      'import Native from "../screens/native.zig";\nexport default { render: () => Native() };\n',
      { "../screens/native.zig": 'const palette = @import("palette.zig");\n' },
    ],
    [
      "nobody knows and that is the component",
      'import Native from "./native.widget";\nexport default { component: Native };\n',
      { "native.widget": "Native = 1\n" },
    ],
  ])("counts the package when it %s", async (_name, text, files) => {
    const hash = await hashOf(
      {
        "apps/web/src/ui/native.stories.js": text,
        ...Object.fromEntries(
          Object.entries(files).map(([path, content]) => [
            posix.join("apps/web/src/ui", path),
            content,
          ]),
        ),
      },
      "native.stories.js",
    );
    const [path = ""] = Object.keys(files);
    expect(hash).toMatchObject({
      kind: "known",
      standIns: expect.arrayContaining(["web"]),
      files: { [posix.join("apps/web/src/ui", path)]: expect.any(String) },
    });
  });

  it("counts plain files and still identifies unreadable sources", async () => {
    const names = [
      ...["logo.png", "logo.svg", "face.woff2", "words.txt", "rows.csv"],
      ...[
        "wave.glsl",
        "guide.pdf",
        "query.graphql",
        "data.yaml",
        "a.riv",
        "a.wasm",
      ],
    ];
    const hash = await hashOf(
      {
        "apps/web/src/ui/pictures.stories.js": `${names.map((name, index) => `import file${index} from "./files/${name}";`).join("\n")}\nexport default { render: () => file0 };\n`,
        ...Object.fromEntries(
          names.map((name) => [`apps/web/src/ui/files/${name}`, "text\n"]),
        ),
        // A story of pictures does not name the file that they come from.
        "apps/web/lib/native.dart": DART,
      },
      "pictures.stories.js",
    );
    expect(hash).toMatchObject({
      kind: "known",
      standIns: expect.arrayContaining(["web"]),
      files: {
        "apps/web/lib/native.dart": expect.any(String),
        "apps/web/src/ui/files/wave.glsl": expect.any(String),
        "apps/web/src/ui/files/query.graphql": expect.any(String),
        "apps/web/src/ui/files/logo.png": expect.any(String),
      },
    });
  });

  it.each(["raw", "url"])(
    "keeps a .gts asset imported with ?%s readable",
    async (query) => {
      const file = "apps/web/src/ui/sample.gts";
      const story = "apps/web/src/ui/sample.stories.js";
      const hash = await hashOf(
        {
          [story]: `import sample from "./sample.gts?${query}";\nexport default { component: sample };\n`,
          [file]: 'import palette from "./palette.gts";\n',
        },
        "sample.stories.js",
      );
      expect(hash).toMatchObject({
        kind: "known",
        files: { [file]: expect.any(String) },
      });
      const changed = await hashOf(
        {
          [story]: `import sample from "./sample.gts?${query}";\nexport default { component: sample };\n`,
          [file]: "new bytes\n",
        },
        "sample.stories.js",
      );
      expect(changed).toMatchObject({ kind: "known" });
      expect(changed).not.toEqual(hash);
    },
  );

  it("does not count beside a component with a reader", async () => {
    const hash = await hashOf(
      { "apps/web/src/ui/plain.dart": DART },
      "plain.stories.tsx",
    );
    expect(hash).toEqual(base["apps/web/src/ui/plain.stories.tsx"]);
  });
});
