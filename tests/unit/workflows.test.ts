/**
 * The rules that keep a stranger out of the two workflows. The files are read as
 * text, because a comment about a rule is no proof that the rule holds.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderWorkflows } from "../../src/cli/workflows";
import type { PackageManager } from "../../src/core/paths";
import { readRecord } from "../../src/gate/record";
import { jobsOf, stepsOf, withoutComments } from "./workflow-text";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-workflows-"));
  execFileSync("git", ["init", "--quiet", folder]);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const render = (packageManager: PackageManager, app = "") => {
  const [build, gate] = renderWorkflows(join(folder, app), packageManager);
  if (!build || !gate) throw new Error("A workflow is missing.");
  return { build, gate };
};

/** Not every machine has it. */
const hasActionlint = spawnSync("actionlint", ["-version"]).status === 0;
const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;

describe.each(PACKAGE_MANAGERS)("The workflows with %s", (packageManager) => {
  const texts = () => {
    const { build, gate } = render(packageManager);
    return {
      build: withoutComments(build.content),
      gate: withoutComments(gate.content),
    };
  };

  it.runIf(hasActionlint)("pass actionlint", () => {
    for (const { path, content } of Object.values(render(packageManager))) {
      const file = join(folder, path.replaceAll("/", "-"));
      writeFileSync(file, content);
      const { stdout } = spawnSync("actionlint", [file], { encoding: "utf8" });
      expect(stdout).toBe("");
    }
  });

  it("have no expression in a script, so no text becomes code", () => {
    for (const text of Object.values(texts())) {
      const scripts = Object.values(jobsOf(text)).flatMap((job) =>
        stepsOf(job).flatMap(({ run }) => (run === null ? [] : [run])),
      );
      expect(scripts.length).toBeGreaterThan(2);
      for (const script of scripts) expect(script).not.toContain("${{");
    }
  });

  it("take only numbers, commits and names of the repository as expressions", () => {
    const { build, gate } = texts();
    const expressionsOf = (text: string) =>
      [
        ...new Set(
          [...text.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map((found) => found[1]),
        ),
      ].sort();
    expect(expressionsOf(build)).toEqual([
      "github.event.pull_request.head.sha",
      "github.event.pull_request.number",
      "github.event.repository.default_branch",
      "github.token",
      "runner.temp",
      "steps.base.outputs.base",
    ]);
    expect(expressionsOf(gate)).toEqual([
      "fromJSON(needs.find.outputs.pulls)",
      "github.event.issue.number",
      "github.event.repository.default_branch",
      "github.event.workflow_run.conclusion",
      "github.event.workflow_run.head_sha",
      "github.event.workflow_run.id",
      "github.event_name",
      "github.token",
      "inputs.pull",
      "inputs.remove-preview",
      "matrix.pull",
      "needs.find.outputs.pulls",
      "runner.temp",
      "steps.find.outputs.pulls",
      "vars.DESIGN_REVIEW_PAGES",
    ]);
  });

  it("start only from events that run the right file", () => {
    const { build, gate } = texts();
    const eventsOf = (text: string) =>
      [
        ...(/^on:\n((?: .*\n|\n)+)/m.exec(text)?.[1] ?? "").matchAll(
          /^ {2}(\w+):/gm,
        ),
      ].map((found) => found[1]);
    expect(eventsOf(build)).toEqual(["pull_request"]);
    expect(eventsOf(gate)).toEqual([
      ...["workflow_run", "issue_comment", "schedule", "workflow_dispatch"],
    ]);
    // GitHub blocks it on public repositories.
    expect(build + gate).not.toContain("pull_request_target");
    const name = /^name: (.+)$/m.exec(build)?.[1];
    expect(gate).toContain(`workflows: [${name}]`);
  });

  it("give each job a limit of time and only the rights that it needs", () => {
    const { build, gate } = texts();
    const rightsOf = (text: string) =>
      Object.fromEntries(
        [
          ...(
            /^ *permissions:\n((?: +[\w-]+: (?:read|write|none)\n)+)/m.exec(
              text,
            )?.[1] ?? ""
          ).matchAll(/([\w-]+): (\w+)/g),
        ].map((found) => [found[1], found[2]]),
      );
    expect(rightsOf(build)).toEqual({ contents: "read" });
    expect(gate).toMatch(/^permissions: \{\}$/m);
    const jobs = jobsOf(gate);
    expect(Object.keys(jobs)).toEqual(["find", "gate", "publish"]);
    // No job may both set a status and change a branch.
    expect(rightsOf(jobs.publish ?? "")).toEqual({
      actions: "read",
      contents: "write",
      pages: "write",
      "pull-requests": "read",
    });
    expect(jobs.publish).toContain("vars.DESIGN_REVIEW_PAGES != ''");
    // A person without GitHub Pages builds the page from this file.
    expect(jobs.gate).not.toContain("DESIGN_REVIEW_PAGES != ''");
    expect(rightsOf(jobs.find ?? "")).toEqual({
      "pull-requests": "read",
      statuses: "read",
    });
    expect(rightsOf(jobs.gate ?? "")).toEqual({
      contents: "read",
      "pull-requests": "read",
      statuses: "write",
    });
    for (const job of [...Object.values(jobs), ...Object.values(jobsOf(build))])
      expect(job).toMatch(/^ {4}timeout-minutes: \d+$/m);
    expect(jobs.gate).toMatch(/^ {4}timeout-minutes: 15$/m);
  });

  it("use no cache, no stored token and only pinned actions", () => {
    for (const text of Object.values(texts())) {
      expect(text).not.toMatch(/actions\/cache|^\s*cache:/m);
      const uses = [...text.matchAll(/\buses: (.+)$/gm)].map(
        ([, name]) => name,
      );
      expect(uses.length).toBeGreaterThan(1);
      for (const name of uses)
        expect(name).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40} # v\d/);
      for (const job of Object.values(jobsOf(text)))
        for (const { text: step } of stepsOf(job)) {
          if (step.includes("actions/checkout@"))
            expect(step).toContain("persist-credentials: false");
          if (step.includes("actions/setup-node@"))
            expect(step).toContain("package-manager-cache: false");
          if (step.includes("setup-bun@"))
            expect(step).toContain("no-cache: true");
        }
    }
  });

  it("run no script of a package in the jobs with rights", () => {
    const { gate, build } = texts();
    const installs = [...gate.matchAll(/^ +run: (.*(?:install|ci).*)$/gm)].map(
      (found) => found[1],
    );
    expect(installs).toHaveLength(2);
    for (const install of installs)
      expect(install).toMatch(/--ignore-scripts|--mode=skip-build/);
    if (packageManager === "bun")
      for (const name of ["gate", "publish"])
        expect(jobsOf(gate)[name]).toContain("setup-bun@");
    expect(gate).not.toMatch(/design-kit bundle|download-artifact/);
    expect(build).not.toMatch(/--ignore-scripts|skip-build/);
  });

  it("build the previews also when a step for the images fails", () => {
    const job = jobsOf(texts().build).build ?? "";
    const steps = stepsOf(job);
    const names = steps.map((step) => step.name);
    const forImages = steps.slice(
      names.indexOf("Install the packages") + 1,
      names.indexOf("Build the Storybook of each app"),
    );
    expect(forImages.map((step) => step.name)).toEqual([
      "Check out the merge base",
      "Move the merge base out of the pull request",
      "Install the merge base",
      "Build the Storybook of the merge base",
      "Install the browser for the images",
    ]);
    const minutesOf = (text: string) =>
      Number(/^ +timeout-minutes: (\d+)$/m.exec(text)?.[1] ?? 0);
    for (const { text } of forImages)
      expect(text).toMatch(/^ {8}continue-on-error: true$/m);
    // No app starts with its images after 15 minutes, and one takes 5 at most.
    const minutes = forImages.reduce(
      (sum, step) => sum + minutesOf(step.text),
      15 + 5,
    );
    expect(minutes).toBe(45);
    // The previews keep the rest.
    expect(minutesOf(job)).toBe(minutes + 45);
    const others = steps.filter((step) => !forImages.includes(step));
    for (const { text } of others) expect(text).not.toContain("continue-on-");
    const runOf = (name: string) =>
      steps.find((step) => step.name === name)?.run;
    expect(runOf("Install the merge base")).toBe(runOf("Install the packages"));
  });

  it("give the token only to steps that need it", () => {
    const { gate, build } = texts();
    const withToken = [gate, build].flatMap((text) =>
      Object.values(jobsOf(text)).flatMap((job) =>
        stepsOf(job)
          .filter((step) => step.text.includes("github.token"))
          .map((step) => step.name),
      ),
    );
    expect(withToken).toEqual([
      "Find the number",
      "End an old success",
      "Fetch the files of the pull request as data",
      "Check the design review",
      "Download the build and the results of the check",
      "Publish the previews, and remove those of closed pull requests",
      "Find the merge base",
    ]);
  });
});

