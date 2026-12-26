// Runs one package script of a fixture against the packed kit:
//
//   pnpm fixture <fixture> <script> [--tarball <path>] [args...]
//
// It packs the kit (or reuses --tarball when given), copies the fixture to a
// temporary folder with its own git repository, installs the tarball with the
// fixture's package manager, commits, and runs the script. The folder stays
// behind when a step fails.
import { fixtures, withFixture } from "./fixture-app.mjs";

const rawArgs = process.argv.slice(2);
let tarball;
const positional = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--tarball") {
    tarball = rawArgs[i + 1];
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

await withFixture(name, tarball, ({ packageManager, run }) =>
  run([...packageManager, "run", script, ...args]),
);
