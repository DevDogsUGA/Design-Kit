import { describe, expect, it } from "vitest";
import { pageAt, pagesOf, type SitePage } from "../../src/review/site";
import {
  exampleLine,
  filterTree,
  listTree,
} from "../../src/review/ui/site-tree";

const page = (route: string, change: Partial<SitePage> = {}): SitePage => ({
  route,
  name: route.split("/").at(-1) || "Home",
  file: "src/page.tsx",
  path: route,
  item: null,
  uses: [],
  ...change,
});
const routeAt = (path: string, ...routes: string[]) =>
  pageAt(
    routes.map((route) => page(route)),
    path,
  )?.route ?? null;

describe("the page of a path", () => {
  it("ignores the query, the hash and a slash at the end", () => {
    expect(routeAt("/events/?tab=map#top", "/", "/events")).toBe("/events");
    expect(routeAt("/?a=1", "/", "/events")).toBe("/");
    expect(routeAt("/other", "/", "/events")).toBeNull();
  });

  it("reads the parameters of both routers", () => {
    expect(routeAt("/events/new", "/events/new", "/events/$id")).toBe(
      "/events/new",
    );
    expect(routeAt("/events/8", "/events/new", "/events/$id")).toBe(
      "/events/$id",
    );
    expect(routeAt("/events/8", "/events/[id]")).toBe("/events/[id]");
    expect(routeAt("/events/8/edit", "/events/[id]")).toBeNull();
    expect(routeAt("/feed.xml", "/{$name}.xml")).toBe("/{$name}.xml");
    expect(routeAt("/feedAxml", "/{$name}.xml")).toBeNull();
    expect(routeAt("/a%20b", "/a b")).toBe("/a b");
  });

  it("reads optional and catch-all parameters", () => {
    expect(routeAt("/about", "/{-$lang}/about")).toBe("/{-$lang}/about");
    expect(routeAt("/en/about", "/{-$lang}/about")).toBe("/{-$lang}/about");
    expect(routeAt("/docs/a/b", "/docs/[...path]")).toBe("/docs/[...path]");
    expect(routeAt("/docs", "/docs/[...path]")).toBeNull();
    expect(routeAt("/docs", "/docs/[[...path]]")).toBe("/docs/[[...path]]");
    expect(routeAt("/docs/a/b", "/docs/$")).toBe("/docs/$");
  });

  it("reads a path that no browser can decode", () => {
    expect(routeAt("/%E0%A4%A", "/")).toBeNull();
  });
});

it("lists the pages that show an item", () => {
  const pages = [
    page("/", { item: "home" }),
    page("/a", { uses: ["card", "home"] }),
    page("/b"),
  ];
  const routes = (item: string) => pagesOf(item, pages).map((one) => one.route);
  expect(routes("home")).toEqual(["/", "/a"]);
  expect(routes("card")).toEqual(["/a"]);
  expect(routes("other")).toEqual([]);
});

describe("the tree of the pages", () => {
  const pages = [
    page("/"),
    page("/account/keys"),
    page("/events"),
    page("/events/$id", { path: "/events/7" }),
    page("/events/$id/edit", { path: null }),
    page("/events-old"),
  ];
  const shape = (rows: ReturnType<typeof listTree>) =>
    rows.map((row) => `${row.level} ${row.page.route}`);

  it("puts a page under the nearest page above it", () => {
    expect(shape(listTree(pages))).toEqual([
      "1 /",
      "1 /account/keys",
      "1 /events",
      "2 /events/$id",
      "3 /events/$id/edit",
      "1 /events-old",
    ]);
  });

  it("keeps the pages above a match, and starts at the match", () => {
    const found = filterTree(listTree(pages), " EDIT ");
    expect(shape(found.rows)).toEqual([
      "1 /events",
      "2 /events/$id",
      "3 /events/$id/edit",
    ]);
    expect(found.first).toBe(2);
  });

  it("finds a page by its path, and can find none", () => {
    const rows = listTree(pages);
    expect(filterTree(rows, "events/7").first).toBe(1);
    expect(filterTree(rows, "nothing").rows).toEqual([]);
    expect(filterTree(rows, "").rows).toHaveLength(6);
  });
});

it("suggests an example path for each kind of parameter", () => {
  const line = (route: string) => exampleLine({ route });
  expect(line("/events/$id/edit")).toBe('"/events/$id/edit": "/events/1/edit"');
  expect(line("/docs/[...path]")).toBe('"/docs/[...path]": "/docs/1"');
  expect(line("/{$name}.xml")).toBe('"/{$name}.xml": "/1.xml"');
  expect(line("/{-$lang}/a/[id]")).toBe('"/{-$lang}/a/[id]": "/a/1"');
});
