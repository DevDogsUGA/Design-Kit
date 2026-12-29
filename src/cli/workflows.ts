/**
 * The two workflows of the design review on GitHub. They belong to the whole
 * repository, so they are at its root, and `design-kit.json` of each app keeps
 * their hashes by their path from the app.
 */
import { existsSync } from "node:fs";
import { join, posix, relative } from "node:path";
import {
  detectPackageManager,
  findGitRoot,
  isYarnClassic,
  localExecPrefix,
  type PackageManager,
} from "../core/paths";
import { toPosixPath } from "../core/stories";
import { readTemplate, type RenderedTemplate } from "./doctor";

const NAMES = ["design-build.yml", "design-review.yml"];

interface Commands {
  /** Runs the scripts of packages. Only the job without rights uses it. */
  install: string;
  /** Runs no code of a package. */
  installWithoutScripts: string;
  /** Lines of a step that has to come first. */
  setup?: string;
}

const LOCKFILES: Record<PackageManager, readonly string[]> = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
};

function commandsOf(
  packageManager: PackageManager,
  isClassic: boolean,
): Commands {
  switch (packageManager) {
    case "npm":
      return {
        install: "npm ci",
        installWithoutScripts: "npm ci --ignore-scripts",
      };
    case "pnpm": {
      const install = "corepack enable && pnpm install --frozen-lockfile";
      return { install, installWithoutScripts: `${install} --ignore-scripts` };
    }
    case "yarn": {
      const install = `corepack enable && yarn install ${isClassic ? "--frozen-lockfile" : "--immutable"}`;
      return {
        install,
        installWithoutScripts: `${install} ${isClassic ? "--ignore-scripts" : "--mode=skip-build"}`,
      };
    }
    case "bun":
      return {
        install: "bun install --frozen-lockfile",
        installWithoutScripts: "bun install --frozen-lockfile --ignore-scripts",
        setup: `      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0
        with:
          no-cache: true
`,
      };
  }
}

/** Empty outside a Git repository. Paths start at the app. */
export function renderWorkflows(
  appDir: string,
  packageManager: PackageManager = detectPackageManager(appDir),
): RenderedTemplate[] {
  const root = findGitRoot(appDir);
  if (root === null) return [];
  const yarnClassic = packageManager === "yarn" && isYarnClassic(appDir);
  const commands = commandsOf(packageManager, yarnClassic);
  const runner = localExecPrefix(packageManager, { yarnClassic });
  return NAMES.map((name) => ({
    path: posix.join(
      toPosixPath(relative(appDir, root)),
      ".github/workflows",
      name,
    ),
    content: readTemplate(`workflows/${name}`)
      .replace(
        /^ {6}- name: Install the packages/gm,
        (line) => `${commands.setup ?? ""}${line}`,
      )
      .replace(/(?<=^ {8}run: )npm ci( --ignore-scripts)?$/gm, (_, flag) =>
        flag ? commands.installWithoutScripts : commands.install,
      )
      .replaceAll("npx --no --", runner),
  }));
}

/** For a run that added only one workflow. */
export const describeKeptWorkflow = (path: string): string =>
  `${path} was there already and differs from the file of Design-Kit, so init left it alone and added only the other workflow. The design review needs both. If the file is a workflow of your own, give it another name, and run "design-kit init --github-workflows" again. If it is the file of Design-Kit with your edits, check that it still does its part.`;

/** What a person has to do on GitHub, because Design-Kit changes no setting. */
export function listWorkflowSteps(
  appDir: string,
  packageManager: PackageManager,
): string[] {
  const root = findGitRoot(appDir) ?? appDir;
  const hasLockfile = LOCKFILES[packageManager].some((name) =>
    existsSync(join(root, name)),
  );
  return [
    "Merge .github/workflows/design-build.yml and .github/workflows/design-review.yml into the default branch. The design review starts with the next pull request.",
    'The status "Design review" is a help for reviewers. A person with write access can fake it, and a workflow in a pull request can make a check with the same name. On GitHub, require the status "Design review" only when you trust everybody with write access: Settings, Rules, Rulesets, "Require status checks to pass". Before a merge, look at the first run of design-review.yml for the pull request. Design-Kit changes no setting on GitHub.',
    'The author of a pull request cannot approve it. When one person maintains the repository alone, set "authorCanApprove" to true under "review" in design-kit.json on the default branch. Otherwise the review of a pull request of that person never passes.',
    'To publish a review page for each pull request, follow "Publish a design review" in the README. It is off until you set the variable DESIGN_REVIEW_PAGES on GitHub, because every preview is public, also the one of a fork. The job then owns the branch design-review-pages and replaces its history at each publish, so keep nothing else there.',
    ...(hasLockfile
      ? []
      : [
          `The root of the repository has no lockfile of ${packageManager}. Change the line under "Install the packages" in both workflows to the folder that has one.`,
        ]),
  ];
}
