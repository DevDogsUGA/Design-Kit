import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type * as EslintModule from "eslint";
import type { Linter } from "eslint";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DesignKitConfigError,
  type DesignKitPaths,
} from "../../src/core/config";
import designKit, {
  DEFAULT_ARBITRARY_VALUES_ALLOW,
  type DesignKitEslintOptions,
  designKit as namedDesignKit,
} from "../../src/eslint/index";

// Projects live inside the repository so that the Tailwind-aware plugins can
// resolve `tailwindcss` from their rootDir.
const FIXTURES = join(import.meta.dirname, "fixtures");

const DEFAULT_PATHS: DesignKitPaths = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  hooks: "src/hooks",
  theme: "src/styles/app.css",
  foundations: "src/design",
};

const projects: string[] = [];

// @shadcn/lint prints each configuration warning once per process, so this
// records from before the first lint run.
const warnings: string[] = [];

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation((...args) => {
    warnings.push(args.join(" "));
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const project of projects) {
    rmSync(project, { recursive: true, force: true });
  }
  try {
    rmdirSync(FIXTURES);
  } catch {
    // Not empty, so something else is using it.
  }
});

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function createProject(
  files: Record<string, string> = {},
  { paths = DEFAULT_PATHS, componentsJson = true } = {},
): string {
  mkdirSync(FIXTURES, { recursive: true });
  const root = mkdtempSync(join(FIXTURES, "project-"));
  projects.push(root);
  const uiAlias = `@/${paths.ui.replace(/^src\//, "")}`;
  write(root, {
    "design-kit.json": json({
      schemaVersion: 1,
      kitVersion: "0.1.0",
      framework: "vite",
      paths,
    }),
    ...(componentsJson
      ? {
          "components.json": json({
            style: "radix-nova",
            tsx: true,
            tailwind: { css: paths.theme },
            aliases: {
              components: "@/components",
              ui: uiAlias,
              utils: "@/lib/utils",
              lib: "@/lib",
              hooks: "@/hooks",
            },
          }),
        }
      : {}),
    "tsconfig.json": json({
      compilerOptions: { jsx: "react-jsx", paths: { "@/*": ["./src/*"] } },
      include: ["src"],
    }),
    "package.json": json({ name: "fixture", type: "module" }),
    [paths.theme]:
      '@import "tailwindcss";\n\n@theme {\n  --color-brand: #123456;\n}\n',
    [`${paths.ui}/button.tsx`]: `import { cn } from "cn";

export function Button({ className, ...props }: React.ComponentProps<"button">) {
  return <button className={cn("rounded-md px-4 py-2", className)} {...props} />;
}
`,
    ...files,
  });
  return root;
}

interface Report {
  file: string;
  line: number;
  rule: string;
  severity: "error" | "warn";
  message: string;
}

type EslintPackage = "eslint" | "eslint-v9" | "eslint-v9-minimum";

async function lint(
  root: string,
  options: Partial<DesignKitEslintOptions> = {},
  eslintPackage: EslintPackage = "eslint",
): Promise<Report[]> {
  const { ESLint } = (await import(eslintPackage)) as typeof EslintModule;
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: designKit({ rootDir: root, ...options }),
  });
  const results = await eslint.lintFiles(["src/**/*.{ts,tsx}"]);
  return results.flatMap((result) =>
    result.messages.map((message) => ({
      file: relative(root, result.filePath).replaceAll("\\", "/"),
      line: message.line,
      rule: message.ruleId ?? `fatal: ${message.message}`,
      severity: message.severity === 2 ? "error" : "warn",
      message: message.message,
    })),
  );
}

/** One line per report, sorted, so that a failure shows the whole difference. */
function summarize(reports: Report[]): string[] {
  return reports
    .map((r) => `${r.file}:${r.line} ${r.severity} ${r.rule}`)
    .sort();
}

type Layer = "ui-draft" | "ui" | "components" | "routes" | "app";

const LAYER_FOLDERS: Record<Layer, string> = {
  "ui-draft": "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  app: "src/lib",
};
const LAYERS = Object.keys(LAYER_FOLDERS) as Layer[];

/** The denials in section 4 of the specification. */
const DENIED: Record<Layer, Layer[]> = {
  "ui-draft": ["components", "routes"],
  ui: ["ui-draft", "components", "routes"],
  components: ["ui-draft", "routes"],
  routes: ["ui-draft"],
  app: ["ui-draft"],
};

