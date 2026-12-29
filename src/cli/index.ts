import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
  type OutputConfiguration,
} from "commander";
import {
  CANCELLED_EXIT_CODE,
  type CommandName,
  type CommandResult,
  type Diagnostic,
  type GateReport,
  type RunAddFn,
  type SharedCliOptions,
} from "../core/cli-types";
import {
  COLOR_SCHEMES,
  type ColorScheme,
  type Framework,
} from "../core/config";
import {
  checkLocalDrift,
  checkNpmLatest,
  isInteractive,
  maybePromptUpgrade,
  PromptCancelledError,
} from "../core/notifier";
import type { PackageManager } from "../core/paths";
import { KIT_VERSION } from "../core/version";
import { COMMIT_ID } from "../bundle/bundle-file";
import { plainText } from "../gate/decide";
import { isPageOrigin } from "../storybook/review-settings";
import type { PreviewSource, PublishWork, Repository } from "./publish";
import { BUNDLED_SKILLS, runSkill } from "./skill";

export interface PromoteOptions extends SharedCliOptions {
  components: readonly string[];
  /** Also promote the drafts that these components import. */
  withDeps: boolean;
  skipChecks: boolean;
}

export type RunPromoteFn = (options: PromoteOptions) => Promise<CommandResult>;

export interface CliHandlers {
  runAdd?: RunAddFn;
  runPromote?: RunPromoteFn;
}

const COMMAND_NAMES: readonly CommandName[] = [
  "init",
  "add",
  "promote",
  "update",
  "doctor",
  "skill",
  "review",
  "gate",
  "bundle",
  "review-page",
  "publish",
  "mcp",
];

const DEFAULT_HANDLERS: CliHandlers = {
  runAdd: async (options) => (await import("./add")).runAdd(options),
  runPromote: async (options) =>
    (await import("./promote")).runPromote(options),
};

/**
 * Builds the command line. Each action prints its result and sets
 * `process.exitCode`. `output` replaces where Commander writes its own text.
 */
