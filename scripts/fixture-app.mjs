// A copy of a fixture with the packed kit, for fixture.mjs and
// browser-checks.mjs.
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
export const fixtures = readdirSync(fixturesDir);

/**
 * Copies the fixture to a temporary folder with its own git repository and
 * installs the tarball there. Without `tarball` it packs the kit. Then it calls
 * `action` and removes the folder. When a step fails, the folder stays, and the
 * process ends with the exit code of that step.
 */
export async function withFixture(name, tarball, action) {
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
  const run = (command, cwd = appDir) => runIn(cwd, command, env);
  const commit = (message) => {
    run(["git", "add", "--all"]);
    run(["git", "commit", "--quiet", "-m", message]);
  };

  try {
    let file;
    if (tarball) {
      const sourcePath = resolve(tarball);
      file = basename(sourcePath);
      copyFileSync(sourcePath, join(workDir, file));
    } else {
      run(["pnpm", "pack", "--pack-destination", workDir], root);
      file = readdirSync(workDir).find((entry) => entry.endsWith(".tgz"));
      if (!file) throw new Error("pnpm pack wrote no tarball.");
    }

    const fixtureDir = join(fixturesDir, name);
    for (const path of listFixtureFiles(fixtureDir, env)) {
      cpSync(join(fixtureDir, path), join(appDir, path));
    }

    const packageManager = readPackageManager(fixtureDir);
    run([
      ...packageManager,
      "add",
      "-D",
      `@devdogsuga/design-kit@file:../${file}`,
    ]);

    // Later checks compare the working tree with this commit.
    run(["git", "init", "--quiet"]);
    commit("Fixture with the packed kit");

    await action({ appDir, packageManager, run, commit });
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
}

/** Lists tracked and new files, and leaves out everything .gitignore names. */
function listFixtureFiles(fixtureDir, env) {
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
function readPackageManager(fixtureDir) {
  const manifest = JSON.parse(
    readFileSync(join(fixtureDir, "package.json"), "utf8"),
  );
  const [manager, version] = manifest.packageManager.split("@");
  // npm's "yarn" package stops at 1.x, and Node 26 no longer ships Corepack.
  return manager === "yarn"
    ? ["npx", "--yes", `--package=@yarnpkg/cli-dist@${version}`, "yarn"]
    : [manager];
}

function runIn(cwd, [command, ...commandArgs], env) {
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