/** Static, type-only, `export from`, and dynamic imports, one per line. */
function imports(specifier: string): string {
  return [
    `import { target } from "${specifier}";`,
    `import type { Target } from "${specifier}";`,
    `export { target as again } from "${specifier}";`,
    `export const Load = () => import("${specifier}");`,
    "",
  ].join("\n");
}

const STORY_EXPORTS = "export default {};\nexport const Default = {};\n";

function layerProject() {
  const files: Record<string, string> = {};
  const expected: string[] = [];
  const deny = (file: string, lines: number[]) => {
    for (const line of lines) {
      expected.push(`${file}:${line} error boundaries/dependencies`);
    }
  };

  for (const to of LAYERS) {
    files[`${LAYER_FOLDERS[to]}/target.tsx`] =
      "export const target = 1;\nexport type Target = number;\n";
  }
  for (const from of LAYERS) {
    for (const to of LAYERS) {
      const alias = `@/${LAYER_FOLDERS[to].slice("src/".length)}/target`;
      const file = `${LAYER_FOLDERS[from]}/to-${to}.tsx`;
      files[file] = imports(alias);
      const story = `${LAYER_FOLDERS[from]}/to-${to}.stories.tsx`;
      files[story] = imports(alias) + STORY_EXPORTS;
      if (DENIED[from].includes(to)) deny(file, [1, 2, 3, 4]);
    }
  }
  // Files that sit directly in src belong to `app`.
  files["src/main.tsx"] = imports("./components/ui-draft/target");
  deny("src/main.tsx", [1, 2, 3, 4]);

  return { root: createProject(files), expected: expected.sort() };
}

describe.each<EslintPackage>(["eslint", "eslint-v9", "eslint-v9-minimum"])(
  "import layers on %s",
  (eslintPackage) => {
    let root: string;
    let expected: string[];
    let reports: Report[];

    beforeAll(async () => {
      ({ root, expected } = layerProject());
      reports = await lint(root, {}, eslintPackage);
    }, 60_000);

    it("reports every denied import and nothing else", () => {
      expect(expected).toHaveLength(4 * 10);
      expect(summarize(reports)).toEqual(expected);
    });
  },
);

describe("draft import message", () => {
  it("names the draft file and the promote command", async () => {
    const root = createProject({
      "src/components/ui-draft/date-picker.tsx": "export const target = 1;\n",
      "src/components/ui-draft/date-picker.stories.tsx": STORY_EXPORTS,
      "src/routes/component.tsx":
        'import "@/components/ui-draft/date-picker";\n',
      "src/routes/story.tsx":
        'import "@/components/ui-draft/date-picker.stories";\n',
    });

    const reports = await lint(root);

    expect(reports.map((r) => [r.file, r.message]).sort()).toEqual([
      [
        "src/routes/component.tsx",
        'src/components/ui-draft/date-picker.tsx is unreviewed. Ask for a review, then run "npx --no design-kit promote date-picker".',
      ],
      [
        "src/routes/story.tsx",
        'src/components/ui-draft/date-picker.stories.tsx is unreviewed. Ask for a review, then run "npx --no design-kit promote date-picker".',
      ],
    ]);
  });
});

/** Each line breaks one style rule. */
const STYLE_SOURCE = `import { Button } from "@/components/ui/button";

export const Restyle = () => <Button className="p-4" />;
export const RawColor = () => <div className="bg-red-500" />;
export const Arbitrary = () => <div className="p-[13px]" />;
export const Unknown = () => <div className="not-a-class" />;
export const Inline = () => <div style={{ marginTop: 4 }} />;
export const Dynamic = (p: { tone: string }) => <Button className={p.tone} />;
export const Conflict = () => <div className="p-2 p-4" />;
export const Layout = () => <Button className="mt-4" />;
`;

const RULE_LINES = {
  restyle: [3, "shadcn/no-restyle"],
  rawColor: [4, "shadcn/no-raw-colors"],
  arbitrary: [5, "shadcn/no-arbitrary-values"],
  unknown: [6, "shadcn/no-unknown-classes"],
  inline: [7, "shadcn/no-inline-styles"],
  dynamic: [8, "shadcn/require-static-classes"],
  conflict: [9, "better-tailwindcss/no-conflicting-classes"],
} as const;

type Severities = Partial<Record<keyof typeof RULE_LINES, "error" | "warn">>;