export function createCli(
  handlers: CliHandlers = DEFAULT_HANDLERS,
  output: OutputConfiguration = {},
): Command {
  const program = new Command("design-kit")
    // Subcommands copy this too, so it must come before them.
    .configureOutput(output)
    .description("Draft, review, and promote shadcn/ui components.")
    .version(KIT_VERSION)
    // Subcommands inherit this. Without it, Commander ends the process itself.
    .exitOverride()
    .action(() => program.help());

  const cwd = () =>
    new Option(
      "--cwd <dir>",
      "App directory. Default: the current directory.",
    ).argParser((value) => {
      if (value.startsWith("-")) {
        throw new InvalidArgumentError(
          `option '--cwd <dir>' argument '${value}' is missing a directory path.`,
        );
      }
      return value;
    });
  const yes = () =>
    new Option("-y, --yes", "Accept defaults and never prompt.");
  const json = () =>
    new Option("--json", "Print one JSON object to stdout. Never prompt.");
  const dryRun = () =>
    new Option("--dry-run", "Print planned changes and write nothing.");

  program
    .command("init")
    .description("Set up Design-Kit in a Vite or vinext app.")
    .option(
      "--components <list>",
      'Comma-separated starter components, or "none".',
      parseComponents,
    )
    .option(
      "--color-schemes <schemes>",
      "Comma-separated color schemes: light, dark, or light,dark.",
      parseColorSchemes,
    )
    .addOption(
      new Option(
        "--framework <name>",
        "Framework. Default: detected from package.json.",
      ).choices(["vite", "vinext"]),
    )
    .addOption(
      new Option(
        "--package-manager <name>",
        "Package manager. Default: detected from package.json and the lockfile.",
      ).choices(["npm", "pnpm", "yarn", "bun"]),
    )
    .addOption(
      new Option(
        "--custom-tokens <mode>",
        "Build cn tables for custom text and spacing names.",
      )
        .choices(["auto", "on", "off"])
        .default("auto"),
    )
    .option("--no-install", "Do not install packages.")
    .option("--no-skills", "Do not install the agent skills.")
    .option("--no-prepare", "Do not add the prepare update script.")
    .option(
      "--github-workflows",
      "Add the GitHub workflows that check the design review of a pull request.",
    )
    .option("--no-github-workflows", "Do not add them, and do not ask.")
    .option(
      "--disable-telemetry",
      "Turn off Storybook telemetry. design-kit.json keeps the setting.",
    )
    .addOption(cwd())
    .addOption(yes())
    .addOption(json())
    .addOption(dryRun())
    .action(
      async (
        flags: SharedFlags & {
          components?: string[] | "none";
          colorSchemes?: ColorScheme[];
          framework?: Framework;
          packageManager?: PackageManager;
          customTokens: "auto" | "on" | "off";
          install: boolean;
          skills: boolean;
          prepare: boolean;
          githubWorkflows?: boolean;
          disableTelemetry?: boolean;
        },
      ) => {
        const { components, colorSchemes, framework, packageManager } = flags;
        const { customTokens, install, skills, prepare } = flags;
        const disableTelemetry = flags.disableTelemetry ?? false;
        const shared = readShared(flags);
        await execute("init", shared, async () => {
          const { runInit } = await import("./init");
          return runInit({
            ...shared,
            components,
            colorSchemes,
            framework,
            packageManager,
            customTokens,
            install,
            skills,
            prepare,
            githubWorkflows: flags.githubWorkflows,
            disableTelemetry,
            runAdd: handlers.runAdd,
          });
        });
      },
    );

  program
    .command("add")
    .description("Add shadcn components and their stories as drafts.")
    .argument("<component...>", "shadcn names, namespaced names, or URLs.")
    .option(
      "--with-story-deps",
      "Also add the components that a story imports, as drafts.",
    )
    .option("--no-stories", "Do not write stories.")
    .addOption(cwd())
    .addOption(yes())
    .addOption(json())
    .addOption(dryRun())
    .action(
      async (
        components: string[],
        flags: SharedFlags & { withStoryDeps?: boolean; stories: boolean },
      ) => {
        const shared = readShared(flags);
        await execute("add", shared, () =>
          requireHandler(
            "add",
            handlers.runAdd,
          )({
            ...shared,
            components,
            withStoryDeps: flags.withStoryDeps ?? false,
            stories: flags.stories,
          }),
        );
      },
    );

  program
    .command("promote")
    .description("Move approved drafts into the folder that pages may import.")
    .argument("<component...>", "Draft names.")
    .option("--with-deps", "Also promote the drafts that these import.")
    .option("--skip-checks", "Do not run ESLint or the story tests.")
    .addOption(cwd())
    .addOption(yes())
    .addOption(json())
    .addOption(dryRun())
    .action(
      async (
        components: string[],
        flags: SharedFlags & { withDeps?: boolean; skipChecks?: boolean },
      ) => {
        const shared = readShared(flags);
        await execute("promote", shared, () =>
          requireHandler(
            "promote",
            handlers.runPromote,
          )({
            ...shared,
            components,
            withDeps: flags.withDeps ?? false,
            skipChecks: flags.skipChecks ?? false,
          }),
        );
      },
    );

  program
    .command("update")
    .description("Bring generated files up to date with the installed package.")
    .option(
      "--on-prepare",
      "Ask first, and only when the installed package is newer.",
    )
    .option(
      "--check-components",
      "Report upstream changes to installed shadcn components.",
    )
    .option(
      "--apply-components",
      "Also overwrite changed components that have no local edits.",
    )
    .addOption(cwd())
    .addOption(yes())
    .addOption(json())
    .addOption(dryRun())
    .action(
      async (
        flags: SharedFlags & {
          onPrepare?: boolean;
          checkComponents?: boolean;
          applyComponents?: boolean;
        },
      ) => {
        const shared = readShared(flags);
        const { onPrepare = false } = flags;
        // Every install runs this, so do not load the command without a reason.
        if (onPrepare && !shared.json && !needsUpdate(shared.cwd)) return;
        const update = () =>
          startUpdate(shared, {
            onPrepare,
            checkComponents: flags.checkComponents ?? false,
            applyComponents: flags.applyComponents ?? false,
          });
        if (!onPrepare) {
          await execute("update", shared, update);
          return;
        }
        const result = await runSafely("update", update);
        if (typeof result === "number") process.exitCode = result;
        // Say nothing after the user declines.
        else if (shared.json || !isEmpty(result)) printResult(result, shared);
      },
    );

  program
    .command("doctor")
    .description("Check the project setup. Writes nothing.")
    .option("--strict", "Exit 1 on warnings too.")
    .option(
      "--allow-baseline",
      "With --strict, do not exit 1 for the stories.baseline warning.",
    )
    .option("--skip-storybook", 'Do not run "storybook doctor".')
    .option(
      "--approvals",
      "Check only design-kit.json and the files in design-approvals.",
    )
    .addOption(cwd())
    .addOption(json())
    .action(
      async (
        flags: SharedFlags & {
          strict?: boolean;
          allowBaseline?: boolean;
          skipStorybook?: boolean;
          approvals?: boolean;
        },
      ) => {
        const shared = readShared(flags);
        await execute("doctor", shared, async () => {
          const { runDoctor } = await import("./doctor");
          return runDoctor({
            ...shared,
            strict: flags.strict ?? false,
            allowBaseline: flags.allowBaseline ?? false,
            skipStorybook: flags.skipStorybook ?? false,
            approvalsOnly: flags.approvals ?? false,
          });
        });
      },
    );

  program
    .command("review")
    .description("Open the review studio. It runs until you press Ctrl+C.")
    .option(
      "--port <number>",
      "Port of the studio. Default: 4400, or a free port when 4400 is in use.",
      parsePort,
    )
    .option("--no-open", "Do not open the studio in a browser.")
    .addOption(cwd())
    .addOption(json())
    .action(async (flags: SharedFlags & { port?: number; open: boolean }) => {
      const shared = readShared(flags);
      await execute("review", shared, async () => {
        const { runReview } = await import("./review");
        return runReview({ ...shared, port: flags.port, open: flags.open });
      });
    });

  program
    .command("gate")
    .description(
      "Say whether the design review of a change passed. With --host local it exits 1 when it did not. With --host github it sets the status of the pull request.",
    )
    .addOption(
      new Option("--host <name>", "Where the change and the reviews are.")
        .choices(["local", "github"])
        .makeOptionMandatory(),
    )
    .option(
      "--add <file>",
      "Local: save the review that this file holds, and do not run the gate.",
    )
    .option(
      "--app <folder>",
      "Check only this app, from the root of the repository. Repeat it for more.",
      collectFolder,
    )
    .option("--out <file>", "Write gate.json for the review page.")
    .option(
      "--pull <number>",
      "GitHub: the number of the pull request.",
      parsePull,
    )
    .option("--repository <name>", "GitHub: owner/name.", parseRepositoryName)
    .option("--head-dir <dir>", "GitHub: a checkout of the pull request.")
    .option("--base-dir <dir>", "GitHub: a checkout of the merge base.")
    .option(
      "--page-url <url>",
      "GitHub: the address of the review page, for the link of the status.",
      parsePageUrl,
    )
    .option(
      "--recheck",
      "GitHub: leave a success alone when it is still right.",
    )
    .addOption(cwd())
    .addOption(json())
    .action(async (flags: SharedFlags & GateFlags, command: Command) => {
      const shared = readShared(flags);
      const { host, add, out, app: apps = [] } = flags;
      const { pull, repository, headDir, baseDir, pageUrl, recheck } = flags;
      const wrong = findWrongGateFlag(flags);
      if (wrong !== null) command.error(`error: ${wrong}`);
      await execute("gate", shared, async () => {
        if (host === "local") {
          const { runLocalGate } = await import("./gate");
          return runLocalGate({ ...shared, host, add, apps, out });
        }
        if (!pull || !repository || !headDir || !baseDir)
          throw new Error("A flag is missing.");
        const { runGitHubGate } = await import("./gate-github");
        return runGitHubGate({
          ...{ ...shared, host, apps, out, pull },
          ...{ repository, headDir, baseDir, pageUrl, recheck },
        });
      });
    });

  program
    .command("bundle")
    .description(
      "Build the Storybook of a pull request as static files for a review page.",
    )
    .requiredOption(
      "--out <folder>",
      "Folder for the files. It must be new, empty, or from an earlier run.",
    )
    .option(
      "--head <commit>",
      "Full id of the commit that the files show.",
      parseCommit,
    )
    .option(
      "--base <commit>",
      "Full id of the commit that the pull request starts from.",
      parseCommit,
    )
    .option(
      "--page-origin <origin>",
      "Origin of the review page, such as https://example.com. Default: the origin of the files themselves.",
      parseOrigin,
    )
    .option(
      "--story-tests <report>",
      "JSON report of the story tests, from vitest run --reporter=json.",
    )
    .option(
      "--images",
      "Take images of changed components, before and after. Needs --base-bundle and the Playwright of the app.",
    )
    .option(
      "--base-bundle <folder>",
      "Folder with the bundle of the commit that the pull request starts from.",
    )
    .addOption(cwd())
    .addOption(json())
    .action(
      async (
        flags: SharedFlags & {
          out: string;
          head?: string;
          base?: string;
          pageOrigin?: string;
          storyTests?: string;
          images?: boolean;
          baseBundle?: string;
        },
        command: Command,
      ) => {
        const { out, head, base, pageOrigin, storyTests, baseBundle } = flags;
        const shared = readShared(flags);
        if ((flags.images ?? false) !== (baseBundle !== undefined))
          command.error("error: --images and --base-bundle need each other.");
        await execute("bundle", shared, async () => {
          const { runBundle } = await import("./bundle");
          return runBundle({
            ...shared,
            out,
            head,
            base,
            pageOrigin,
            storyTests,
            images: baseBundle === undefined ? null : { baseBundle },
          });
        });
      },
    );

  program
    .command("publish")
    .description(
      "Put the review page and the bundle of a pull request into a site, or remove them.",
    )
    .option("--site <folder>", "Folder of the site. Only this folder changes.")
    .addOption(
      new Option(
        "--host <name>",
        "Change the published site of a repository, as a trusted job.",
      )
        .choices(["github"])
        .conflicts(["site", "pull", "open"]),
    )
    .option(
      "--repository <owner/name>",
      "Repository on GitHub, for --host.",
      parseRepository,
    )
    .option("--pull <number>", "Number of the pull request.", parsePull)
    .option(
      "--run-head <commit>",
      "Full id of the commit of the build, from the event. For --host.",
      parseCommit,
    )
    .option("--gate <file>", "gate.json, from design-kit gate --out.")
    .option("--bundle <folder>", "Folder with the bundle of each app.")
    .addOption(
      new Option(
        "--artifact <file>",
        "Zip file with the content of that folder, in the place of --bundle.",
      ).conflicts("bundle"),
    )
    .option(
      "--page <folder>",
      "Built review page. Default: the one in this package.",
    )
    .addOption(
      new Option(
        "--sweep",
        "Remove the folder of each pull request that is not open.",
      ).conflicts(["gate", "bundle", "artifact", "page", "pull", "runHead"]),
    )
    .option(
      "--open <numbers>",
      'Open pull requests, separated by commas, or "none". For --sweep with --site.',
      parsePulls,
    )
    .option(
      "--remove <number>",
      "Also remove the folder of this open pull request. For --sweep with --host.",
      parsePull,
    )
    .addOption(json())
    .action(async (flags: SharedFlags & PublishFlags, command: Command) => {
      const work = readPublishWork(flags);
      // Commander prints the message, and runCli returns 2 for its errors.
      if (typeof work === "string") command.error(`error: ${work}`);
      const shared = readShared(flags);
      await execute("publish", shared, async () => {
        const { runPublish } = await import("./publish");
        return runPublish({ ...shared, work });
      });
    });

  program
    .command("review-page")
    .description(
      "Put the static page for the review of a pull request together.",
    )
    .requiredOption(
      "--gate <file>",
      "The gate.json that the check of the pull request wrote.",
    )
    .requiredOption(
      "--bundle <folder>",
      "Folder with one bundle for each app, such as <folder>/root.",
    )
    .requiredOption(
      "--out <folder>",
      "Folder for the page. It must be new, empty, or from an earlier run.",
    )
    .addOption(json())
    .action(
      async (
        flags: SharedFlags & { gate: string; bundle: string; out: string },
      ) => {
        const { gate, bundle, out } = flags;
        const shared = readShared(flags);
        await execute("review-page", shared, async () => {
          const { runReviewPage } = await import("./review-page");
          return runReviewPage({ ...shared, gate, bundle, out });
        });
      },
    );

  program
    .command("mcp")
    .description(
      "Connect an agent to the running review studio. The agent's program starts it.",
    )
    .addOption(cwd())
    .action(async (flags: { cwd?: string }) => {
      const { runMcp } = await import("./mcp");
      await runMcp({ cwd: resolve(flags.cwd ?? ".") });
    });

  program
    .command("skill")
    .description("Print a bundled agent skill.")
    .argument(
      "[name]",
      `${BUNDLED_SKILLS.join(" or ")}. Default: design-system.`,
    )
    .addOption(cwd())
    .action(
      (name: string | undefined, flags: { cwd?: string }, command: Command) => {
        const appDir = resolve(flags.cwd ?? ".");
        const { notice } = checkLocalDrift(appDir);
        if (notice) console.error(notice);
        const result = runSkill({ name, cwd: appDir });
        // Commander prints the message, and runCli returns 2 for its errors.
        if (!result.ok) command.error(`error: ${result.message}`);
      },
    );

  return program;
}

