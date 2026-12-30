import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS, type DesignKitConfig } from "../../src/core/config";
import { pageAt } from "../../src/review/site";
import { readPages } from "../../src/review/site-pages";

let app: string;
beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-pages-"));
});
afterEach(() => rmSync(app, { recursive: true, maxRetries: 5 }));

function write(files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(app, file)), { recursive: true });
    writeFileSync(join(app, file), text);
  }
}
const read = (
  framework: DesignKitConfig["framework"],
  pages?: Record<string, string>,
) =>
  readPages(app, {
    framework,
    paths: {
      ...DEFAULT_PATHS,
      theme: "src/app.css",
      routes: framework === "vite" ? "src/routes" : "src/app",
    },
    ...(pages && { review: { pages } }),
  }) ?? [];
const routes = (...args: Parameters<typeof read>) =>
  read(...args).map(({ route }) => route);

const route = (id: string, options = "{ component: Page }") =>
  `import { createFileRoute, redirect } from "@tanstack/react-router";
export const Route = createFileRoute(${JSON.stringify(id)})(${options});
function Page() { return <main /> }
`;

describe("the page of an address", () => {
  const names = ["about", "$id", "$"];
  const pageOf = (path: string) =>
    pageAt(read(isVite ? "vite" : "vinext"), path)?.route;
  let isVite = true;

  it("is the one that TanStack Router opens", () => {
    isVite = true;
    write(
      Object.fromEntries(
        names.map((name) => [
          `src/routes/check.${name}.tsx`,
          route(`/check/${name}`),
        ]),
      ),
    );
    expect(pageOf("/check/about")).toBe("/check/about");
    expect(pageOf("/check/ABOUT?tab=1")).toBe("/check/about");
    expect(pageOf("/check/7")).toBe("/check/$id");
    expect(pageOf("/check/a%2Fb")).toBe("/check/$id");
    expect(pageOf("/check/a/b")).toBe("/check/$");
    expect(pageOf("/check/%E0")).toBe("/check/$id");
  });

  it("is the one that vinext opens", () => {
    isVite = false;
    const page = "export default function Page() { return <main /> }";
    write({
      "src/app/check/about/page.tsx": page,
      "src/app/check/[id]/page.tsx": page,
      "src/app/check/[...all]/page.tsx": page,
    });
    expect(pageOf("/check/about")).toBe("/check/about");
    expect(pageOf("/check/ABOUT")).toBe("/check/[id]");
    expect(pageOf("/check/a%2Fb")).toBe("/check/[id]");
    expect(pageOf("/check/a/b")).toBe("/check/[...all]");
  });
});