const PAGE: Severities = {
  restyle: "error",
  rawColor: "error",
  arbitrary: "error",
  unknown: "error",
  inline: "warn",
  dynamic: "warn",
  conflict: "error",
};
const UI: Severities = {
  rawColor: "error",
  unknown: "error",
  conflict: "error",
};
const DRAFT: Severities = {
  rawColor: "warn",
  unknown: "warn",
  conflict: "error",
};

function expectedStyles(file: string, severities: Severities): string[] {
  return Object.entries(severities).flatMap(([name, severity]) => {
    const [line, rule] = RULE_LINES[name as keyof typeof RULE_LINES];
    // Both conflicting classes are reported.
    const report = `${file}:${line} ${severity} ${rule}`;
    return name === "conflict" ? [report, report] : [report];
  });
}

describe("style rules by folder", () => {
  const folders: [file: string, severities: Severities][] = [
    ["src/routes/page.tsx", PAGE],
    ["src/components/panel.tsx", PAGE],
    ["src/main.tsx", PAGE],
    ["src/components/ui/styled.tsx", UI],
    ["src/components/ui-draft/styled.tsx", DRAFT],
  ];
  // A story keeps its folder's rules, except that it may restyle.
  const stories: [file: string, severities: Severities][] = folders.map(
    ([file, severities]) => [
      file.replace(/\.tsx$/, ".stories.tsx"),
      { ...severities, restyle: undefined },
    ],
  );
  let reports: Report[];

  beforeAll(async () => {
    const root = createProject(
      Object.fromEntries(
        [...folders, ...stories].map(([file]) => [
          file,
          file.endsWith(".stories.tsx")
            ? STYLE_SOURCE + STORY_EXPORTS
            : STYLE_SOURCE,
        ]),
      ),
    );
    reports = await lint(root);
  }, 60_000);

  it.each([...folders, ...stories])("%s", (file, severities) => {
    const defined = Object.fromEntries(
      Object.entries(severities).filter(([, severity]) => severity),
    ) as Severities;

    expect(summarize(reports.filter((r) => r.file === file))).toEqual(
      expectedStyles(file, defined).sort(),
    );
  });
});

describe("options", () => {
  const restyle = `import { Button } from "@/components/ui/button";

export const Spacing = () => <Button className="p-4" />;
`;

  it("lets restyleAllow widen the classes a caller may pass", async () => {
    const root = createProject({ "src/routes/page.tsx": restyle });

    expect(summarize(await lint(root))).toEqual([
      "src/routes/page.tsx:3 error shadcn/no-restyle",
    ]);
    expect(await lint(root, { restyleAllow: ["layout", "spacing"] })).toEqual(
      [],
    );
  });

  it("passes restyleContracts to shadcn/no-restyle", async () => {
    const root = createProject({ "src/routes/page.tsx": restyle });

    expect(
      await lint(root, {
        restyleContracts: [{ pattern: "^Button$", allow: ["p-*"] }],
      }),
    ).toEqual([]);
  });

  it("applies the layers and overrides to paths from design-kit.json", async () => {
    // The DevDogs layout.
    const paths = { ...DEFAULT_PATHS, ui: "src/ui", routes: "src/app" };
    const root = createProject(
      {
        "src/components/ui-draft/chip.tsx":
          'export const Chip = () => <div className="p-[13px]" />;\n',
        "src/ui/uses-route.tsx": 'import "@/app/page";\n',
        "src/app/page.tsx": 'import "@/components/ui-draft/chip";\n',
        "src/ui/arbitrary.tsx":
          'export const A = () => <div className="p-[13px]" />;\n',
      },
      { paths },
    );

    expect(summarize(await lint(root))).toEqual([
      "src/app/page.tsx:1 error boundaries/dependencies",
      "src/ui/uses-route.tsx:1 error boundaries/dependencies",
    ]);
  });

  it("lets options.paths override design-kit.json", async () => {
    const root = createProject({
      "src/wip/chip.tsx":
        'export const Chip = () => <div className="p-[13px]" />;\n',
      "src/routes/page.tsx": 'import "@/wip/chip";\n',
    });

    expect(summarize(await lint(root))).toEqual([
      "src/wip/chip.tsx:1 error shadcn/no-arbitrary-values",
    ]);
    expect(
      summarize(await lint(root, { paths: { draft: "./src/wip/" } })),
    ).toEqual(["src/routes/page.tsx:1 error boundaries/dependencies"]);
  });

  // The layout of the Vite React template.
  it("resolves aliases that only a referenced tsconfig declares", async () => {
    const root = createProject({
      "src/components/ui-draft/chip.tsx": "export const chip = 1;\n",
      "src/routes/page.tsx": 'import "@/components/ui-draft/chip";\n',
    });
    write(root, {
      "tsconfig.json": json({
        files: [],
        references: [{ path: "./tsconfig.app.json" }],
      }),
      "tsconfig.app.json": json({
        compilerOptions: {
          composite: true,
          jsx: "react-jsx",
          paths: { "@/*": ["./src/*"] },
        },
        include: ["src"],
      }),
    });

    expect(summarize(await lint(root))).toEqual([
      "src/routes/page.tsx:1 error boundaries/dependencies",
    ]);
  });

  it("works without components.json", async () => {
    const root = createProject(
      { "src/routes/page.tsx": 'import "@/components/ui/button";\n' },
      { componentsJson: false },
    );

    expect(await lint(root)).toEqual([]);
  });

  it("adds eslint-plugin-storybook unless storybook is false", async () => {
    const root = createProject({
      "src/components/ui/button.stories.tsx": "export const Default = {};\n",
    });

    expect(summarize(await lint(root))).toEqual([
      "src/components/ui/button.stories.tsx:1 error storybook/default-exports",
    ]);
    expect(await lint(root, { storybook: false })).toEqual([]);
  });
});

