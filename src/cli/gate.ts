import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  CommandResult,
  Diagnostic,
  GateReport,
  SharedCliOptions,
} from "../core/cli-types";
import {
  CONFIG_FILE_NAME,
  DesignKitConfigError,
  readDesignKitConfig,
} from "../core/config";
import { formatDesignKitCommand } from "../core/paths";
import { runCommand } from "../core/transaction";
import {
  type AppsReading,
  checkNamedApps,
  listApps,
  readApps,
  readAppsSettings,
} from "../gate/apps";
import { withCheckouts } from "../gate/checkouts";
import { decide, type Decision } from "../gate/decide";
import { GATE_NAME } from "../gate/job";
import { readRecord } from "../gate/record";
import { readRoles } from "../gate/roles";
import { readChanges, writeGateFile } from "../gate/write-gate-file";
import {
  createLocalClient,
  createLocalGatekeeper,
  listLocalBelow,
} from "../host/local";
import { type Change, HostError, type ReviewClient } from "../host/types";
import { findRepository } from "../review/repository";
import { createResult, errorDiagnostic, refuse } from "./add";

interface SharedGateOptions extends SharedCliOptions {
  /** Folders from the root of the repository. Empty for every app. */
  apps: readonly string[];
  /** Where to write `gate.json`. */
  out: string | undefined;
}

export interface LocalGateOptions extends SharedGateOptions {
  host: "local";
  /** A file with a record. The command saves it and does not run the gate. */
  add: string | undefined;
}

export interface GitHubGateOptions extends SharedGateOptions {
  host: "github";
  /** The number of the pull request. */
  pull: number;
  /** "owner/name". */
  repository: string;
  headDir: string;
  baseDir: string;
  /** Where the status links to. Without it, that is the run. */
  pageUrl?: string;
  /** Leaves a success alone that is still right. */
  recheck?: boolean;
}

/**
 * Compares the last commit with its merge base with the default branch, and says
 * whether the design review of the difference passed. In the folder of an app it
 * checks that one, and at the root of the repository it checks every app.
 */
export async function runLocalGate(
  options: LocalGateOptions,
): Promise<CommandResult> {
  const { cwd } = options;
  const result = createResult("gate");
  const repository = findRepository(cwd);
  const isRoot = repository?.place === "";
  if (!isRoot || existsSync(join(cwd, CONFIG_FILE_NAME)))
    try {
      readDesignKitConfig(cwd);
    } catch (error) {
      if (!(error instanceof DesignKitConfigError)) throw error;
      return refuse(result, 2, configDiagnostic(error.message));
    }
  if (repository === null)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "gate.no-repository",
        `${cwd} is in no Git repository, so there is no change to review.`,
      ),
      fix: "Run the command in a repository with a commit.",
    });

  const client = createLocalClient({ appDir: cwd });
  if (options.add !== undefined)
    return addRecord(client, result, cwd, options.add);

  let change: Change;
  try {
    change = await client.getChange();
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    return refuse(result, 2, {
      ...errorDiagnostic("gate.no-change", error.message),
      fix: 'The gate compares the last commit with the default branch. "git remote set-head origin --auto" tells Git which branch that is.',
    });
  }
  const { base, head, author } = change;
  if (head === null) throw new Error("The change has no commit.");

  const { root, place } = repository;
  const commits = { base: base.commit, head };
  const { reading, settings } = await withCheckouts(
    root,
    commits,
    async (roots) => {
      const folders =
        options.apps.length > 0
          ? await checkNamedApps(options.apps, [roots.base, roots.head])
          : await chooseApps(cwd, isRoot, place, roots.base);
      return {
        reading: await readApps({
          ...{ ...roots, installed: root, folders },
          defaultBranch: [roots.base],
        }),
        // The merge base is a commit of the default branch.
        settings: readAppsSettings(roots.base, folders),
      };
    },
  );
  if (reading.apps.length === 0)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "gate.no-app",
        "The default branch has no app with a design-kit.json, so there is nothing to check.",
      ),
      fix: "Run the command in the folder of an app, or name one with --app.",
    });
  if (reading.broken.length > 0)
    return refuse(
      result,
      2,
      ...reading.broken.map(({ folder, errors }) => ({
        ...configDiagnostic(
          `The last commit has no valid design-kit.json in ${folder === "." ? "the root" : folder}. ${errors.join(" ")}`,
        ),
        fix: "Commit a valid design-kit.json. The gate does not read files that are not committed.",
      })),
    );
  const changes = await readChanges(root, commits, reading);

  const comments = await client.listComments();
  const below = await listLocalBelow({ appDir: cwd }, change);
  let exitCode: 0 | 1 = 1;
  const gatekeeper = createLocalGatekeeper((report) => {
    exitCode = report.exitCode;
  });
  const decision = decide({
    items: reading.items,
    ...{ comments, below },
    roles: await readRoles(gatekeeper, [
      comments,
      ...below.map((one) => one.comments),
    ]),
    author,
    settings,
  });
  await gatekeeper.setGate(head, { name: GATE_NAME, ...decision });
  if (options.out !== undefined) {
    const out = resolve(options.out);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(
      out,
      await writeGateFile(root, {
        ...{ host: "local", repository: null, change },
        ...{ reading, changes, decision, createdAt: new Date() },
        authorCanApprove: settings.authorCanApprove,
      }),
    );
  }

  const warning = await findUncommitted(root);
  return {
    ...result,
    ok: decision.state === "passed",
    exitCode,
    created: options.out === undefined ? [] : [options.out],
    diagnostics: warning ? [warning] : [],
    nextSteps: listNextSteps(cwd, decision),
    gate: reportOf(base.commit, head, decision, reading, [
      ...changes.notes,
      ...reading.notes,
    ]),
  };
}

