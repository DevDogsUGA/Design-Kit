import { execFileSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import type { CommandResult } from "../../src/core/cli-types";
import { DEFAULT_PATHS } from "../../src/core/config";
import { readGateFile } from "../../src/gate/gate-file";
import type { RecordItem } from "../../src/gate/record";

/** The app is in a folder of the repository, as in a monorepo. */
const APP = "apps/web";
const CARD = `${APP}/src/ui/card.stories.tsx`;
const BADGE = `${APP}/src/ui/badge.stories.tsx`;

let folder: string;
let root: string;
let app: string;
let temporary: string;
let printed: string;
let logged: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const commit = (message: string) => {
  git("add", "--all");
  git("commit", "--no-gpg-sign", "-m", message);
  return git("rev-parse", "HEAD");
};
const writeConfig = (more: object = {}) =>
  write(
    `${APP}/design-kit.json`,
    JSON.stringify({
      schemaVersion: 1,
      kitVersion: "0.5.0",
      framework: "vite",
      paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
      ...more,
    }),
  );
const writeComponent = (name: string, code: string) => {
  write(`${APP}/src/ui/${name}.tsx`, `export const ${name} = () => ${code};\n`);
  write(
    `${APP}/src/ui/${name}.stories.tsx`,
    `import { ${name} } from "./${name}";\nexport default { component: ${name} };\n`,
  );
};

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-gate-cli-")));
  root = join(folder, "repository");
  app = join(root, APP);
  temporary = join(folder, "temporary");
  mkdirSync(root);
  mkdirSync(temporary);
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
  printed = "";
  logged = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation((...texts) => {
    logged += `${texts.join(" ")}\n`;
  });

  git("init", "--initial-branch=main");
  git("config", "user.name", "Ada");
  git("config", "user.email", "ada@example.com");
  write(`${APP}/package.json`, '{ "name": "web" }');
  write(`${APP}/src/theme.css`, "@theme { --color-card: white; }\n");
  writeConfig();
  writeComponent("card", '"bg-card"');
  writeComponent("badge", '"p-1"');
  commit("Start");
  git("switch", "--create", "feat/card");
});
afterEach(() => {
  // No run leaves a worktree or a folder.
  const worktrees = git("worktree", "list").split("\n").length;
  const left = readdirSync(temporary).filter((name) =>
    name.startsWith("design-kit-gate-"),
  );
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  expect(worktrees).toBe(1);
  expect(left).toEqual([]);
});

async function run(...args: string[]) {
  printed = "";
  const exitCode = await runCli([
    ...["gate", "--host", "local", "--cwd", app],
    ...args,
  ]);
  return { exitCode, text: printed };
}
async function runJson(...args: string[]): Promise<CommandResult> {
  const { exitCode, text } = await run("--json", ...args);
  // JSON.parse also fails when stdout holds anything else.
  const result: CommandResult = JSON.parse(text);
  expect(result.exitCode).toBe(exitCode);
  expect(result.command).toBe("gate");
  return result;
}
/** The result, and what it says about a story in Marko. */
async function runMarko() {
  const { gate } = await runJson();
  return {
    state: gate?.state,
    story: gate?.items.find(({ story }) => story.endsWith(".marko")),
    notes: gate?.notes.filter((note) => note.includes("cannot read what")),
  };
}
async function save(...items: RecordItem[]) {
  const file = join(folder, "review.json");
  writeFileSync(file, JSON.stringify({ designKitReview: 1, items }));
  const { exitCode } = await run("--add", file);
  expect(exitCode).toBe(0);
}
async function hashOf(story: string): Promise<string> {
  const { gate } = await runJson();
  const hash = gate?.items.find((item) => item.story === story)?.hash;
  if (!hash) throw new Error(`${story} has no hash.`);
  return hash;
}
const idsOf = ({ diagnostics }: CommandResult) =>
  diagnostics.map(({ id }) => id);