/**
 * Parses the arguments, runs the command, and returns the exit code. A wrong
 * flag returns 2, because 1 means that a check failed. With `--json`, stdout
 * gets one JSON object in every case, also for help and for a wrong flag.
 */
export async function runCli(
  argv: readonly string[],
  handlers?: CliHandlers,
): Promise<number> {
  process.exitCode = undefined;
  // Commander reports a wrong argument before it knows about --json.
  const end = argv.indexOf("--");
  const json = argv.slice(0, end === -1 ? undefined : end).includes("--json");
  let text = "";
  const program = createCli(
    handlers,
    json
      ? {
          writeOut: (chunk) => {
            text += chunk;
          },
          getOutHasColors: () => false,
        }
      : {},
  );
  try {
    await program.parseAsync([...argv], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    const exitCode = error.exitCode === 0 ? 0 : 2;
    if (json) printCommanderResult(argv, exitCode, error.message, text);
    return exitCode;
  }
  return Number(process.exitCode ?? 0);
}

/** Prints the result for help, the version, or a wrong argument. */
function printCommanderResult(
  argv: readonly string[],
  exitCode: 0 | 2,
  message: string,
  text: string,
): void {
  // Without a command name, the result names the command that changes nothing.
  const command =
    argv.find((arg): arg is CommandName =>
      (COMMAND_NAMES as readonly string[]).includes(arg),
    ) ?? "doctor";
  const result = createResult(command);
  result.exitCode = exitCode;
  if (exitCode === 0) {
    result.nextSteps.push(text.trimEnd());
  } else {
    result.ok = false;
    result.diagnostics.push({
      id: "cli.invalid-arguments",
      severity: "error",
      message: message.replace(/^error: /, ""),
    });
  }
  printResult(result, { json: true });
}

interface SharedFlags {
  cwd?: string;
  yes?: boolean;
  json?: boolean;
  dryRun?: boolean;
}

function readShared(flags: SharedFlags): SharedCliOptions {
  return {
    cwd: resolve(flags.cwd ?? "."),
    yes: flags.yes ?? false,
    json: flags.json ?? false,
    dryRun: flags.dryRun ?? false,
  };
}

function parseComponents(value: string): string[] | "none" {
  if (value.trim() === "none") return "none";
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) {
    throw new InvalidArgumentError(
      'Pass names separated by commas, or "none".',
    );
  }
  return names;
}

