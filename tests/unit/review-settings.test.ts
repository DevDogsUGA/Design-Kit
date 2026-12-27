import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withFilesLock } from "../../src/cli/recover";
import {
  parseSettingsRequest,
  readPreviews,
  readSettings,
  readSizes,
  saveSettings,
} from "../../src/review/settings";
import { DEVICES, mergeDevices } from "../../src/review/project";
import {
  changesOf,
  countChanges,
  readThemeChoice,
  rebase,
  type Settings,
  type SettingsChanges,
} from "../../src/review/settings-form";

const TEXT = `{
  "$schema": "./node_modules/@devdogsuga/design-kit/schema.json",
  "schemaVersion": 1,
  "kitVersion": "0.4.1",
  "framework": "vite",
  // The site is dark at night.
  "colorSchemes": ["light", "dark"],
  "paths": {
    "ui": "src/ui", /* shadcn */
    "draft":   "src/draft",
    "components": "src/components",
    "routes": "src/routes",
    "hooks": "src/hooks",
    "theme": "src/app.css",
    "foundations": "src/design"
  },
  "review": {
    "breakpoints": {
      "phone": { "width": 402, "height": 874 } // the club phone
    }
  },
  "disableTelemetry": true
}
`;

let app: string;
const path = () => join(app, "design-kit.json");
const read = () => readFileSync(path(), "utf8");
const write = (file: string, text: string) => {
  mkdirSync(dirname(join(app, file)), { recursive: true });
  writeFileSync(join(app, file), text);
};
const save = (changes: SettingsChanges, version = readSettings(app).version) =>
  saveSettings(app, { version, changes });
function settingsNow(): Settings {
  const { settings } = readSettings(app);
  if (!settings) throw new Error("The file has no settings.");
  return settings;
}

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-settings-"));
  write("design-kit.json", TEXT);
  write("package.json", '{ "name": "app" }');
  write("src/app.css", "");
  for (const folder of ["ui", "draft", "components", "routes", "hooks"])
    mkdirSync(join(app, "src", folder), { recursive: true });
});
afterEach(() => rmSync(app, { recursive: true, maxRetries: 5 }));

describe("readSettings", () => {
  it("reads the file, with the default size of each other device", () => {
    const file = readSettings(app);
    expect(file.settings).toMatchObject({
      colorSchemes: ["light", "dark"],
      paths: { ui: "src/ui", theme: "src/app.css" },
      sizes: { phone: { width: 402, height: 874 } },
      disableTelemetry: true,
      packageManager: null,
      exclude: [],
    });
    expect(file.settings?.sizes.desktop.width).toBeGreaterThan(1000);
    expect(file.problems).toEqual([]);
    expect(file.missing).toEqual(["foundations"]);
    expect(file.written).toMatchObject({
      ...{ kitVersion: "0.4.1", framework: "vite" },
    });
  });

  it("puts each error of the config reader at its field", () => {
    write(
      "design-kit.json",
      TEXT.replace('"src/ui"', "7").replace("402", "10"),
    );
    const file = readSettings(app);
    expect(file.settings?.paths.ui).toBe("");
    expect(file.problems.map(({ field }) => field).sort()).toEqual([
      "paths.ui",
      "review.breakpoints.phone.width",
    ]);
  });

  it("has no settings for a broken or a missing file", () => {
    write("design-kit.json", "{ nothing");
    expect(readSettings(app)).toMatchObject({ settings: null });
    expect(readSettings(app).problems).not.toEqual([]);
    rmSync(path());
    expect(readSettings(app)).toMatchObject({ settings: null });
    expect(readSettings(app).problems).not.toEqual([]);
  });

  it("finds the package manager of the lockfile", () => {
    expect(readSettings(app).detectedPackageManager).toBeNull();
    write("yarn.lock", "");
    expect(readSettings(app).detectedPackageManager).toBe("yarn");
  });
});