/** Layout values that Tailwind CSS v4 can only express in brackets. */
const ALLOWED_VALUES = [
  // Tracks and aspect ratio
  ...["grid-cols-[13rem_1fr]", "sm:grid-cols-[13rem_1fr]"],
  "lg:grid-cols-[15.5rem_minmax(0,1fr)]",
  "grid-cols-[repeat(auto-fit,minmax(16rem,1fr))]",
  ...["grid-rows-[auto_1fr_auto]", "auto-cols-[minmax(0,2fr)]"],
  ...["auto-rows-[minmax(6rem,auto)]", "aspect-[16/10]", "md:aspect-[4/3]"],
  // Sizing, with every utility and then every value form
  ...["w-[15%]", "min-w-[15%]", "max-w-[15%]", "h-[15%]", "min-h-[15%]"],
  ...["max-h-[15%]", "size-[15%]", "basis-[15%]"],
  ...["max-w-[60ch]", "w-[calc(100%-2rem)]", "w-[clamp(10rem,50%,30rem)]"],
  ...["w-[min(100%,40rem)]", "w-[max(50%,20rem)]"],
  ...["w-[90vw]", "h-[90vh]", "w-[90vi]", "h-[90vb]"],
  ...["w-[90dvw]", "h-[90dvh]", "w-[90svw]", "h-[90svh]"],
  ...["w-[90lvw]", "h-[90lvh]"],
  ...["w-[50cqw]", "h-[50cqh]", "w-[50cqi]", "h-[50cqb]"],
  ...["lg:min-h-[calc(100dvh-91px)]", "!w-[15%]", "w-[15%]!"],
  // Position and translate
  ...["inset-[5%]", "inset-x-[5%]", "inset-y-[5%]", "top-[5%]", "right-[5%]"],
  ...["bottom-[5%]", "left-[5%]", "start-[5%]", "end-[5%]"],
  ...["translate-x-[5%]", "translate-y-[5%]"],
  ...["-inset-[5%]", "-inset-x-[5%]", "-inset-y-[5%]", "-top-[5%]"],
  ...["-right-[5%]", "-bottom-[5%]", "-left-[5%]", "-start-[5%]"],
  ...["-end-[5%]", "-translate-x-[5%]", "-translate-y-[200%]"],
  ...["top-[calc(100%+4px)]", "left-[clamp(1rem,5vw,4rem)]"],
  ...["lg:-translate-y-[200%]", "hover:focus:-top-[calc(100%+4px)]"],
  // Fluid spacing
  ...["p-[5%]", "px-[5%]", "py-[5%]", "pt-[5%]", "pr-[5%]", "pb-[5%]"],
  ...["pl-[5%]", "ps-[5%]", "pe-[5%]"],
  ...["m-[5%]", "mx-[5%]", "my-[5%]", "mt-[5%]", "mr-[5%]", "mb-[5%]"],
  ...["ml-[5%]", "ms-[5%]", "me-[5%]"],
  ...["-m-[5%]", "-mx-[5%]", "-my-[5%]", "-mt-[5%]", "-mr-[5%]", "-mb-[5%]"],
  ...["-ml-[5%]", "-ms-[5%]", "-me-[5%]"],
  ...["gap-[5%]", "gap-x-[5%]", "gap-y-[5%]"],
  ...["py-[clamp(3rem,6vw,5.375rem)]", "md:px-[calc(50%-20rem)]"],
];