function parseColorSchemes(value: string): ColorScheme[] {
  const names = value.split(",").map((name) => name.trim());
  const schemes = COLOR_SCHEMES.filter((scheme) => names.includes(scheme));
  // An empty, unknown, or repeated name leaves fewer schemes than names.
  if (schemes.length !== names.length) {
    throw new InvalidArgumentError(
      'Pass "light", "dark", or "light,dark", and name each scheme once.',
    );
  }
  return schemes;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65_535) {
    throw new InvalidArgumentError("Pass a number from 1 to 65535.");
  }
  return port;
}

function parseCommit(value: string): string {
  if (!COMMIT_ID.test(value))
    throw new InvalidArgumentError(
      "Pass the full id of a commit, as git rev-parse prints it.",
    );
  return value;
}

function parseOrigin(value: string): string {
  if (!isPageOrigin(value))
    throw new InvalidArgumentError(
      "Pass one origin without a path, such as https://example.com.",
    );
  return value;
}

interface GateFlags {
  host: "local" | "github";
  add?: string;
  app?: string[];
  out?: string;
  pull?: number;
  repository?: string;
  headDir?: string;
  baseDir?: string;
  pageUrl?: string;
  recheck?: boolean;
}

/** Each host has flags of its own. Null when they fit. */
function findWrongGateFlag(flags: GateFlags): string | null {
  const required = {
    "--pull": flags.pull,
    "--repository": flags.repository,
    "--head-dir": flags.headDir,
    "--base-dir": flags.baseDir,
  };
  if (flags.host === "github") {
    if (flags.add !== undefined) return "--add works only with --host local.";
    const missing = Object.entries(required).find(
      ([, value]) => value === undefined,
    );
    return missing ? `--host github needs ${missing[0]}.` : null;
  }
  const extra = Object.entries({
    ...required,
    "--page-url": flags.pageUrl,
    "--recheck": flags.recheck,
  }).find(([, value]) => value !== undefined);
  return extra ? `${extra[0]} works only with --host github.` : null;
}

