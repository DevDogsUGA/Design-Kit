/** Says whether a framework of Storybook builds with Vite. Safe in a browser. */
import { type DetectionHost, readJsonObject } from "../core/version";

/**
 * The package.json of the installed framework decides: one for Vite depends on
 * `@storybook/builder-vite`, or on a framework that does. `framework` can also be
 * the folder of the package, as in a config with `require.resolve`. Without an
 * installed package, the name decides.
 */
export function usesVite(
  host: DetectionHost,
  appDir: string,
  framework: string,
): boolean {
  const manifest = findManifest(host, host.path.resolve(appDir), framework);
  if (manifest === undefined) return hasViteName(framework);
  const names = ["dependencies", "peerDependencies"].flatMap((field) => {
    const packages = manifest[field];
    return typeof packages === "object" && packages !== null
      ? Object.keys(packages)
      : [];
  });
  return names.some(
    (name) => name === "@storybook/builder-vite" || hasViteName(name),
  );
}

const hasViteName = (name: string): boolean =>
  /(?:^|[/\\])(?:@storybook[/\\]sveltekit|(?:@storybook[/\\]|storybook-)[\w-]+-vite)$/.test(
    name.replace(/[/\\]+$/, ""),
  );

function findManifest(
  host: DetectionHost,
  appDir: string,
  framework: string,
): Record<string, unknown> | undefined {
  const { dirname, join } = host.path;
  const own = readJsonObject(host, join(framework, "package.json"));
  if (own && /^(?:[/\\]|[A-Za-z]:|\.)/.test(framework)) return own;
  for (let folder = appDir; ; folder = dirname(folder)) {
    const manifest = readJsonObject(
      host,
      join(folder, "node_modules", framework, "package.json"),
    );
    if (manifest || dirname(folder) === folder) return manifest;
  }
}