describe("design-kit gate --host local", () => {
  it("passes when no component changed", async () => {
    write("README.md", "# Hello\n");
    commit("Docs");
    const result = await runJson();
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      diagnostics: [],
      nextSteps: [],
      gate: { state: "passed", items: [], problems: [], notes: [] },
    });
    expect((await run()).text).toBe(
      "Result:\n  Design review: passed. No component changed.\n",
    );
  });

  it("waits for a review, takes one, and waits again after an edit", async () => {
    writeComponent("card", '"bg-card p-2"');
    const head = commit("Card");
    const waiting = await run();
    expect(waiting.exitCode).toBe(1);
    expect(waiting.text).toContain(
      "Design review: pending. 1 of 1 component waits for a design review.",
    );
    expect(waiting.text).toContain(`${CARD}: waits for a review`);
    expect(waiting.text).toContain("gate --host local --add <file>");
    expect(waiting.text).not.toContain(BADGE);

    const hash = await hashOf(CARD);
    expect(waiting.text).toContain(`Review hash: ${hash}`);
    await save({ story: CARD, verdict: "approved", hash });
    const passed = await runJson();
    expect(passed).toMatchObject({
      ok: true,
      exitCode: 0,
      nextSteps: [],
      gate: {
        state: "passed",
        head,
        items: [
          {
            story: CARD,
            state: "approved",
            reasons: ["Ada approved it."],
            hash,
          },
        ],
      },
    });

    writeComponent("card", '"bg-card p-3"');
    commit("Card again");
    const again = await run();
    expect(again.exitCode).toBe(1);
    expect(again.text).toContain("Ada approved another version.");
  });

  it("holds a request for a change back until a new review", async () => {
    writeComponent("card", '"bg-card p-2"');
    commit("Card");
    await save({
      story: CARD,
      verdict: "changes",
      comments: [{ text: "Too \u001b[31mlight.", variation: "dark" }],
    });
    const { exitCode, text } = await run();
    expect(exitCode).toBe(1);
    expect(text).toContain("card needs a change, says Ada.");
    expect(text).toContain("light. (dark)");
    expect(text).not.toContain("\u001b");
    await save({ story: CARD, verdict: "approved", hash: await hashOf(CARD) });
    expect((await run()).exitCode).toBe(0);
  });

  it("passes when only the status tag of a story changed, with a note", async () => {
    const story = (tag: string, more = "") =>
      write(
        CARD,
        `import { card } from "./card";\nexport default { component: card, tags: ["${tag}"] };\n${more}`,
      );
    story("proposed");
    git("switch", "main");
    commit("Propose the card");
    git("switch", "--create", "feat/agree");
    story("agreed");
    write(`${APP}/design-approvals/card.json`, "{}\n");
    commit("Approve the card in the studio");
    const note = `In these stories only the status tag changed, and that alone needs no review: ${CARD}.`;
    expect(await runJson()).toMatchObject({
      exitCode: 0,
      gate: { state: "passed", items: [], notes: [note] },
    });

    story("agreed", "export const New = {};\n");
    commit("Another story");
    const { exitCode, gate } = await runJson();
    expect(exitCode).toBe(1);
    expect(gate?.items.map((item) => item.story)).toEqual([CARD]);
    expect(gate?.notes).toEqual([]);
  });

  it("does not count files that are not committed, and says so", async () => {
    writeComponent("card", '"bg-card p-2"');
    write("notes.txt", "x\n");
    const result = await runJson();
    expect(result.gate?.state).toBe("passed");
    expect(result.exitCode).toBe(0);
    expect(idsOf(result)).toEqual(["gate.uncommitted"]);
    expect(result.diagnostics[0]?.message).toContain("2 files or folders");
    // The comments of the local host are no such files.
    commit("Card");
    await save();
    expect(idsOf(await runJson())).toEqual([]);
  });

  it("says why it cannot check a component", async () => {
    write(
      `${APP}/src/ui/card.tsx`,
      'import { ghost } from "ghost";\nexport const card = ghost;\n',
    );
    write(
      `${APP}/package.json`,
      '{ "name": "web", "dependencies": { "ghost": "1.0.0" } }',
    );
    commit("Ghost");
    const { exitCode, text } = await run();
    expect(exitCode).toBe(1);
    expect(text).toContain("Design-Kit cannot check card.");
    expect(text).toContain("ghost");
    expect(text).toContain("A missing package needs an install.");
  });

  it("counts every component as new when the kit is new", async () => {
    git("switch", "main");
    rmSync(join(app, "design-kit.json"));
    commit("No kit");
    git("switch", "--create", "feat/kit");
    writeConfig();
    commit("Kit");
    const { gate } = await runJson();
    expect(gate?.items.map(({ story }) => story)).toEqual([BADGE, CARD]);
    expect(gate?.notes[0]).toContain("counts as new");
  });

  it("passes when a component is gone", async () => {
    rmSync(join(app, "src/ui/badge.tsx"));
    rmSync(join(app, "src/ui/badge.stories.tsx"));
    commit("No badge");
    expect((await run()).exitCode).toBe(0);
  });

  describe("a page that the Storybook config no longer names", () => {
    const PAGE = `${APP}/guide/start.mdx`;
    const writeMain = (stories: string) =>
      write(
        `${APP}/.storybook/main.ts`,
        `const more = ["../guide/*.mdx"];\nexport default { stories: ${stories} };\n`,
      );
    beforeEach(() => {
      git("switch", "main");
      writeMain('["../src/**/*.stories.tsx", "../guide/*.mdx"]');
      write(PAGE, "# Start\n");
      commit("Guide");
      git("switch", "feat/card");
      git("merge", "--ff-only", "main");
      write(PAGE, "# Start here\n");
    });

    it.each([
      "[...more]",
      // These options can have another list.
      '["../src/**/*.stories.tsx"], ...options',
      '["../src/**/*.stories.tsx"], ...{ ...options, addons: [] }',
      '["../src/**/*.stories.tsx"], ["stories"]: more',
    ])("waits when only code names the stories: %s", async (stories) => {
      writeMain(stories);
      commit("Names in code");
      const { gate } = await runJson();
      expect(gate?.items.find(({ story }) => story === PAGE)).toMatchObject({
        state: "unknown",
        reasons: [expect.stringContaining("apps/web/.storybook/main.ts names")],
      });
    });

    const LIST = '{ stories: ["../src/**/*.stories.tsx"] }';
    it.each([
      `const fallback = ${LIST};\nexport default { ...fallback, ...options };`,
      `export default { ...${LIST}, ...options };`,
      `export default { ...${LIST}, ...{ ...options } };`,
      `const config = ${LIST};\nObject.assign(config, options);\nexport default config;`,
      `const config = ${LIST};\nconfig["stories"] = more;\nexport default config;`,
      `let config = ${LIST};\nconfig = options;\nexport default config;`,
      `export default change(${LIST});`,
      `export default createStorybookMain({ ...${LIST}, ...options });`,
      `module.exports = { ...${LIST}, ...options };`,
      `const fallback = ${LIST};\nexport default options;`,
      // The copy has the same array.
      `const config = ${LIST};\nconst copy = { ...config };\ncopy.stories.push(more[0]);\nexport default config;`,
      `const config = ${LIST};\nchange({ ...config });\nexport default { ...config };`,
    ])("waits when code can replace the list: %s", async (text) => {
      write(`${APP}/.storybook/main.ts`, `${text}\n`);
      commit("Names in code");
      const { gate } = await runJson();
      expect(gate?.items.find(({ story }) => story === PAGE)).toMatchObject({
        state: "unknown",
      });
    });

    it.each([
      `const config: StorybookConfig = ${LIST};\nexport default config;`,
      `const base = { ...options };\nexport default { ...base, ...${LIST} };`,
      `export default { ...options, ...${LIST} } satisfies StorybookConfig;`,
      `export default { ...${LIST}, typescript: { ...options }, viteFinal: (config) => ({ ...config, ...options }) };`,
      `const config = ${LIST};\nconfig.viteFinal = (vite) => vite;\nexport default config;`,
      `export default defineMain(${LIST});`,
      `const config = ${LIST};\nexport = config;`,
      `module.exports = ${LIST};`,
      `export default createStorybookMain({ addons: ["x"] });`,
      `import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookMain({});`,
      `import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/html-vite" });`,
      `const shared = ${LIST};\nexport default { ...shared, addons: [] };`,
      "export default { stories: [] };",
    ])(
      "counts as removed when nothing can replace the list: %s",
      async (text) => {
        write(`${APP}/.storybook/main.ts`, `${text}\n`);
        commit("No guide");
        const { gate } = await runJson();
        expect(gate?.items.map(({ story }) => story)).not.toContain(PAGE);
      },
    );

    it.each([
      '["../src/**/*.stories.tsx"]',
      '["../src/**/*.stories.tsx"], ...{ addons: [] }',
    ])(
      "counts as removed when the config leaves it out in text: %s",
      async (stories) => {
        writeMain(stories);
        commit("No guide");
        const { gate } = await runJson();
        expect(gate?.items.map(({ story }) => story)).not.toContain(PAGE);
      },
    );
  });

  it("refuses a commit whose config has a mistake", async () => {
    writeConfig({ review: { authorCanApprove: "yes" } });
    commit("Broken");
    writeConfig();
    const result = await runJson();
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["config.invalid"]);
    expect(result.diagnostics[0]?.message).toContain("authorCanApprove");
    expect(result.diagnostics[0]?.message).toContain("last commit");
  });

  it("refuses a folder without a config, and one without a repository", async () => {
    app = join(root, "apps");
    expect(idsOf(await runJson())).toEqual(["config.invalid"]);
    app = join(folder, "alone");
    mkdirSync(app);
    writeFileSync(
      join(app, "design-kit.json"),
      JSON.stringify({
        schemaVersion: 1,
        kitVersion: "0.5.0",
        framework: "vite",
        paths: { ...DEFAULT_PATHS, theme: "src/theme.css" },
      }),
    );
    const result = await runJson();
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["gate.no-repository"]);
  });

  describe("with several apps", () => {
    const SITE_CARD = "apps/site/src/ui/card.stories.tsx";
    const writeSite = (code: string) => {
      write("apps/site/package.json", '{ "name": "site" }');
      write("apps/site/src/theme.css", "@theme { --color-card: white; }\n");
      write(
        "apps/site/design-kit.json",
        JSON.stringify({
          schemaVersion: 1,
          kitVersion: "0.5.0",
          framework: "vite",
          paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
        }),
      );
      write(
        "apps/site/src/ui/card.tsx",
        `export const card = () => ${code};\n`,
      );
      write(
        SITE_CARD,
        'import { card } from "./card";\nexport default { component: card };\n',
      );
    };
    const storiesOf = ({ gate }: CommandResult) =>
      gate?.items.map(({ story }) => story);

    beforeEach(() => {
      git("switch", "main");
      writeSite('"p-1"');
      commit("Site");
      git("switch", "feat/card");
      git("merge", "--ff-only", "main");
      writeComponent("card", '"bg-card p-2"');
      writeSite('"p-2"');
      commit("Both cards");
    });

    it("checks all of them at the root, and one in its folder", async () => {
      expect(storiesOf(await runJson())).toEqual([CARD]);
      expect(storiesOf(await runJson("--app", "apps/site"))).toEqual([
        SITE_CARD,
      ]);
      app = root;
      const all = await runJson();
      expect(storiesOf(all)).toEqual([SITE_CARD, CARD]);
      expect(all.gate?.apps).toEqual(["apps/site", "apps/web"]);
      expect(all.gate?.text).toContain("2 of 2 components wait");
    });

    it("does not check new stories of a new app inside another one", async () => {
      write("apps/web/src/ui/design-kit.json", "{}");
      write("apps/web/src/ui/panel.tsx", "export const panel = () => 1;\n");
      write(
        "apps/web/src/ui/panel.stories.tsx",
        'import { panel } from "./panel";\nexport default { component: panel };\n',
      );
      commit("A new app");
      const result = await runJson();
      expect(storiesOf(result)).toEqual([CARD]);
      expect(result.gate?.notes.join()).toContain(
        "apps/web/src/ui has a design-kit.json",
      );
    });

    /** Moves the badge into the new app apps/web/new, with this config. */
    const moveBadge = (to: string, main: string) => {
      git("mv", "apps/web/src/ui/badge.tsx", "apps/web/src/badge.tsx");
      write("apps/web/new/design-kit.json", "{}");
      write("apps/web/new/.storybook/main.ts", `export default ${main};\n`);
      mkdirSync(dirname(join(root, to)), { recursive: true });
      git("mv", BADGE, to);
      commit("Move the badge into a new app");
    };
    const badgeOf = ({ gate }: CommandResult) =>
      gate?.items.find(({ story }) => story === BADGE);

    it.each([
      [
        "in the app",
        "apps/web/new/ui/badge-preview.tsx",
        "../ui/*-preview.tsx",
      ],
      [
        "outside it",
        "shared/ui/badge-preview.tsx",
        "../../../../shared/ui/*.tsx",
      ],
    ])(
      "holds a component back when only the config of a new app names its story %s",
      async (_, to, pattern) => {
        moveBadge(to, `{ stories: ["${pattern}"] }`);
        const result = await runJson();
        expect(result.exitCode).toBe(1);
        expect(badgeOf(result)).toMatchObject({ state: "unknown" });
      },
    );

    it("holds a component back when nobody can read the stories of a new app", async () => {
      moveBadge("apps/web/new/ui/badge-preview.tsx", "{ stories: list() }");
      expect(badgeOf(await runJson())).toMatchObject({
        state: "unknown",
        reasons: [expect.stringContaining("apps/web/new/.storybook/main.ts")],
      });
    });

    it("lets a story go when a new app around the old one has no story of its own", async () => {
      write("design-kit.json", "{}");
      git("rm", "--quiet", BADGE, "apps/web/src/ui/badge.tsx");
      commit("A new app at the root, and no badge");
      const result = await runJson();
      expect(storiesOf(result)).toEqual([CARD]);
      expect(result.gate?.notes.join()).toContain(". has a design-kit.json");
    });

    it("holds a removed story back when a new app takes over old files that no app had", async () => {
      git("switch", "main");
      write("extra/panel.stories.tsx", "export default {};\n");
      commit("Stories without an app");
      git("switch", "feat/card");
      git("merge", "--quiet", "--no-edit", "main");
      write("extra/design-kit.json", "{}");
      git("rm", "--quiet", BADGE);
      commit("An app for them");
      expect(badgeOf(await runJson())).toMatchObject({ state: "unknown" });
    });

    it.each(["badge.stories.tsx", "label.stories.tsx"])(
      "holds a component back that moves into a new app as %s",
      async (name) => {
        git("mv", "apps/web/src/ui/badge.tsx", "apps/web/src/badge.tsx");
        write("apps/web/new/design-kit.json", "{}");
        mkdirSync(join(root, "apps/web/new/ui"));
        git("mv", BADGE, `apps/web/new/ui/${name}`);
        commit("Move the badge into a new app");
        const result = await runJson();
        expect(result.exitCode).toBe(1);
        expect(
          result.gate?.items.find(({ story }) => story === BADGE),
        ).toMatchObject({
          state: "unknown",
          reasons: [expect.stringContaining("the new app apps/web/new has")],
        });
      },
    );

    it.each([
      ["names none", "{ stories: [] }"],
      [
        "leaves its other files out",
        '{ stories: ["../src/**/*.stories.tsx"] }',
      ],
      [
        "replaces a list with none",
        '{ ...{ stories: ["../docs/*.mdx"] }, stories: [] }',
      ],
    ])(
      "lets a component go when the config of the new app %s",
      async (_, config) => {
        write("design-kit.json", "{}");
        write(".storybook/main.ts", `export default ${config};\n`);
        write("docs/setup.mdx", "# Setup\n");
        git("rm", "--quiet", BADGE);
        commit("An app at the root, and no badge");
        expect(storiesOf(await runJson())).toEqual([CARD]);
      },
    );

    it("holds a component back that becomes a story of another type in a new app", async () => {
      write("design-kit.json", "{}");
      write(
        ".storybook/main.ts",
        'export default { stories: ["../src/**/*.story.marko"] };\n',
      );
      write("src/badge.story.marko", "<p>Badge</p>\n");
      git("rm", "--quiet", BADGE);
      commit("An app at the root, and no badge");
      expect(badgeOf(await runJson())).toMatchObject({ state: "unknown" });
    });

    it("lets a component go when the new app has no stories", async () => {
      write("apps/new/design-kit.json", "{}");
      git("rm", "-q", BADGE);
      commit("A new app, and no badge");
      expect(storiesOf(await runJson())).toEqual([CARD]);
    });

    it("lets an app move as a whole, with a note", async () => {
      git("mv", "apps/site", "apps/shop");
      commit("Move the site");
      app = root;
      const result = await runJson();
      expect(storiesOf(result)).toEqual([CARD]);
      expect(result.gate?.notes.join()).toContain(
        "apps/shop has a design-kit.json",
      );
    });

    it("takes one review for all, and writes one gate.json", async () => {
      app = root;
      await save(
        {
          ...{ story: SITE_CARD, verdict: "approved" },
          hash: await hashOf(SITE_CARD),
        },
        { story: CARD, verdict: "approved", hash: await hashOf(CARD) },
      );
      // The command makes the folder too.
      const out = join(folder, "new/trial/gate.json");
      const result = await runJson("--out", out);
      expect(result.exitCode).toBe(0);
      expect(result.created).toEqual([out]);
      const read = readGateFile(readFileSync(out, "utf8"));
      if (read.kind !== "read") throw new Error(read.error);
      expect(read.gate).toMatchObject({
        host: "local",
        repository: null,
        apps: [
          { folder: "apps/site", id: "apps--site" },
          { folder: "apps/web", id: "apps--web" },
        ],
      });
      expect(
        read.gate.items.map(({ story, app: id, state }) => [story, id, state]),
      ).toEqual([
        [SITE_CARD, "apps--site", "changed"],
        [BADGE, "apps--web", "unchanged"],
        [CARD, "apps--web", "changed"],
      ]);
    });

    it("refuses a name that is no app", async () => {
      const result = await runJson("--app", "apps/wbe");
      expect(result.exitCode).toBe(2);
      expect(result.diagnostics[0]?.message).toContain("apps/wbe");
      for (const name of ["", "..", "/apps", "apps//web"])
        expect((await runJson("--app", name)).exitCode).toBe(2);
    });

    it("says that the root has no app when none is there", async () => {
      git("switch", "main");
      for (const name of ["web", "site"])
        rmSync(join(root, "apps", name, "design-kit.json"));
      commit("No kit");
      git("switch", "--create", "feat/other");
      write("a.txt", "a");
      commit("A");
      app = root;
      expect(idsOf(await runJson())).toEqual(["gate.no-app"]);
    });
  });

  it("takes only the flags of its host", async () => {
    for (const args of [
      ["--host", "local", "--pull", "1"],
      ["--host", "local", "--head-dir", "x"],
      ["--host", "github", "--pull", "1"],
      ["--host", "github", "--add", "x"],
      [
        ...["--host", "github", "--pull", "0", "--repository", "a/b"],
        ...["--head-dir", "x", "--base-dir", "y"],
      ],
      [
        ...["--host", "github", "--pull", "1", "--repository", "a/b/c"],
        ...["--head-dir", "x", "--base-dir", "y"],
      ],
    ])
      expect(await runCli(["gate", "--json", "--cwd", app, ...args])).toBe(2);
  });

  it("says what to do when Git knows no default branch", async () => {
    git("branch", "--move", "main", "trunk");
    const result = await runJson();
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["gate.no-change"]);
    expect(result.diagnostics[0]?.fix).toContain("git remote set-head");
  });

  it("exits with another code for an error than for a review that waits", async () => {
    writeFileSync(join(folder, "file"), "");
    const result = await runJson("--out", join(folder, "file/gate.json"));
    expect(idsOf(result)).toEqual(["gate.failed"]);
    expect(result.exitCode).toBe(2);
  });

  it("needs a host that it knows", async () => {
    expect(await runCli(["gate", "--json", "--cwd", app])).toBe(2);
    expect(
      await runCli(["gate", "--json", "--host", "svn", "--cwd", app]),
    ).toBe(2);
    expect(logged).toBe("");
  });
});