// The job runs on Linux, and Windows has no such script.
const itOnUnix = it.skipIf(process.platform === "win32");
const [HEAD, BASE] = ["a".repeat(40), "b".repeat(40)];

/** Runs a step of the build in a repository with these apps, as GitHub does. */
function runBuildStep(step: string, apps: string[], before = "") {
  const temp = join(folder, "temp");
  const programs = join(folder, "programs");
  mkdirSync(temp);
  mkdirSync(programs);
  // It stands for the package manager, and one app has no Storybook.
  writeFileSync(
    join(programs, "npx"),
    `#!/bin/sh\necho "$PWD $*" >> "$RUNNER_TEMP/calls"\ncase "$PWD" in */broken) exit 1;; esac\n`,
    { mode: 0o755 },
  );
  for (const app of apps) {
    mkdirSync(join(folder, "apps", app), { recursive: true });
    writeFileSync(join(folder, "apps", app, "design-kit.json"), "{}");
  }
  execFileSync("git", ["-C", folder, "add", "apps"]);
  const script = stepsOf(jobsOf(render("npm").build.content).build ?? "").find(
    ({ name }) => name === step,
  )?.run;
  const { status, stdout, stderr } = spawnSync(
    "bash",
    [
      ...["--noprofile", "--norc", "-eo", "pipefail", "-c"],
      `${before}\n${script ?? "exit 9"}`,
    ],
    {
      ...{ cwd: folder, encoding: "utf8" },
      env: {
        ...process.env,
        ...{ RUNNER_TEMP: temp, HEAD, BASE },
        PATH: `${programs}:${process.env.PATH ?? ""}`,
      },
    },
  );
  expect(stderr).toBe("");
  const calls = readFileSync(join(temp, "calls"), "utf8");
  return { status, stdout, calls, temp };
}