/** A folder from the root of the repository, in the form that Git uses. */
function collectFolder(value: string, before: string[] = []): string[] {
  const folder = value.replace(/^\.\/(?=.)/, "").replace(/(?<=.)\/$/, "");
  const parts = folder.split("/");
  if (
    folder !== "." &&
    (/[\\\p{Cc}]/u.test(folder) ||
      parts.some((part) => part === "" || part === "." || part === ".."))
  )
    throw new InvalidArgumentError(
      'Pass a folder from the root of the repository, such as "apps/web", or ".".',
    );
  return before.includes(folder) ? before : [...before, folder];
}

function parsePageUrl(value: string): string {
  if (!URL.canParse(value) || new URL(value).protocol !== "https:")
    throw new InvalidArgumentError(
      "Pass an address that starts with https://.",
    );
  return new URL(value).href;
}

function parseRepositoryName(value: string): string {
  const { owner, repo } = parseRepository(value);
  return `${owner}/${repo}`;
}

interface PublishFlags {
  site?: string;
  host?: "github";
  repository?: Repository;
  pull?: number;
  runHead?: string;
  gate?: string;
  bundle?: string;
  artifact?: string;
  page?: string;
  sweep?: boolean;
  open?: number[];
  remove?: number;
}

/** What the flags ask for, or a sentence about what is wrong with them. */
function readPublishWork(flags: PublishFlags): PublishWork | string {
  const { site, repository, pull, runHead, gate, page, open } = flags;
  if (flags.host === undefined && site === undefined)
    return "pass --site <folder>, or --host github";
  if (flags.host !== undefined && repository === undefined)
    return "--host needs --repository <owner/name>";
  if (flags.host === undefined && (repository || runHead !== undefined))
    return "--repository and --run-head need --host github";
  if (flags.remove !== undefined && !(flags.sweep && repository))
    return "--remove needs --sweep and --host github";
  if (flags.sweep) {
    if (repository)
      return {
        kind: "sweep-github",
        repository,
        remove: flags.remove ?? null,
      };
    // A job that got no list must not remove every preview.
    if (site === undefined || open === undefined)
      return "--sweep needs --open <numbers>, or --open none when no pull request is open";
    return { kind: "sweep-folder", site, open };
  }
  if (open !== undefined) return "--open needs --sweep";
  const path = flags.artifact ?? flags.bundle;
  if (gate === undefined || path === undefined)
    return "pass --gate <file>, and --bundle <folder> or --artifact <file>";
  const source: PreviewSource = {
    gate,
    bundle: { kind: flags.artifact === undefined ? "folder" : "archive", path },
    page,
  };
  if (repository)
    return runHead === undefined
      ? "--host needs --run-head <commit>"
      : { kind: "github", repository, runHead, ...source };
  return site === undefined || pull === undefined
    ? "--site needs --pull <number>"
    : { kind: "folder", site, pull, ...source };
}

