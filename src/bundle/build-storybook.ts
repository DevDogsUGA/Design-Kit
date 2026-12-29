/** Runs the app's own `storybook build` for a bundle. */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopTree } from "../review/child-server";
import { fixScripts } from "../storybook/frame-addresses";
import { BUNDLE_ORIGIN_VARIABLE } from "../storybook/review-settings";

const OUTPUT_LINES = 30;

export type StorybookBuild =
  | { kind: "built" }
  | { kind: "stopped" }
  /** `output` has the last lines of Storybook's own output. */
  | { kind: "failed"; output: string };

/**
 * Storybook first deletes everything in `output`. Its messages go to stderr,
 * because stdout holds only the result of the command.
 */
export async function buildStorybook({
  appDir,
  program,
  output: folder,
  origin,
  signal,
}: {
  appDir: string;
  /** From `findStorybook`. */
  program: string;
  output: string;
  /** What the preview script answers: an origin, or `OWN_ORIGIN`. */
  origin: string;
  signal: AbortSignal;
}): Promise<StorybookBuild> {
  if (signal.aborted) return { kind: "stopped" };
  const child = spawn(
    process.execPath,
    [program, "build", "--output-dir", folder],
    {
      cwd: appDir,
      env: {
        ...process.env,
        // With "development" from the shell, Inspect would name minified
        // components and lines of built files as the source.
        NODE_ENV: "production",
        [BUNDLE_ORIGIN_VARIABLE]: origin,
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Storybook starts processes of its own. A group stops them together.
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  let text = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      text = (text + chunk.toString()).slice(-20_000);
    });
  let status: number | null = null;
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("close", (code) => {
      status = code;
      resolve(text.trim().split("\n").slice(-OUTPUT_LINES).join("\n"));
    });
  });
  const stop = () => void stopTree(child, exited);
  signal.addEventListener("abort", stop);
  // What it started can outlive it, and "close" would wait for that.
  child.once("exit", stop);
  try {
    const output = await exited;
    if (signal.aborted) return { kind: "stopped" };
    if (status !== 0) return { kind: "failed", output };
    // No hook of Storybook gets the finished page.
    const page = join(folder, "iframe.html");
    writeFileSync(page, fixScripts(readFileSync(page, "utf8")));
    return { kind: "built" };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