itOnUnix("builds the other apps of the merge base when one fails", () => {
  const { status, stdout, calls, temp } = runBuildStep(
    "Build the Storybook of the merge base",
    ["broken", "web"],
  );
  expect(status).toBe(0);
  expect(stdout).toContain("::warning::");
  expect(calls).toContain(
    `/apps/web --no -- design-kit bundle --out ${temp}/base-bundle/apps--web --head ${BASE}\n`,
  );
});

itOnUnix.each([
  ["with images", 0, " --images --base-bundle TEMP/base-bundle/apps--web"],
  ["without images after 15 minutes", 900, ""],
])("builds the previews %s", (_, seconds, images) => {
  const { status, calls, temp } = runBuildStep(
    "Build the Storybook of each app",
    ["web"],
    `SECONDS=${seconds}`,
  );
  expect(status).toBe(0);
  expect(calls).toBe(
    `${folder}/apps/web --no -- design-kit bundle --out ${temp}/bundle/apps--web --head ${HEAD} --base ${BASE}${images.replace("TEMP", temp)}\n`,
  );
});

describe("A comment", () => {
  /** Runs the condition of the first job as GitHub reads it. */
  const starts = (action: string, body: string, before?: string): boolean => {
    const find = jobsOf(render("npm").gate.content).find ?? "";
    const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(find)?.[1] ?? "";
    const code = condition
      .replace(/github[.\w]+/g, (path) => path.replaceAll(".", "?."))
      .replace(/'([^']*)'/g, (_, text: string) => JSON.stringify(text));
    const event = {
      ...{ action, comment: { body } },
      issue: { state: "open", pull_request: {} },
      ...(before !== undefined && { changes: { body: { from: before } } }),
    };
    const result: unknown = runInNewContext(code, {
      github: { event_name: "issue_comment", event },
      // It ignores the case, and a missing value is an empty text.
      contains: (text: string | undefined, part: string) =>
        (text ?? "").toLowerCase().includes(part.toLowerCase()),
    });
    return Boolean(result);
  };
  const block = (text: string, mark = "```json") =>
    `Hello\n\n${mark}\n${text}\n${mark.slice(0, 3)}\n`;
  const key = [..."designKitReview"]
    .map((letter) => `\\u00${letter.charCodeAt(0).toString(16)}`)
    .join("");

  it.each([
    ["a whole one", block('{ "designKitReview": 1, "items": [] }')],
    ["one with another version", block('{ "designKitReview": 9 }')],
    ["one without an end", '```json\n{ "designKitReview": 1, "items": ['],
    ["broken JSON", block("{ designKitReview: 1, }")],
    ["another fence", block('{ "designKitReview": 1 }', "~~~ JSON")],
    ["a key with one code", block('{ "design\\u004BitReview": 1 }')],
    ["a key with only codes", block(`{ "${key}": 1, "items": [] }`)],
    ["one in HTML", `<!--\n${block('{ "designKitReview": 1 }')}-->`],
  ])("starts a check when it has a review: %s", (_, body) => {
    // The parser and the condition have to agree on this.
    expect(readRecord(body).kind).not.toBe("none");
    expect(starts("created", body)).toBe(true);
    expect(starts("edited", body, "Nice!")).toBe(true);
    expect(starts("edited", "Nice!", body)).toBe(true);
    expect(starts("deleted", body)).toBe(true);
  });

  it.each([
    "Nice!",
    "",
    "What is designKitReview?",
    "The path is C:\\users\\ada.",
    block('{ "name": "web" }'),
  ])("starts none without a review: %j", (body) => {
    expect(readRecord(body).kind).toBe("none");
    expect(starts("created", body)).toBe(false);
    expect(starts("edited", body, "Hello")).toBe(false);
    expect(starts("deleted", body)).toBe(false);
  });
});

it("uses the program of the package manager", () => {
  const gateWith = (packageManager: PackageManager) =>
    render(packageManager).gate.content;
  expect(gateWith("npm")).toContain("npx --no -- design-kit gate");
  expect(gateWith("pnpm")).toContain("pnpm exec design-kit gate");
  expect(gateWith("yarn")).toContain("--mode=skip-build");
  expect(gateWith("bun")).toContain("bunx --no-install design-kit gate");
  writeFileSync(join(folder, "yarn.lock"), "# yarn lockfile v1\n");
  expect(gateWith("yarn")).toContain("--frozen-lockfile --ignore-scripts");
});

it("puts the files at the root of the repository", () => {
  mkdirSync(join(folder, "apps/web"), { recursive: true });
  expect(render("npm").gate.path).toBe(".github/workflows/design-review.yml");
  const inApp = render("npm", "apps/web");
  expect(inApp.build.path).toBe("../../.github/workflows/design-build.yml");
  // Two apps share the file, so nothing in it is about one of them.
  expect(inApp.gate.content).toBe(render("npm").gate.content);
});
