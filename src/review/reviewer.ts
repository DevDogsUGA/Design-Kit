/** The name that an approval file gets. */
import { type RunCommand, runCommand } from "../core/transaction";

/** Git's user.name in the app, or a text that says how to set it. */
export async function readReviewer(
  appDir: string,
  run: RunCommand = runCommand,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const { status, stdout, error } = await run("git", ["config", "user.name"], {
    cwd: appDir,
  });
  if (error) {
    return {
      ok: false,
      error: `Git did not start, so Design-Kit cannot read your name. ${error.message}`,
    };
  }
  const fix = 'Run git config --global user.name "Your Name".';
  const name = status === 0 ? stdout.trim() : "";
  if (name === "") return { ok: false, error: `Git has no user name. ${fix}` };
  // The approval file is public, so an address must not end up in it.
  if (/\S@\S/.test(name)) {
    return {
      ok: false,
      error: `Git's user.name holds an email address, and approval files never store one. ${fix}`,
    };
  }
  return { ok: true, name };
}