/** Values that belong on a Tailwind scale or in the theme. */
const REJECTED_VALUES = [
  // Fixed lengths
  ...["w-[400px]", "h-[120px]", "p-[13px]", "gap-[18px]", "max-w-[640px]"],
  ...["px-[1.5rem]", "m-[24px]", "size-[18px]", "basis-[200px]"],
  ...["top-[10px]", "translate-x-[10px]", "-mt-[13px]", "-translate-y-[2rem]"],
  ...["sm:w-[400px]", "hover:lg:p-[13px]", "!w-[400px]", "w-[400px]!"],
  // Value forms that only the sizing utilities may use
  ...["p-[5vw]", "top-[10vh]", "gap-[min(1rem,2vw)]", "mx-[2ch]"],
  // Colors and gradients
  ...["bg-[#123456]", "text-[#fff]", "border-[rgb(0,0,0)]"],
  ...["bg-[hsl(0_0%_50%)]", "bg-[oklch(50%_0.2_240)]"],
  "bg-[repeating-linear-gradient(125deg,red,blue)]",
  // Typography
  ...["text-[15px]", "text-[clamp(1rem,2vw,2rem)]", "text-[90%]"],
  ...["font-[450]", "leading-[1.4]", "tracking-[0.02em]"],
  "underline-offset-[6px]",
  // Shape, effects, and motion
  ...["rounded-[5px]", "rounded-[50%]", "rounded-[calc(1rem-2px)]"],
  ...["opacity-[50%]", "shadow-[0_2px_4px_black]", "duration-[250ms]"],
  // An arbitrary property
  "[width:50%]",
];

const VALUES_FILE = "src/routes/values.tsx";

/** One element per line, so that a report's line names its class. */
function valuesProject(classes: string[]): string {
  return createProject({
    [VALUES_FILE]: classes
      .map(
        (name, i) => `export const V${i} = () => <i className="${name}" />;\n`,
      )
      .join(""),
  });
}

/** The rules that report each class, for classes with at least one report. */
async function reportedValues(
  classes: string[],
  options?: Partial<DesignKitEslintOptions>,
  eslintPackage?: EslintPackage,
): Promise<[className: string, rule: string][]> {
  const reports = await lint(valuesProject(classes), options, eslintPackage);
  return reports.map((r) => [classes[r.line - 1]!, r.rule]);
}

const rejected = (classes: string[]) =>
  classes.map((name) => [name, "shadcn/no-arbitrary-values"]);

describe.each<EslintPackage>(["eslint", "eslint-v9", "eslint-v9-minimum"])(
  "arbitrary values on %s",
  (eslintPackage) => {
    it("accepts layout values and rejects the rest", async () => {
      expect(
        await reportedValues(
          [...ALLOWED_VALUES, ...REJECTED_VALUES],
          {},
          eslintPackage,
        ),
      ).toEqual(rejected(REJECTED_VALUES));
    }, 60_000);
  },
);

