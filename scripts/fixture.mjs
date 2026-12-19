// Runs one package script of a fixture against the packed kit:
//
//   pnpm fixture <fixture> <script> [--tarball <path>] [args...]
//
// It packs the kit (or reuses --tarball when given), copies the fixture to a
// temporary folder with its own git repository, installs the tarball with the
// fixture's package manager, commits, and runs the script. The folder stays
// behind when a step fails.
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import spawn from "cross-spawn";

const root = resolve(import.meta.dirname, "..");
const fixturesDir = join(root, "fixtures");
const fixtures = readdirSync(fixturesDir);

const rawArgs = process.argv.slice(2);
let providedTarball;
const positional = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--tarball") {
    providedTarball = rawArgs[i + 1];
    i += 1;
  } else {
    positional.push(rawArgs[i]);
  }
}

const [name, script, ...args] = positional;
if (!name || !fixtures.includes(name) || !script) {
  console.error(
    `Usage: pnpm fixture <${fixtures.join("|")}> <script> [--tarball <path>] [args...]`,
  );
  process.exit(2);
}

const fixtureDir = join(fixturesDir, name);
const workDir = mkdtempSync(join(tmpdir(), `design-kit-${name}-`));
const appDir = join(workDir, "app");

// Every child process gets this git config in place of the user's, which may
// sign commits, run hooks, or ignore files such as AGENTS.md.
const gitConfig = join(workDir, "gitconfig");
writeFileSync(
  gitConfig,
  "[user]\nname = fixture\nemail = fixture@example.invalid\n[core]\nexcludesFile =\n",
);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  // Yarn refuses to change a lockfile in CI, and adding the tarball must.
  YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
};

try {
  let tarball;
  if (providedTarball) {
    const sourcePath = resolve(providedTarball);
    tarball = basename(sourcePath);
    copyFileSync(sourcePath, join(workDir, tarball));
  } else {
    run(root, ["pnpm", "pack", "--pack-destination", workDir]);
    tarball = readdirSync(workDir).find((file) => file.endsWith(".tgz"));
    if (!tarball) throw new Error("pnpm pack wrote no tarball.");
  }

  for (const file of listFixtureFiles()) {
    cpSync(join(fixtureDir, file), join(appDir, file));
  }

  const packageManager = readPackageManager();
  run(appDir, [
    ...packageManager,
    "add",
    "-D",
    `@devdogsuga/design-kit@file:../${tarball}`,
  ]);

  // Later checks compare the working tree with this commit.
  run(appDir, ["git", "init", "--quiet"]);
  run(appDir, ["git", "add", "--all"]);
  run(appDir, [
    "git",
    "commit",
    "--quiet",
    "-m",
    "Fixture with the packed kit",
  ]);

  run(appDir, [...packageManager, "run", script, ...args]);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  console.error(`The fixture is still in ${appDir}`);
  const code =
    typeof error === "object" &&
    error !== null &&
    "exitCode" in error &&
    typeof error.exitCode === "number"
      ? error.exitCode
      : 1;
  process.exit(code);
}
rmSync(workDir, {
  recursive: true,
  force: true,
  maxRetries: 3,
  retryDelay: 100,
});

/** Lists tracked and new files, and leaves out everything .gitignore names. */
function listFixtureFiles() {
  const result = spawn.sync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: fixtureDir, encoding: "utf8", env },
  );
  if (result.status !== 0) {
    const err = new Error("git ls-files failed.");
    err.exitCode = result.status ?? 1;
    throw err;
  }
  return result.stdout.split("\0").filter(Boolean);
}

/** Returns the command for the fixture's `packageManager` field. */
function readPackageManager() {
  const manifest = JSON.parse(
    readFileSync(join(fixtureDir, "package.json"), "utf8"),
  );
  const [manager, version] = manifest.packageManager.split("@");
  // npm's "yarn" package stops at 1.x, and Node 26 no longer ships Corepack.
  return manager === "yarn"
    ? ["npx", "--yes", `--package=@yarnpkg/cli-dist@${version}`, "yarn"]
    : [manager];
}

function run(cwd, [command, ...commandArgs]) {
  console.error(`\n$ ${command} ${commandArgs.join(" ")}`);
  const result = spawn.sync(command, commandArgs, {
    cwd,
    stdio: "inherit",
    env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const err = new Error(
      `"${command} ${commandArgs.join(" ")}" failed with ${result.signal ?? `exit code ${result.status}`}.`,
    );
    err.exitCode = result.status ?? 1;
    throw err;
  }
}