describe("saveSettings", () => {
  it("changes only the edited keys", async () => {
    const answer = await save({
      paths: { draft: "src/drafts" },
      disableTelemetry: false,
      packageManager: "pnpm",
    });
    expect(answer.kind).toBe("saved");
    expect(read()).toBe(
      TEXT.replace('"src/draft"', '"src/drafts"').replace(
        '"disableTelemetry": true',
        '"disableTelemetry": false,\n  "packageManager": "pnpm"',
      ),
    );
    await save({ packageManager: null });
    expect(read()).not.toContain("packageManager");
  });

  it("does not write the file for a value that it has", async () => {
    expect((await save({ disableTelemetry: true })).kind).toBe("saved");
    expect(read()).toBe(TEXT);
  });

  it("removes a default size and the objects that this empties", async () => {
    const { desktop, phone } = DEVICES;
    write("design-kit.json", TEXT.replace(" // the club phone", ""));
    await save({ sizes: { desktop, phone } });
    expect(read()).not.toContain("review");
    expect(settingsNow().sizes.phone).toEqual({ width: 375, height: 812 });
  });

  it("keeps the example paths of the pages", async () => {
    const { desktop, phone } = DEVICES;
    const pages = '"pages": { "/events/$id": "/events/42" } // a real event';
    write(
      "design-kit.json",
      TEXT.replace(" // the club phone\n    }", `\n    },\n    ${pages}`),
    );
    await save({
      sizes: { phone, tablet: { width: 800, height: 1100 } },
      disableTelemetry: false,
    });
    expect(read()).toContain(pages);
    await save({ sizes: { desktop, phone, tablet: DEVICES.tablet } });
    expect(read()).toContain(pages);
    expect(read()).not.toContain("breakpoints");
    expect(readSettings(app).problems).toEqual([]);
  });

  it("keeps whether authors can approve, which the window does not show", async () => {
    const { desktop, phone, tablet } = DEVICES;
    const key = '"authorCanApprove": true // one maintainer';
    write(
      "design-kit.json",
      TEXT.replace(" // the club phone\n    }", `\n    },\n    ${key}`),
    );
    await save({ sizes: { desktop, phone, tablet }, disableTelemetry: false });
    expect(read()).toContain(key);
    expect(read()).not.toContain("breakpoints");
    expect(readSettings(app).problems).toEqual([]);
  });

  it.each([
    ["in it", '{ "width": 375, /* the small phone */ "height": 850 }'],
    ["behind it", '{ "width": 375, "height": 850 } // the small phone'],
  ])("keeps a default size with a comment %s", async (_, size) => {
    const [before, after] = TEXT.split(
      '{ "width": 402, "height": 874 } // the club phone',
    );
    write("design-kit.json", `${before}${size}${after}`);
    await save({ sizes: { phone: { width: 375, height: 812 } } });
    expect(DEVICES.phone).toMatchObject({ width: 375, height: 812 });
    expect(read()).toBe(`${before}${size.replace("850", "812")}${after}`);
  });

  it("keeps the comment behind a package manager that it removes", async () => {
    const manager = '"packageManager": "yarn", // The lockfile counts on CI.';
    const flag = '"disableTelemetry": true';
    write("design-kit.json", TEXT.replace(flag, `${manager}\n  ${flag}`));
    await save({ packageManager: null });
    expect(read()).toBe(
      TEXT.replace(flag, `// The lockfile counts on CI.\n  ${flag}`),
    );
  });

  it.each([
    ['"packageManager": /* yarn on CI */ "yarn",', "/* yarn on CI */"],
    ['"packageManager": // yarn on CI\n    "yarn",', "// yarn on CI"],
  ])("keeps the comment in %s", async (manager, comment) => {
    const flag = '"disableTelemetry": true';
    write("design-kit.json", TEXT.replace(flag, `${manager}\n  ${flag}`));
    await save({ packageManager: null });
    expect(read()).toBe(TEXT.replace(flag, `${comment}\n  ${flag}`));
  });

  it("changes the last of two equal keys, which the kit reads", async () => {
    const flag = '"disableTelemetry": true';
    write("design-kit.json", TEXT.replace(flag, `${flag},\n  ${flag}`));
    await save({ disableTelemetry: false });
    expect(settingsNow().disableTelemetry).toBe(false);
  });

  it("adds a size to the ones that are there", async () => {
    await save({ sizes: { tablet: { width: 800, height: 1100 } } });
    expect(read()).toContain(
      '"phone": { "width": 402, "height": 874 }, // the club phone\n      "tablet": {',
    );
    expect(settingsNow().sizes.tablet).toEqual({ width: 800, height: 1100 });
  });

  it("keeps the comments of the color schemes", async () => {
    await save({ colorSchemes: ["dark"] });
    expect(read()).toBe(TEXT.replace('["light", "dark"]', '["dark"]'));
    write(
      "design-kit.json",
      TEXT.replace('["light", "dark"]', '[\n    "light" // day\n  ]'),
    );
    await save({ colorSchemes: ["light", "dark"] });
    expect(read()).toContain('[\n    "light", // day\n    "dark"\n  ]');
    await save({ colorSchemes: ["dark"] });
    expect(read()).toContain('[\n    // day\n    "dark"\n  ]');
  });

  it("refuses an invalid value and names its field", async () => {
    const answer = await save({
      paths: { ui: "../other" },
      sizes: { phone: { width: null, height: 5 } },
      colorSchemes: [],
    });
    expect(answer).toMatchObject({ kind: "invalid" });
    const fields =
      answer.kind === "invalid"
        ? answer.problems.map(({ field }) => field)
        : [];
    expect(fields).toEqual(
      expect.arrayContaining([
        "colorSchemes",
        "paths.ui",
        "review.breakpoints.phone.width",
        "review.breakpoints.phone.height",
      ]),
    );
    expect(read()).toBe(TEXT);
  });

  it("does not overwrite a file that changed since the window read it", async () => {
    const { version } = readSettings(app);
    const other = TEXT.replace("src/hooks", "src/use");
    write("design-kit.json", other);
    const answer = await save({ disableTelemetry: false }, version);
    expect(answer).toMatchObject({
      kind: "changed",
      file: { settings: { paths: { hooks: "src/use" } } },
    });
    expect(read()).toBe(other);
  });

  it("reports a file that someone deleted, and creates nothing", async () => {
    const { version } = readSettings(app);
    rmSync(path());
    expect(await save({ disableTelemetry: false }, version)).toMatchObject({
      kind: "changed",
      file: { settings: null },
    });
    expect(existsSync(path())).toBe(false);
  });

  it("refuses while another command changes the files", async () => {
    await withFilesLock(app, "promote", async () => {
      const answer = await save({ disableTelemetry: false });
      expect(answer).toMatchObject({ kind: "refused" });
      expect(answer.kind === "refused" && answer.error).toContain(
        '"design-kit promote" is changing the files',
      );
    });
    expect(read()).toBe(TEXT);
    expect((await save({ disableTelemetry: false })).kind).toBe("saved");
  });

  it("names the command that writes the generated files again", async () => {
    write("pnpm-lock.yaml", "");
    expect(await save({ disableTelemetry: false })).toMatchObject({
      kind: "saved",
      update: { command: expect.stringMatching(/^pnpm .*design-kit update$/) },
    });
    expect(
      await save({ sizes: { phone: { width: 410, height: 900 } } }),
    ).toMatchObject({ kind: "saved", update: null });
  });
});