describe("design-kit gate --host local --add", () => {
  const add = async (text: string) => {
    const file = join(folder, "review.md");
    writeFileSync(file, text);
    return runJson("--add", file);
  };

  it("takes the text of a comment, and says what comes next", async () => {
    const result = await add(
      '\uFEFFMy review\n\n```json\n{"designKitReview":1,"items":[]}\n```\n',
    );
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.gate).toBe(undefined);
    expect(result.nextSteps[0]).toContain("Saved the review as comment 1");
    expect(result.nextSteps[0]).toContain("gate --host local");
  });

  it.each([
    ["Looks good.", "gate.no-record", "designKitReview"],
    ['{"designKitReview":1}', "gate.record-damaged", "no list of items"],
    ['{"designKitReview":1,', "gate.record-damaged", "not valid JSON"],
    ['{"designKitReview":2}', "gate.record-version", "version 2"],
  ])("refuses %j and saves nothing", async (text, id, message) => {
    const result = await add(text);
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual([id]);
    expect(result.diagnostics[0]?.message).toContain(message);
    expect(existsSync(join(app, ".design-kit"))).toBe(false);
  });

  it("refuses a file that is not there", async () => {
    const result = await runJson("--add", join(folder, "missing.md"));
    expect(result.exitCode).toBe(2);
    expect(idsOf(result)).toEqual(["gate.file-unreadable"]);
  });
});

