// Runs the browser checks of "design-kit review" in a copy of a fixture:
//
//   node scripts/browser-checks.mjs <fixture> [check...] [--tarball <path>]
//     [--screenshots <folder>]
//
// It installs the packed kit as fixture.mjs does, sets the app up with
// "design-kit init", and runs each check, also after one has failed. Without
// names it runs all of them.
//
// The kit's Chromium must be installed: playwright install --only-shell chromium
import { once } from "node:events";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fixtures, withFixture } from "./fixture-app.mjs";

/**
 * To add a check, add its script here. The script gets the folder of the app,
 * these arguments, a free --port and a folder for --screenshots. The frame
 * check ignores --port and finds free ports itself.
 */
const checks = {
  studio: ["review-check.mjs"],
  frame: ["review-frame-check.mjs", "src/components"],
  approval: ["review-approval-check.mjs"],
  comments: ["review-comments-check.mjs"],
  site: ["review-site-check.mjs"],
  bundle: ["review-bundle-check.mjs"],
  page: ["review-page-check.mjs"],
};

const names = Object.keys(checks);
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { tarball: { type: "string" }, screenshots: { type: "string" } },
});
const [name, ...chosen] = positionals;
if (!fixtures.includes(name) || !chosen.every((one) => names.includes(one))) {
  console.error(
    `Usage: node scripts/browser-checks.mjs <${fixtures.join("|")}> [${names.join("|")}...] [--tarball <path>] [--screenshots <folder>]`,
  );
  process.exit(2);
}

/** Port 4400 may belong to a studio that someone uses. */
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return String(port);
}

await withFixture(
  name,
  values.tarball,
  async ({ appDir, packageManager, run, commit }) => {
    // Starter components come from the network, and no check needs one.
    const init = ["design-kit", "init", "--yes", "--components", "none"];
    run([...packageManager, "exec", ...init]);
    commit("Set up Design-Kit");
    // Init adds the newest Playwright, which can need another Chromium than the
    // one of the kit.
    const install = ["playwright", "install", "--only-shell", "chromium"];
    run([...packageManager, "exec", ...install]);

    const failed = [];
    for (const check of chosen.length > 0 ? chosen : names) {
      const [script, ...args] = checks[check];
      const start = Date.now();
      try {
        // As `yarn design-kit review` does, this puts the package manager of
        // the fixture first. An approval runs the app's checks with it, and the
        // computer may have another Yarn, which refuses the project.
        run([
          ...[...packageManager, "exec", process.execPath],
          join(import.meta.dirname, script),
          appDir,
          ...args,
          ...["--port", await freePort()],
          ...(values.screenshots
            ? ["--screenshots", join(resolve(values.screenshots), check)]
            : []),
        ]);
      } catch (error) {
        console.error(error.message);
        failed.push(check);
      }
      const seconds = Math.round((Date.now() - start) / 1000);
      console.log(
        `== ${check}: ${failed.includes(check) ? "failed" : "passed"} in ${seconds} s`,
      );
    }
    if (failed.length > 0)
      throw new Error(`These browser checks failed: ${failed.join(", ")}.`);
  },
);