/** What `--json` prints for both hosts. */
export function reportOf(
  base: string,
  head: string,
  decision: Decision,
  { apps, items }: Pick<AppsReading, "apps" | "items">,
  notes: readonly string[],
): GateReport {
  const byStory = new Map(items.map((item) => [item.story, item]));
  const { state, text, problems, lines } = decision;
  return {
    ...{ state, text, base, head },
    apps: apps.map(({ folder }) => folder),
    items: lines.map((line) => {
      const item = byStory.get(line.story);
      return { ...line, hash: item && "hash" in item ? item.hash : null };
    }),
    problems,
    notes: [...notes, ...decision.notes],
  };
}

/** Which apps the local gate checks. The merge base has the list. */
async function chooseApps(
  cwd: string,
  isRoot: boolean,
  place: string,
  base: string,
): Promise<readonly string[]> {
  if (!isRoot) return [place];
  const found = await listApps([base]);
  // A new kit at the root counts too, as it does in every other folder.
  return found.includes(".") || !existsSync(join(cwd, CONFIG_FILE_NAME))
    ? found
    : [".", ...found];
}

const configDiagnostic = (message: string): Diagnostic => ({
  ...errorDiagnostic("config.invalid", message),
  file: "design-kit.json",
});

/** The gate reads commits, so a person can wonder why an edit changes nothing. */
async function findUncommitted(root: string): Promise<Diagnostic | null> {
  const { status, stdout } = await runCommand(
    "git",
    [
      ...["-c", "core.fsmonitor=false"],
      ...["status", "--porcelain", "--untracked-files=normal"],
    ],
    { cwd: root, env: { GIT_OPTIONAL_LOCKS: "0" } },
  );
  if (status !== 0)
    return {
      id: "gate.uncommitted",
      severity: "warning",
      message:
        "Git could not say whether some files are not committed. The gate counts only committed files.",
      fix: 'Run "git status" and look at its error.',
    };
  const count = stdout.split("\n").filter(Boolean).length;
  if (count === 0) return null;
  return {
    id: "gate.uncommitted",
    severity: "warning",
    message: `${count} ${count === 1 ? "file or folder is" : "files or folders are"} not committed, and the gate did not count ${count === 1 ? "it" : "them"}.`,
    fix: "Commit what belongs to the change, and run the gate again.",
  };
}

function listNextSteps(cwd: string, { lines, problems }: Decision): string[] {
  const has = (state: Decision["lines"][number]["state"]) =>
    lines.some((line) => line.state === state);
  const add = formatDesignKitCommand(cwd, "gate --host local --add <file>");
  return [
    ...(problems.length > 0
      ? [`Write the damaged review again and save it with "${add}".`]
      : []),
    ...(has("unknown")
      ? [
          "Remove each reason above that keeps Design-Kit from checking a component. A missing package needs an install.",
        ]
      : []),
    ...(has("changes-requested")
      ? [
          "Make the change and commit it. The person who asked for it then saves a new review.",
        ]
      : []),
    ...(has("waiting")
      ? [
          `Look at each component that waits, for example with "${formatDesignKitCommand(cwd, "review")}". Write the review into a file with the hashes above, and save it with "${add}". "The record of a review" in the README of Design-Kit has the format.`,
        ]
      : []),
  ];
}

/** Takes the text of a whole comment, and also the JSON alone. */
async function addRecord(
  client: ReviewClient,
  result: CommandResult,
  cwd: string,
  path: string,
): Promise<CommandResult> {
  const refuseFile = (id: string, message: string, fix: string) =>
    refuse(result, 2, { ...errorDiagnostic(id, message), file: path, fix });
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    return refuseFile(
      "gate.file-unreadable",
      `Nobody can read the file. ${error instanceof Error ? error.message : ""}`.trim(),
      "Pass the path of a file with a review.",
    );
  }
  const body = text.trimStart().startsWith("{")
    ? `\`\`\`json\n${text.trim()}\n\`\`\``
    : text;
  const read = readRecord(body);
  const format =
    '"The record of a review" in the README of Design-Kit has the format.';
  switch (read.kind) {
    case "none":
      return refuseFile(
        "gate.no-record",
        'The file has no review. A review is a "json" block with the key "designKitReview".',
        format,
      );
    case "damaged":
      return refuseFile(
        "gate.record-damaged",
        `The review in the file is damaged, so it was not saved. ${read.reason}`,
        format,
      );
    case "unknown-version":
      return refuseFile(
        "gate.record-version",
        `The review in the file has version ${read.version}, and this Design-Kit reads version 1. It was not saved.`,
        "Update Design-Kit, or write the review with version 1.",
      );
    case "record": {
      if (!client.addComment) throw new Error("The host takes no comment.");
      const { id } = await client.addComment(body);
      const count = read.record.items.length;
      return {
        ...result,
        nextSteps: [
          `Saved the review as comment ${id}, with ${count} ${count === 1 ? "component" : "components"}. It replaces your older one. Run "${formatDesignKitCommand(cwd, "gate --host local")}" to see the result.`,
        ],
      };
    }
  }
}
