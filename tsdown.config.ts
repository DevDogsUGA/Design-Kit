import { readFileSync } from "node:fs";
import { defineConfig, type UserConfig } from "tsdown";

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as {
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};

/** A published file may import only what package.json declares. */
const declaredPackages = [
  ...Object.keys(pkg.dependencies),
  ...Object.keys(pkg.peerDependencies),
].map(
  (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`),
);

const shared: UserConfig = {
  format: "esm",
  target: "es2023",
  outDir: "dist",
  dts: true,
  failOnWarn: true,
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
  deps: { onlyBundle: [], onlyImport: declaredPackages },
};

/**
 * Puts the name of its build in front of each shared file. tsdown names such a
 * file after its source modules only, and all builds write to `dist`. Two
 * builds that share the same modules but export different parts of them would
 * otherwise write one file, and the last one would win.
 */
function inOwnChunks(build: UserConfig): UserConfig {
  return {
    ...build,
    outputOptions: (options) => {
      const { chunkFileNames } = options;
      if (typeof chunkFileNames !== "function")
        throw new Error("tsdown no longer names its shared files itself.");
      return {
        ...options,
        chunkFileNames: (chunk) => `${build.name}-${chunkFileNames(chunk)}`,
      };
    },
  };
}

const builds: UserConfig[] = [
  {
    ...shared,
    name: "node",
    platform: "node",
    entry: {
      cli: "src/cli/index.ts",
      eslint: "src/eslint/index.ts",
      vitest: "src/vitest/index.ts",
      // `design-kit review` starts it as a child process.
      "review-site-server": "src/review/site-server.ts",
      // Storybook loads this addon only in Node.
      "storybook-preset": "src/addon/preset.ts",
    },
    deps: {
      // The tools for agents. Only an `import()` reaches them, so they are in
      // chunks of their own and no other command loads them.
      onlyBundle: [
        "@modelcontextprotocol/sdk",
        "ajv",
        "ajv-formats",
        "content-type",
        "fast-deep-equal",
        "fast-uri",
        "json-schema-traverse",
        "zod",
        "zod-to-json-schema",
      ],
      onlyImport: declaredPackages,
    },
    banner: ({ fileName }) =>
      fileName === "cli.js" ? "#!/usr/bin/env node" : undefined,
  },
  {
    // Storybook loads this entry in the browser. Building it apart from the
    // Node entries keeps their shared chunks out of it, and the browser
    // platform makes `onlyImport` reject `node:` modules. Splitting blocks,
    // config, and the Agentation decorator into separate chunks keeps a
    // `tagBadgeConfig`-only import tiny. The two Next.js stubs and `prototype`
    // are package entries of their own.
    ...shared,
    name: "storybook",
    platform: "browser",
    entry: {
      storybook: "src/storybook/index.ts",
      "storybook-agentation": "src/storybook/agentation.tsx",
      "storybook-blocks": "src/storybook/blocks.tsx",
      "storybook-config": "src/storybook/config.ts",
      "storybook-next-link": "src/storybook/next-link.tsx",
      "storybook-next-navigation": "src/storybook/next-navigation.ts",
      prototype: "src/prototype/index.ts",
    },
  },
  // The scripts for preview frames. Storybook serves them as they are, so each one
  // is a classic script without imports. `frame` holds React Grab's element
  // functions, so an app installs nothing extra.
  ...[
    { name: "early", packages: [] },
    { name: "frame", packages: ["react-grab", "bippy"] },
  ].map(({ name, packages }): UserConfig => ({
    ...shared,
    name: `preview-${name}`,
    platform: "browser",
    format: "iife",
    outDir: "dist/preview",
    entry: { [name]: `src/addon/${name}.ts` },
    dts: false,
    minify: true,
    deps: { onlyBundle: packages, alwaysBundle: [/./] },
  })),
  {
    // The script for the app's own pages in the site preview. The child process
    // reads this file, so it has no imports.
    ...shared,
    name: "site-frame",
    platform: "browser",
    outDir: "dist/review",
    entry: { "site-frame": "src/review/site-frame.ts" },
    dts: false,
    deps: { onlyBundle: ["react-grab", "bippy"], alwaysBundle: [/./] },
  },
  {
    // Runs in the browser, in the story tests that `design-kit review` starts.
    ...shared,
    name: "story-setup",
    platform: "browser",
    entry: { "vitest-story-setup": "src/vitest/story-setup.ts" },
    dts: false,
  },
  {
    // The studio page of `design-kit review`. The review server sends it to the
    // browser as it is, so the file holds React and the icons.
    ...shared,
    name: "review-studio",
    platform: "browser",
    outDir: "dist/review",
    entry: { studio: "src/review/ui/main.tsx" },
    dts: false,
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    copy: ["src/review/ui/studio.css"],
    // lucide-react marks its files with "use client", which a page ignores.
    inputOptions: { checks: { moduleLevelDirective: false } },
    deps: {
      onlyBundle: ["react", "react-dom", "scheduler", "lucide-react"],
      alwaysBundle: [/./],
    },
  },
  {
    // The static page for the review of a pull request. `design-kit review-page`
    // copies these four files, so page.js has no imports.
    ...shared,
    name: "review-page",
    platform: "browser",
    outDir: "dist/review-page",
    entry: { page: "src/review/page/main.tsx" },
    dts: false,
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    copy: [
      "src/review/page/index.html",
      "src/review/page/page.css",
      "src/review/ui/studio.css",
    ],
    inputOptions: { checks: { moduleLevelDirective: false } },
    deps: {
      onlyBundle: ["react", "react-dom", "scheduler", "lucide-react"],
      alwaysBundle: [/./],
    },
  },
];

export default defineConfig(builds.map(inOwnChunks));
