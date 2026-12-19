/**
 * This module must stay free of `node:` imports and of semver. The /storybook
 * entry imports it, and Storybook loads that entry in the browser.
 */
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
  if (!isOlder(recordedVersion, installedVersion)) return null;
  return `design-kit.json was written by Design-Kit ${recordedVersion}, but ${installedVersion} is installed. Run "npx --no design-kit update".`;
}

const byNumber = new Intl.Collator("en", { numeric: true });

/** Semver order for versions that differ in number or in prerelease tag. */
function isOlder(a: string, b: string): boolean {
  const [coreA = "", preA] = split(a);
  const [coreB = "", preB] = split(b);
  const core = byNumber.compare(coreA, coreB);
  if (core !== 0) return core < 0;
  if (preA === undefined || preB === undefined) {
    return preA !== undefined && preB === undefined;
  }
  return byNumber.compare(preA, preB) < 0;
}

function split(
  version: string,
): [core: string, prerelease: string | undefined] {
  const release = version.split("+", 1)[0]!;
  const dash = release.indexOf("-");
  return dash === -1
    ? [release, undefined]
    : [release.slice(0, dash), release.slice(dash + 1)];
}