describe("a path that leads nowhere", () => {
  const listed = TEXT.replace(
    '"disableTelemetry": true',
    '"storyCoverage": { "exclude": ["src/ui/card.tsx"] }',
  );
  const unthemed = TEXT.replace('  "colorSchemes": ["light", "dark"],\n', "");

  it.each([
    ["a missing folder", listed, { ui: "src/gone" }, "ui"],
    ["a file in place of a folder", listed, { ui: "src/app.css" }, null],
    ["a missing theme file", unthemed, { theme: "src/gone.css" }, "theme"],
  ])("can be saved, opened and repaired: %s", async (_, text, paths, gone) => {
    write("design-kit.json", text);
    const before = settingsNow().paths;
    const answer = await save({ paths });
    expect(answer.kind).toBe("saved");
    const file = readSettings(app);
    expect(answer.kind === "saved" && answer.file).toEqual(file);
    expect(file.settings?.paths).toEqual({ ...before, ...paths });
    if (gone) expect(file.missing).toContain(gone);
    const back = { ui: before.ui, theme: before.theme };
    expect((await save({ paths: back })).kind).toBe("saved");
    expect(read()).toBe(text);
  });

  it("names the side of a size that the file leaves out", () => {
    write("design-kit.json", TEXT.replace(', "height": 874', ""));
    const { settings, problems } = readSettings(app);
    expect(settings?.sizes.phone).toEqual({ width: 402, height: null });
    expect(problems.map(({ field }) => field)).toEqual([
      "review.breakpoints.phone.height",
    ]);
  });
});

describe("the components that are not approved yet", () => {
  const list = (...files: string[]) =>
    TEXT.replace(
      '"disableTelemetry": true',
      `"storyCoverage": { "exclude": ${JSON.stringify(files)} }`,
    );

  it("leave the list only when they no longer belong in it", async () => {
    write("src/ui/card.tsx", "export const Card = () => null;\n");
    write("design-kit.json", list("src/ui/card.tsx", "src/ui/gone.tsx"));
    const { stale, settings } = readSettings(app);
    expect(settings?.exclude).toEqual(["src/ui/card.tsx", "src/ui/gone.tsx"]);
    expect(stale.map((entry) => entry.path)).toEqual(["src/ui/gone.tsx"]);

    await save({ removed: ["src/ui/card.tsx", "src/ui/gone.tsx"] });
    expect(settingsNow().exclude).toEqual(["src/ui/card.tsx"]);
  });

  it.each(["// replace it", "/* replace it */"])(
    "leave the list without their comment %s",
    async (comment) => {
      const flag = '"disableTelemetry": true';
      const text = (entry: string) =>
        TEXT.replace(
          flag,
          `"storyCoverage": {\n    "exclude": [\n      ${entry}\n    ]\n  }`,
        );
      write("design-kit.json", text(`"src/ui/gone.tsx", ${comment}`));
      await save({ removed: ["src/ui/gone.tsx"] });
      expect(read()).toBe(text(comment));
    },
  );
});