function parsePull(value: string): number {
  if (!/^[1-9]\d{0,9}$/.test(value))
    throw new InvalidArgumentError("Pass the number of a pull request.");
  return Number(value);
}

function parsePulls(value: string): number[] {
  if (value.trim() === "none") return [];
  const numbers = value.split(/[\s,]+/).filter(Boolean);
  if (numbers.length === 0)
    throw new InvalidArgumentError(
      'The list is empty, so nothing is removed. Pass "none" when no pull request is open.',
    );
  return numbers.map(parsePull);
}

function parseRepository(value: string): Repository {
  const [owner = "", repo = "", ...rest] = value.split("/");
  const isName = (name: string) =>
    /^[\w.-]+$/.test(name) && !/^\.+$/.test(name);
  if (!isName(owner) || !isName(repo) || rest.length > 0)
    throw new InvalidArgumentError(
      "Pass the owner and the name, as owner/name.",
    );
  return { owner, repo };
}

function requireHandler<Handler>(
  command: CommandName,
  handler: Handler | undefined,
): Handler {
  if (handler) return handler;
  throw new Error(`"design-kit ${command}" is not available in this build.`);
}

function needsUpdate(appDir: string): boolean {
  return !process.env.CI && checkLocalDrift(appDir).drifted;
}

async function startUpdate(
  shared: SharedCliOptions,
  flags: {
    onPrepare: boolean;
    checkComponents: boolean;
    applyComponents: boolean;
  },
): Promise<CommandResult> {
  const { runUpdate } = await import("./update");
  return runUpdate({ ...shared, ...flags });
}