describe("a branch on top of another one", () => {
  it("takes the approvals from below for the same content", async () => {
    writeComponent("card", '"bg-card p-2"');
    commit("Card");
    await save({
      ...{ story: CARD, verdict: "approved", hash: await hashOf(CARD) },
    });
    git("switch", "--create", "feat/badge");
    writeComponent("badge", '"p-2"');
    commit("Badge");
    const out = join(folder, "gate.json");
    const result = await runJson("--out", out);
    const reasons = ["Ada approved it in the branch feat/card."];
    expect(result.gate).toMatchObject({
      state: "pending",
      items: [
        { story: BADGE, state: "waiting" },
        { story: CARD, state: "approved", reasons },
      ],
    });
    // The page asks only for the other one.
    const written = JSON.parse(readFileSync(out, "utf8"));
    const itemOf = (story: string) =>
      written.items.find((item: { story: string }) => item.story === story);
    expect(itemOf(CARD)).toMatchObject({
      state: "changed",
      approvedBelow: reasons,
    });
    expect(itemOf(BADGE)).not.toHaveProperty("approvedBelow");
    expect(written.notes.join()).not.toContain("approved");

    // The page names a request in the lower branch too.
    git("switch", "feat/card");
    await save({
      ...{ story: CARD, verdict: "changes", comments: [{ text: "Darker." }] },
    });
    git("switch", "feat/badge");
    await runJson("--out", out);
    const asked = JSON.parse(readFileSync(out, "utf8")).items.find(
      (item: { story: string }) => item.story === CARD,
    );
    expect(asked).toMatchObject({
      requestedBelow: ["Ada asks for a change to it in the branch feat/card."],
    });
    expect(asked).not.toHaveProperty("approvedBelow");

    writeComponent("card", '"bg-card p-3"');
    commit("Another card");
    expect((await runJson()).gate?.items).toMatchObject([
      { state: "waiting" },
      { state: "waiting" },
    ]);
  });
});