describe("parseSettingsRequest", () => {
  const parse = (changes: unknown) =>
    parseSettingsRequest({ version: "1", changes }).ok;

  it("accepts the known settings only", () => {
    expect(parse({})).toBe(true);
    expect(parse({ packageManager: null, removed: ["a"] })).toBe(true);
    expect(parse({ colorSchemes: null })).toBe(true);
    expect(parse({ sizes: { phone: { width: 1, height: null } } })).toBe(true);
    expect(parse({ kitVersion: "9" })).toBe(false);
    expect(parse({ paths: { other: "a" } })).toBe(false);
    expect(parse({ paths: { ui: 1 } })).toBe(false);
    expect(parse({ sizes: { watch: { width: 1, height: 1 } } })).toBe(false);
    expect(parse({ packageManager: "cargo" })).toBe(false);
    expect(parse({ colorSchemes: ["blue"] })).toBe(false);
    expect(parseSettingsRequest({ changes: {} }).ok).toBe(false);
    expect(parseSettingsRequest(null).ok).toBe(false);
  });
});

describe("the edits in the window", () => {
  it("keep an undo that the person made while the save ran", async () => {
    const without = TEXT.replace(/ {2}\/\/ The site.*\n.*\n/, "");
    write("design-kit.json", without);
    const from = settingsNow();
    expect(from.colorSchemes).toBeNull();
    const sent: Settings = { ...from, colorSchemes: ["light"] };
    await save(changesOf(from, sent));
    const next = settingsNow();
    expect(next.colorSchemes).toEqual(["light"]);
    // The person unchecked Light before the reply came.
    const rest = changesOf(next, rebase(sent, from, next));
    expect(rest).toEqual({ colorSchemes: null });
    await save(rest);
    expect(read()).toBe(without);
  });

  it("are only what differs from the file", () => {
    const from = settingsNow();
    expect(changesOf(from, structuredClone(from))).toEqual({});
    const to = structuredClone(from);
    to.paths.ui = "src/kit";
    to.sizes.phone.width = 500;
    to.packageManager = "bun";
    const changes = changesOf(from, to);
    expect(changes).toEqual({
      paths: { ui: "src/kit" },
      sizes: { phone: { width: 500, height: 874 } },
      packageManager: "bun",
    });
    expect(countChanges(changes)).toBe(3);
  });

  it("stay on top of a file that changed", () => {
    const from = settingsNow();
    const to = structuredClone(from);
    to.paths.ui = "src/kit";
    to.sizes.phone.width = 500;
    const now = structuredClone(from);
    now.paths.hooks = "src/use";
    now.sizes.phone.height = 700;
    now.disableTelemetry = false;
    expect(rebase(from, to, now)).toMatchObject({
      paths: { ui: "src/kit", hooks: "src/use" },
      sizes: { phone: { width: 500, height: 700 } },
      disableTelemetry: false,
    });
  });
});

describe("the theme of the studio", () => {
  it("keeps the choice of a browser from before the menu", () => {
    expect(readThemeChoice(undefined, undefined)).toBe("system");
    expect(readThemeChoice(undefined, true)).toBe("dark");
    expect(readThemeChoice(undefined, false)).toBe("light");
    expect(readThemeChoice("system", true)).toBe("system");
    expect(readThemeChoice("blue", "yes")).toBe("system");
  });
});

describe("readPreviews", () => {
  it("has the color schemes only when the query names them", () => {
    const config = {
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      paths: settingsNow().paths,
    } as const;
    const ask = (schemes: Record<string, string>) =>
      readPreviews(
        config,
        new URLSearchParams({
          ...{ desktop: "1280x800", tablet: "768x1024", phone: "375x812" },
          ...schemes,
        }),
      );
    expect(ask({})).toEqual({ devices: mergeDevices() });
    expect(ask({ schemes: "light,dark" })).toEqual({
      devices: mergeDevices(),
      colorSchemes: ["light", "dark"],
    });
    expect(ask({ schemes: "" })).toBeNull();
    expect(ask({ schemes: "blue" })).toBeNull();
  });
});

describe("readSizes", () => {
  it("accepts only sizes that design-kit.json can have", () => {
    const config = {
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      paths: settingsNow().paths,
    } as const;
    const ask = (phone: string) =>
      readSizes(
        config,
        new URLSearchParams({
          ...{ desktop: "1280x800", tablet: "768x1024", phone },
        }),
      );
    expect(ask("402x874")?.phone).toEqual({ width: 402, height: 874 });
    expect(ask("10x874")).toBeNull();
    expect(ask("402")).toBeNull();
  });
});