/** Runs a command with the update notices around it, and prints its result. */
async function execute(
  command: CommandName,
  shared: SharedCliOptions,
  run: () => Promise<CommandResult>,
): Promise<void> {
  if (command !== "update") await offerUpdate(command, shared);
  // The request runs beside the command, and its notice comes last.
  const latest = isInteractive(shared)
    ? checkNpmLatest({ appDir: shared.cwd })
    : null;

  const result = await runSafely(command, run);
  if (typeof result === "number") process.exitCode = result;
  else printResult(result, shared);

  const notice = await latest;
  if (notice) console.error(notice);
}

/** Reports version drift. Interactive runs of three commands can fix it. */
async function offerUpdate(
  command: CommandName,
  shared: SharedCliOptions,
): Promise<void> {
  const { notice } = checkLocalDrift(shared.cwd);
  if (!notice) return;
  // A dry run must not write, so it only prints the notice.
  const canPrompt =
    !shared.dryRun && ["add", "promote", "doctor"].includes(command);
  const accepted = await maybePromptUpgrade({
    ...shared,
    yes: shared.yes || !canPrompt,
    notice,
  });
  if (!accepted) return;
  const result = await runSafely("update", () =>
    startUpdate(shared, {
      onPrepare: false,
      checkComponents: false,
      applyComponents: false,
    }),
  );
  if (typeof result !== "number") process.stderr.write(formatResult(result));
}

