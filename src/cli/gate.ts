import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { DesignKitConfigError, readDesignKitConfig } from "../core/config";
import { formatDesignKitCommand } from "../core/paths";
import { runCommand } from "../core/transaction";
import { withCheckouts } from "../gate/checkouts";
import { decide, type DecideItem, type Decision } from "../gate/decide";
import { readDecideItems, readGateSettings } from "../gate/items";
import { readRecord } from "../gate/record";
import { readRoles } from "../gate/roles";
import { createLocalClient, createLocalGatekeeper } from "../host/local";
import { type Change, HostError, type ReviewClient } from "../host/types";
import { findRepository } from "../review/repository";
import { createResult, errorDiagnostic, refuse } from "./add";

const GATE_NAME = "Design review";

export interface GateOptions extends SharedCliOptions {
  host: "local";
  /** A file with a record. The command saves it and does not run the gate. */
  add: string | undefined;
}

/**
 * Compares the last commit with its merge base with the default branch, and says
 * whether the design review of the difference passed.
 */
export async function runGate(options: GateOptions): Promise<CommandResult> {
  const { cwd } = options;
  const result = createResult("gate");
  try {
    readDesignKitConfig(cwd);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return refuse(result, 2, configDiagnostic(error.message));
  }
  const repository = findRepository(cwd);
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
  let read: Awaited<ReturnType<typeof readDecideItems>>;
  let settings: ReturnType<typeof readGateSettings>;
  try {
    [read, settings] = await withCheckouts(
      root,
      { base: base.commit, head },
      async (folders) => [
        await readDecideItems({ ...folders, app: place, installed: root }),
        // The merge base is a commit of the default branch.
        readGateSettings(join(folders.base, place)),
      ],
    );
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return refuse(result, 2, {
      ...configDiagnostic(
        `The last commit has no valid design-kit.json. ${error.errors.join(" ")}`,
      ),
      fix: "Commit a valid design-kit.json. The gate does not read files that are not committed.",
    });
  }

  const comments = await client.listComments();
  let report: { text: string; exitCode: 0 | 1 } = { text: "", exitCode: 1 };
  const gatekeeper = createLocalGatekeeper((text) => {
    report = text;
  });
  const decision = decide({
    items: read.items,
    comments,
    roles: await readRoles(gatekeeper, comments),
    author,
    settings,
  });
  await gatekeeper.setGate(head, { name: GATE_NAME, ...decision });

  const warning = await findUncommitted(root);
  return {
    ...result,
    ok: report.exitCode === 0,
    exitCode: report.exitCode,
    diagnostics: warning ? [warning] : [],
    nextSteps: listNextSteps(cwd, decision),
    gate: {
      state: decision.state,
      text: report.text,
      base: base.commit,
      head,
      items: decision.lines.map((line) => ({
        ...line,
        hash: hashOf(read.items, line.story),
      })),
      problems: decision.problems,
      notes: [...read.notes, ...decision.notes],
    },
  };
}

const configDiagnostic = (message: string): Diagnostic => ({
  ...errorDiagnostic("config.invalid", message),
  file: "design-kit.json",
});

function hashOf(items: readonly DecideItem[], story: string): string | null {
  const item = items.find((entry) => entry.story === story);
  return item && "hash" in item ? item.hash : null;
}

/** The gate reads commits, so a person can wonder why an edit changes nothing. */
async function findUncommitted(root: string): Promise<Diagnostic | null> {
  const { status, stdout } = await runCommand(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { cwd: root, env: { GIT_OPTIONAL_LOCKS: "0" } },
  );
  const count = stdout.split("\n").filter(Boolean).length;
  if (status !== 0 || count === 0) return null;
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