describe("the routes of TanStack Router", () => {
  it("has none without a routes folder", () => {
    expect(read("vite")).toEqual([]);
  });

  it("reads the start page, folders, dots and parameters", () => {
    write({
      "src/routes/__root.tsx":
        'import { createRootRoute } from "@tanstack/react-router"; export const Route = createRootRoute({});',
      "src/routes/index.tsx": route("/"),
      "src/routes/design/mybyte.$page.tsx": route("/design/mybyte/$page"),
      "src/routes/audit-log.tsx": route("/audit-log"),
      "src/routes/docs/$.tsx": route("/docs/$"),
      "src/routes/-parts/card.tsx": "export function Card() { return null }",
      "src/routes/index.test.tsx": 'it("works", () => {});',
    });
    expect(read("vite", { "/docs/$": "/docs/a/b" })).toEqual([
      {
        ...{ route: "/", name: "Home", path: "/" },
        ignoresCase: true,
        file: "src/routes/index.tsx",
        files: ["src/routes/index.tsx", "src/routes/__root.tsx"],
      },
      {
        ...{ route: "/audit-log", name: "Audit log", path: "/audit-log" },
        ignoresCase: true,
        file: "src/routes/audit-log.tsx",
        files: ["src/routes/audit-log.tsx", "src/routes/__root.tsx"],
      },
      {
        ...{ route: "/design/mybyte/$page", name: "$page", path: null },
        ignoresCase: true,
        file: "src/routes/design/mybyte.$page.tsx",
        files: ["src/routes/design/mybyte.$page.tsx", "src/routes/__root.tsx"],
      },
      {
        ...{ route: "/docs/$", name: "$", path: "/docs/a/b" },
        ignoresCase: true,
        file: "src/routes/docs/$.tsx",
        files: ["src/routes/docs/$.tsx", "src/routes/__root.tsx"],
      },
    ]);
  });

  it("leaves groups and pathless layouts out of the path", () => {
    write({
      "src/routes/_app.tsx": route("/_app"),
      "src/routes/_app/(team)/people.tsx": route("/_app/(team)/people"),
      "src/routes/people_.$id.edit.tsx": route("/people_/$id/edit"),
    });
    const pages = read("vite", { "/people/$id/edit": "/people/7/edit" });
    expect(pages.map(({ route, path }) => [route, path])).toEqual([
      ["/people", "/people"],
      ["/people/$id/edit", "/people/7/edit"],
    ]);
    expect(pages[0]?.files).toEqual([
      "src/routes/_app/(team)/people.tsx",
      "src/routes/_app.tsx",
    ]);
    // The underscore after a name keeps the page out of that layout.
    expect(pages[1]?.files).toEqual(["src/routes/people_.$id.edit.tsx"]);
  });

  it("lists a layout once, by its index page", () => {
    write({
      "src/routes/events.tsx": route("/events"),
      "src/routes/events/index.tsx": route("/events/"),
      "src/routes/events/$id.tsx": route("/events/$id"),
      "src/routes/events/$id.lazy.tsx": route("/events/$id").replaceAll(
        "createFileRoute",
        "createLazyFileRoute",
      ),
    });
    expect(read("vite").map(({ route, files }) => [route, files])).toEqual([
      ["/events", ["src/routes/events/index.tsx", "src/routes/events.tsx"]],
      [
        "/events/$id",
        [
          "src/routes/events/$id.tsx",
          "src/routes/events/$id.lazy.tsx",
          "src/routes/events.tsx",
        ],
      ],
    ]);
  });

  it("gives the file with the component first", () => {
    write({
      "src/routes/$id.tsx": route("/$id", "{ loader: () => load() }"),
      "src/routes/$id.lazy.tsx": route("/$id").replaceAll(
        "createFileRoute",
        "createLazyFileRoute",
      ),
    });
    expect(read("vite")[0]).toMatchObject({
      file: "src/routes/$id.lazy.tsx",
      files: ["src/routes/$id.lazy.tsx", "src/routes/$id.tsx"],
    });
  });

  it("opens a route with only optional parameters without them", () => {
    write({ "src/routes/{-$lang}/news.tsx": route("/{-$lang}/news") });
    expect(read("vite")[0]?.path).toBe("/news");
  });

  it("leaves out API routes and clear redirects", () => {
    write({
      "src/routes/index.tsx": route(
        "/",
        "{ beforeLoad: () => { throw redirect({ to: '/home' }) } }",
      ),
      "src/routes/old.tsx": route(
        "/old",
        "{ loader() { throw redirect({ to: '/new' }) }, component: Page }",
      ),
      "src/routes/api/me.ts": route(
        "/api/me",
        "{ server: { handlers: { GET: () => new Response() } } }",
      ),
      "src/routes/account.tsx": route(
        "/account",
        "{ beforeLoad: ({ context }) => { if (!context.user) throw redirect({ to: '/login' }) }, component: Page }",
      ),
      "src/routes/both.tsx": route(
        "/both",
        "{ server: { handlers: {} }, component: Page }",
      ),
    });
    expect(routes("vite")).toEqual(["/account", "/both"]);
  });

  it("gives a path to the page that the router opens", () => {
    const ids = ["$", "$id", "{-$tab}", "{$name}.txt", "new"];
    write(
      Object.fromEntries(
        ids.map((id) => [`src/routes/a.${id}.tsx`, route(`/a/${id}`)]),
      ),
    );
    const pages = read("vite");
    const at = (path: string) => pageAt(pages, path)?.route;
    expect(at("/a/new")).toBe("/a/new");
    expect(at("/a/x.txt")).toBe("/a/{$name}.txt");
    expect(at("/a/7")).toBe("/a/$id");
    expect(at("/a")).toBe("/a/{-$tab}");
    expect(at("/a/7/8")).toBe("/a/$");
  });

  it("leaves out a file that the router ignores", () => {
    write({
      "src/routes/-hidden.tsx": route("/hidden"),
      "src/routes/-old/page.tsx": route("/old/page"),
      "src/routes/well-known.tsx": route("/well-known"),
    });
    expect(routes("vite")).toEqual(["/well-known"]);
  });

  it("leaves out a layout whose index redirects", () => {
    write({
      "src/routes/dashboard.tsx": route("/dashboard"),
      "src/routes/dashboard.index.tsx": route(
        "/dashboard/",
        "{ beforeLoad: () => { throw redirect({ to: '/about' }) } }",
      ),
      "src/routes/dashboard.team.tsx": route("/dashboard/team"),
    });
    const pages = read("vite");
    expect(pages.map(({ route }) => route)).toEqual(["/dashboard/team"]);
    expect(pages[0]?.files).toContain("src/routes/dashboard.tsx");
  });

  it("skips a file that does not parse", () => {
    write({ "src/routes/broken.tsx": 'createFileRoute("/broken")({' });
    expect(() => read("vite")).not.toThrow();
  });
});