describe("arbitraryValuesAllow", () => {
  it("rejects every arbitrary value when the list is empty", async () => {
    expect(
      await reportedValues(ALLOWED_VALUES, { arbitraryValuesAllow: [] }),
    ).toEqual(rejected(ALLOWED_VALUES));
  });

  it("replaces the default with a custom list", async () => {
    expect(
      await reportedValues(["tracking-[0.02em]", "w-[15%]", "p-[13px]"], {
        arbitraryValuesAllow: ["tracking-[*em]"],
      }),
    ).toEqual(rejected(["w-[15%]", "p-[13px]"]));
  });

  // The example in README.md.
  it("extends the default when the caller spreads it", async () => {
    expect(
      await reportedValues(
        ["scroll-mt-[calc(4rem+1px)]", "scroll-mt-[13px]", "w-[15%]"],
        {
          arbitraryValuesAllow: [
            ...DEFAULT_ARBITRARY_VALUES_ALLOW,
            "scroll-mt-[calc(*)]",
          ],
        },
      ),
    ).toEqual(rejected(["scroll-mt-[13px]"]));
  });

  // An entry cannot inspect what `*` matched. README.md states this limit.
  it("accepts a fixed length inside a function or beside a percentage", async () => {
    expect(
      await reportedValues([
        ...["w-[calc(400px)]", "p-[13px_5%]", "m-[24px_5%]"],
        ...["gap-[18px_5%]", "inset-[10px_5%]"],
      ]),
    ).toEqual([]);
  });

  it("has no duplicate entries in the default", () => {
    expect(new Set(DEFAULT_ARBITRARY_VALUES_ALLOW).size).toBe(
      DEFAULT_ARBITRARY_VALUES_ALLOW.length,
    );
  });

  it("makes @shadcn/lint print no warning for the default", async () => {
    await reportedValues(["w-[15%]"]);
    expect(warnings).toEqual([]);

    // Proves that the recorder sees a warning about a bad entry.
    await reportedValues(["w-[15%]"], {
      arbitraryValuesAllow: ["not-a-real-entry"],
    });
    expect(warnings.splice(0)).toEqual([
      expect.stringContaining(
        '[@shadcn/lint] Contract entry "not-a-real-entry"',
      ),
    ]);
  });
});

describe("designKit()", () => {
  it("is both the default and a named export", () => {
    expect(namedDesignKit).toBe(designKit);
  });

  it("returns the config objects in the documented order", () => {
    const rootDir = createProject();
    const names = (configs: Linter.Config[]) =>
      configs.map((config) => config.name);

    const own = [
      "design-kit/parser",
      "design-kit/boundaries",
      "design-kit/tailwindcss",
      "design-kit/shadcn",
      "design-kit/ui",
      "design-kit/ui-draft",
      "design-kit/stories",
    ];
    expect(names(designKit({ rootDir, storybook: false }))).toEqual(own);
    const all = names(designKit({ rootDir }));
    expect(all.slice(0, own.length)).toEqual(own);
    expect(all.slice(own.length)).not.toHaveLength(0);
    expect(
      all.slice(own.length).every((name) => name?.startsWith("storybook:")),
    ).toBe(true);
  });

  it("throws on a relative rootDir", () => {
    expect(() => designKit({ rootDir: "apps/web" })).toThrow(
      /absolute rootDir/,
    );
    expect(() => designKit({ rootDir: "." })).toThrow(/absolute rootDir/);
  });

  it("throws when design-kit.json is invalid", () => {
    const rootDir = createProject();
    write(rootDir, { "design-kit.json": json({ schemaVersion: 2 }) });

    expect(() => designKit({ rootDir })).toThrow(DesignKitConfigError);
  });

  it("throws when design-kit.json is missing", () => {
    const rootDir = createProject();
    rmSync(join(rootDir, "design-kit.json"));

    expect(() => designKit({ rootDir })).toThrow(DesignKitConfigError);
  });

  it("blocks production files from importing drafts through a story re-export", async () => {
    const root = createProject({
      "src/components/ui-draft/chip.tsx": "export const Chip = () => null;\n",
      "src/components/ui-draft/chip.stories.tsx":
        'export default {};\nexport { Chip } from "./chip";\n',
      "src/components/ui/button.tsx": "export const Button = () => null;\n",
      "src/components/ui/button.stories.tsx":
        'export default {};\nexport { Button } from "./button";\n',
      "src/routes/page.tsx":
        'import { Chip } from "@/components/ui-draft/chip.stories";\nimport { Button } from "@/components/ui/button.stories";\nexport const Page = () => [Chip, Button];\n',
    });

    expect(summarize(await lint(root))).toEqual([
      "src/routes/page.tsx:1 error boundaries/dependencies",
      "src/routes/page.tsx:2 error boundaries/dependencies",
    ]);
  });

  it("supports configured paths outside src/ without throwing", async () => {
    const paths = {
      ...DEFAULT_PATHS,
      draft: "components/ui-draft",
      ui: "components/ui",
    };
    const root = createProject(
      {
        "components/ui-draft/chip.tsx":
          'export const Chip = () => <div className="p-[13px]" />;\n',
        "src/routes/page.tsx": 'import "../../components/ui-draft/chip";\n',
      },
      { paths },
    );

    expect(summarize(await lint(root))).toEqual([
      "src/routes/page.tsx:1 error boundaries/dependencies",
    ]);
  });
});