describe("a story of a type that the check cannot read", () => {
  const TAG = `${APP}/src/ui/tag.stories.marko`;
  beforeEach(() => {
    git("switch", "main");
    write(
      `${APP}/.storybook/main.ts`,
      'export default { stories: ["../src/**/*.stories.@(tsx|marko)"] };\n',
    );
    write(TAG, "<p>One</p>\n");
    commit("A story in Marko");
    git("switch", "--create", "feat/tag");
  });

  it("holds nothing back while it stays the same, and a note names it", async () => {
    write("README.md", "New\n");
    commit("Another file");
    expect(await runMarko()).toEqual({
      state: "passed",
      story: undefined,
      notes: [expect.stringContaining(TAG)],
    });
  });

  it("waits when it changes", async () => {
    write(TAG, "<p>Two</p>\n");
    commit("Edit the story");
    expect(await runMarko()).toMatchObject({
      state: "pending",
      story: {
        state: "waiting",
        reasons: ["Nobody with write access has approved this version."],
      },
      notes: [expect.stringContaining(TAG)],
    });
  });

  it("waits when another file of its package changes", async () => {
    write(`${APP}/src/lib/behind.ts`, "export const text = 1;\n");
    commit("Add a file");
    expect(await runMarko()).toMatchObject({
      state: "pending",
      story: { state: "waiting" },
    });
  });

  it("waits when it takes the place of a story that the check can read", async () => {
    git("rm", "--quiet", CARD);
    write(`${APP}/src/ui/card.stories.marko`, "<p>Card</p>\n");
    commit("Write the story of card in Marko");
    expect((await runMarko()).state).toBe("pending");
  });

  it("can go", async () => {
    git("rm", "--quiet", TAG);
    commit("Delete the story");
    expect(await runMarko()).toMatchObject({ state: "passed", notes: [] });
  });
});