const PAGE = "export default function Page() { return <main /> }";

describe("the routes of vinext", () => {
  it("reads groups, layouts, parameters and catch-all routes", () => {
    write({
      "src/app/layout.tsx": "",
      "src/app/not-found.tsx": PAGE,
      "src/app/opengraph-image.tsx": PAGE,
      "src/app/(site)/layout.tsx": "",
      "src/app/(site)/page.tsx": PAGE,
      "src/app/(site)/docs/[project]/[...slug]/page.tsx": PAGE,
      "src/app/(site)/dashboard/page.tsx": PAGE,
      "src/app/(site)/dashboard/page.test.tsx": PAGE,
      "src/app/(site)/events/[slug]/page.tsx": PAGE,
      "src/app/(site)/events/calendar.ics/route.ts": "",
      "src/app/(api)/me/route.ts": "",
      "src/app/(terminal)/terminal/[[...path]]/route.ts": "",
      "src/app/wiki/[[...path]]/page.jsx": PAGE,
      "src/app/_parts/page.tsx": PAGE,
      "src/app/feed/@modal/page.tsx": PAGE,
      "src/app/feed/(.)photo/page.tsx": PAGE,
    });
    expect(
      read("vinext", { "/events/[slug]": "/events/hack-night" }).map(
        ({ route, name, path }) => [route, name, path],
      ),
    ).toEqual([
      ["/", "Home", "/"],
      ["/dashboard", "Dashboard", "/dashboard"],
      ["/docs/[project]/[...slug]", "[...slug]", null],
      ["/events/[slug]", "[slug]", "/events/hack-night"],
      ["/wiki/[[...path]]", "[[...path]]", "/wiki"],
    ]);
    expect(read("vinext")[0]?.files).toEqual([
      "src/app/(site)/page.tsx",
      "src/app/(site)/layout.tsx",
      "src/app/layout.tsx",
    ]);
  });

  it("gives a path to the page that the router opens", () => {
    write({
      "src/app/a/[...path]/page.tsx": PAGE,
      "src/app/a/[id]/page.tsx": PAGE,
      "src/app/a/new/page.tsx": PAGE,
    });
    const pages = read("vinext");
    const at = (path: string) => pageAt(pages, path)?.route;
    expect(at("/a/new")).toBe("/a/new");
    expect(at("/a/7")).toBe("/a/[id]");
    expect(at("/a/7/8")).toBe("/a/[...path]");
  });

  it("leaves out only a page that always redirects", () => {
    write({
      "src/app/old/page.tsx":
        'import { redirect } from "next/navigation"; export default function Page() { redirect("/new") }',
      "src/app/older/page.tsx":
        'import { permanentRedirect } from "next/navigation"; export default async () => permanentRedirect("/new")',
      "src/app/deletion/page.tsx":
        'import { redirect } from "next/navigation"; export default function Page() { if (!pending()) redirect("/profile"); return <main /> }',
      "src/app/consent/page.tsx":
        'import { redirect } from "next/navigation"; export default function Page() { if (ok()) return <main />; redirect("/profile") }',
    });
    expect(routes("vinext")).toEqual(["/consent", "/deletion"]);
  });
});