/** Turns an unexpected error into a result, so --json always prints one. */
async function runSafely(
  command: CommandName,
  run: () => Promise<CommandResult>,
): Promise<CommandResult | number> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PromptCancelledError) return CANCELLED_EXIT_CODE;
    const result = createResult(command);
    result.ok = false;
    // On your computer, the 1 of this command says that a review waits.
    result.exitCode = command === "gate" ? 2 : 1;
    result.diagnostics.push({
      id: `${command}.failed`,
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
    });
    return result;
  }
}

/** Like `emptyResult`, which lives in a module that loads slowly. */
function createResult(command: CommandName): CommandResult {
  return {
    command,
    ok: true,
    exitCode: 0,
    created: [],
    updated: [],
    moved: [],
    deleted: [],
    skipped: [],
    themeTokensAdded: [],
    diagnostics: [],
    nextSteps: [],
  };
}

function printResult(result: CommandResult, { json }: { json: boolean }): void {
  process.stdout.write(
    json ? `${JSON.stringify(result, null, 2)}\n` : formatResult(result),
  );
  process.exitCode = result.exitCode;
}

function isEmpty(result: CommandResult): boolean {
  return (
    result.ok &&
    result.created.length +
      result.updated.length +
      result.skipped.length +
      result.diagnostics.length +
      result.nextSteps.length ===
      0
  );
}

/** The report for a person. */
export function formatResult(result: CommandResult): string {
  const sections: [title: string, lines: string[]][] = [
    ...(result.gate ? formatGate(result.gate) : []),
    ["Created", result.created],
    ["Updated", result.updated],
    ["Moved", result.moved.map(({ from, to }) => `${from} to ${to}`)],
    ["Deleted", result.deleted],
    [
      "Skipped",
      result.skipped.map(({ path, reason }) => `${path} (${reason})`),
    ],
    ["Theme tokens added", result.themeTokensAdded],
    ["Errors", formatDiagnostics(result.diagnostics, "error")],
    ["Warnings", formatDiagnostics(result.diagnostics, "warning")],
    ["Information", formatDiagnostics(result.diagnostics, "info")],
    ["Next steps", result.nextSteps],
  ];
  const text = sections
    .filter(([, lines]) => lines.length > 0)
    .map(
      ([title, lines]) =>
        `${title}:\n${lines.map((line) => `  ${line.trimEnd().replaceAll("\n", "\n    ")}\n`).join("")}`,
    )
    .join("\n");
  if (text) return text;
  if (result.command === "review") return "The review studio stopped.\n";
  return result.command === "doctor" ? "No problems found.\n" : "No changes.\n";
}

/** Names of files and texts of people come from anyone, so no line has a code in it. */
function formatGate({
  state: result,
  text,
  items,
  problems,
  notes,
}: GateReport): [title: string, lines: string[]][] {
  const clean = (line: string) => plainText(line, 1000);
  return [
    ["Result", [`Design review: ${result}. ${clean(text)}`]],
    ["Reviews that nobody can use", problems.map(clean)],
    [
      "Components",
      items.map(({ story, state, reasons, hash }) =>
        [
          `${clean(story)}: ${GATE_WORDS[state]}`,
          ...reasons.map(clean),
          ...(hash !== null && state !== "approved"
            ? [`Review hash: ${hash}`]
            : []),
        ].join("\n"),
      ),
    ],
    ["Notes", notes.map(clean)],
  ];
}

const GATE_WORDS = {
  approved: "approved",
  waiting: "waits for a review",
  "changes-requested": "needs a change",
  unknown: "Design-Kit cannot check it",
} as const satisfies Record<GateReport["items"][number]["state"], string>;

function formatDiagnostics(
  diagnostics: Diagnostic[],
  severity: Diagnostic["severity"],
): string[] {
  return diagnostics
    .filter((diagnostic) => diagnostic.severity === severity)
    .map(
      ({ id, message, file, fix }) =>
        `${id}: ${file ? `${file}: ` : ""}${message}${fix ? `\nFix: ${fix}` : ""}`,
    );
}

/** True when Node started this file, and false when a test imports it. */
function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return (
      realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = await runCli(process.argv.slice(2));
