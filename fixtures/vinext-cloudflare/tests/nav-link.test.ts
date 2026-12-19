import { createRequire } from "node:module";
import { createNextStorybookAliases } from "@devdogsuga/design-kit/storybook";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NavLink } from "~/ui/nav-link";

const require = createRequire(import.meta.url);

it("resolves both Next.js stubs in the packed kit", () => {
  const files = Object.values(createNextStorybookAliases()).map((id) =>
    require.resolve(id),
  );
  expect(files).toEqual([
    expect.stringMatching(/storybook-next-link\.js$/),
    expect.stringMatching(/storybook-next-navigation\.js$/),
  ]);
});

// vitest.config.ts uses the same aliases as .storybook/main.ts. The fixture does
// not install `next`, so this import works only through them.
it("renders a component that imports next/link and next/navigation", () => {
  const html = renderToStaticMarkup(
    createElement(NavLink, { href: "/", children: "Home" }),
  );
  expect(html).toContain('<a href="/" aria-current="page">Home</a>');
  expect(html).toContain("Path /, tab none");
});
