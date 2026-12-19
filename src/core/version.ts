/**
 * This module must stay free of static `node:` imports. The /storybook entry
 * imports it, and Storybook loads that entry in the browser. Both jsonc-parser
 * and semver are browser-safe.
 */
import { parse, type ParseError } from "jsonc-parser";
import semver from "semver";
import { version } from "../../package.json";

/** Version of the installed @devdogsuga/design-kit. */
export const KIT_VERSION: string = version;

/**
 * Returns the notice for a project whose `kitVersion` is behind the installed
 * package, or null when there is nothing to say. Callers print it to stderr.
 */
export function kitDriftNotice(
  recordedVersion: string,
  installedVersion: string = KIT_VERSION,
): string | null {
  const recorded = semver.valid(recordedVersion);
  const installed = semver.valid(installedVersion);
  if (!recorded || !installed || !semver.lt(recorded, installed)) return null;
  return `design-kit.json was written by Design-Kit ${recordedVersion}, but ${installedVersion} is installed. Run "npx --no design-kit update".`;
}

/**
 * Reads `kitVersion` from design-kit.json in `appDir` and returns the drift
 * notice. Returns null in a browser, when the file cannot be read, and when
 * DESIGN_KIT_NO_UPDATE_CHECK is "1". It never throws, because a missing notice
 * must not stop Storybook or a test run.
 */
export function readKitDriftNotice(appDir: string): string | null {
  if (typeof process === "undefined" || !process.getBuiltinModule) return null;
  if (process.env.DESIGN_KIT_NO_UPDATE_CHECK === "1") return null;
  try {
    const text = process
      .getBuiltinModule("node:fs")
      .readFileSync(`${appDir}/design-kit.json`, "utf8");
    const errors: ParseError[] = [];
    const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
    if (
      errors.length > 0 ||
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const recorded = (parsed as Record<string, unknown>).kitVersion;
    return typeof recorded === "string" ? kitDriftNotice(recorded) : null;
  } catch {
    return null;
  }
}
