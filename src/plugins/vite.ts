/** TanStack Router with Vite or Vite+. */
import { listPackages } from "../core/paths";
import {
  alwaysRedirects,
  mentionsRedirect,
  type Node,
  openRouteFiles,
  type Ts,
  walk,
} from "./route-files";
import type { FoundPage, FrameworkPlugin } from "./types";

export const vitePlugin: FrameworkPlugin = {
  name: "vite",
  detect(appDir) {
    const packages = listPackages(appDir);
    return (
      ("vite" in packages || "vite-plus" in packages) &&
      ("@tanstack/react-router" in packages ||
        "@tanstack/react-start" in packages ||
        "@tanstack/router-plugin" in packages ||
        "@tanstack/router-vite-plugin" in packages)
    );
  },
  routes: "src/routes",
  pages: {
    ignoresCase: true,
    read(appDir, folder) {
      const { ts, files, read } = openRouteFiles(appDir, folder);
      return readFileRoutes(ts, files, read);
    },
  },
};

const segmentsOf = (route: string) => route.split("/").filter(Boolean);

/**
 * Its plugin writes the id of each route into the file, so nothing here has to
 * know how the names of files and folders make an id.
 */
function readFileRoutes(
  ts: Ts,
  files: readonly string[],
  read: (file: string) => Node,
): FoundPage[] {
  const root = files.filter((file) => /\/__root\.[jt]sx?$/.test(file));
  const byId = new Map<string, RouteFile[]>();
  for (const file of files) {
    // The router ignores a name that starts with "-".
    if (!/\.[jt]sx?$/.test(file) || file.includes("/-")) continue;
    const route = readRouteFile(ts, read(file), file);
    if (route) byId.set(route.id, [...(byId.get(route.id) ?? []), route]);
  }
  const pages = new Map<string, FoundPage & { id: string }>();
  // The index page of a folder sorts after the layout, and replaces it.
  for (const id of [...byId.keys()].sort()) {
    // The first file is the one that shows the page.
    const own = (byId.get(id) ?? []).sort(
      (a, b) =>
        Number(b.hasComponent) - Number(a.hasComponent) ||
        Number(a.isLazy) - Number(b.isLazy),
    );
    const [first, ...others] = own.map(({ file }) => file);
    const last = id.split("/").at(-1) ?? "";
    if (!first || isPathless(last)) continue;
    const route = `/${segmentsOf(id)
      .filter((segment) => !isPathless(segment))
      .map((segment) => segment.replace(/(?<=.)_$/, ""))
      .join("/")}`;
    if (!isPage(own)) {
      // An index that redirects leaves its layout without a page of its own.
      if (last === "" && pages.get(route)?.id === id.slice(0, -1))
        pages.delete(route);
      continue;
    }
    const layouts = [...byId.keys()]
      .filter((other) => other !== id && isInside(id, other))
      .sort((a, b) => b.length - a.length)
      .flatMap((other) => (byId.get(other) ?? []).map(({ file }) => file));
    pages.set(route, {
      id,
      route,
      files: [first, ...others, ...layouts, ...root],
    });
  }
  return [...pages.values()];
}

/** `_layout` and `(group)` are not in the address. */
const isPathless = (segment: string) => /^_|^\(.*\)$/.test(segment);
const isInside = (id: string, layout: string) =>
  !layout.endsWith("/") && id.startsWith(`${layout}/`);

interface RouteFile {
  id: string;
  file: string;
  isLazy: boolean;
  hasComponent: boolean;
  hasServer: boolean;
  /** Certain also counts when the route has a component. */
  redirects: "always" | "sometimes" | "never";
}

function isPage(files: readonly RouteFile[]): boolean {
  if (files.some(({ redirects }) => redirects === "always")) return false;
  if (files.some(({ hasComponent }) => hasComponent)) return true;
  return !files.some(
    ({ hasServer, redirects }) => hasServer || redirects === "sometimes",
  );
}

function readRouteFile(ts: Ts, source: Node, file: string): RouteFile | null {
  let found: RouteFile | null = null;
  walk(ts, source, (node) => {
    // createFileRoute("/events/$id")({ component: Page })
    if (found || !ts.isCallExpression(node)) return;
    const { expression } = node;
    const [id] = node.arguments;
    if (!ts.isIdentifier(expression) || !id || !ts.isStringLiteralLike(id))
      return;
    const isLazy = expression.text === "createLazyFileRoute";
    if (!isLazy && expression.text !== "createFileRoute") return;
    const call = node.parent;
    const options =
      ts.isCallExpression(call) && call.expression === node
        ? call.arguments[0]
        : undefined;
    const base = { id: id.text, file, isLazy };
    if (!options || !ts.isObjectLiteralExpression(options)) {
      found = {
        ...base,
        ...{ hasComponent: true, hasServer: false, redirects: "never" },
      };
      return;
    }
    const option = (name: string) =>
      options.properties.find(
        (property) =>
          property.name !== undefined &&
          (ts.isIdentifier(property.name) ||
            ts.isStringLiteral(property.name)) &&
          property.name.text === name,
      );
    const loaders = [option("beforeLoad"), option("loader")].filter(
      (value) => value !== undefined,
    );
    found = {
      ...base,
      hasComponent: option("component") !== undefined,
      hasServer: option("server") !== undefined,
      redirects: loaders.some((loader) => alwaysRedirects(ts, loader))
        ? "always"
        : loaders.some((loader) => mentionsRedirect(ts, loader))
          ? "sometimes"
          : "never",
    };
  });
  return found;
}
