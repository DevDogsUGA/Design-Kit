import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readThemeSwitch } from "../../src/review/site-theme";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});
function read(preview: string | null, name = "preview.ts") {
  const app = mkdtempSync(join(tmpdir(), "design-kit-theme-"));
  folders.push(app);
  mkdirSync(join(app, ".storybook"));
  if (preview !== null) writeFileSync(join(app, ".storybook", name), preview);
  return readThemeSwitch(app);
}

describe("the theme of a page", () => {
  it("is the class that the Storybook config sets", () => {
    expect(
      read(`export default createStorybookPreview({
        decorators: [withThemeByClassName({
          themes: { light: "", dark: "dark theme-dark" },
          defaultTheme: "light",
        })],
      });`),
    ).toEqual({
      ...{ parent: "html", attribute: "class" },
      values: { light: "", dark: "dark theme-dark" },
    });
  });

  it("is an attribute of the element that the config names", () => {
    expect(
      read(
        `const themes = [withThemeByDataAttribute<Renderer>({
          themes: { "Light": "day", Dark: "night" },
          parentSelector: "body",
          attributeName: "data-mode",
        })];`,
        "preview.tsx",
      ),
    ).toEqual({
      ...{ parent: "body", attribute: "data-mode" },
      values: { light: "day", dark: "night" },
    });
    expect(
      read(
        `withThemeByDataAttribute({ themes: { light: "light", dark: "dark" } })`,
      ),
    ).toMatchObject({ parent: "html", attribute: "data-theme" });
  });

  it("is unknown without such a decorator, or with values from elsewhere", () => {
    expect(read(null)).toBeNull();
    expect(read("export default createStorybookPreview();")).toBeNull();
    expect(read("withThemeByClassName({ themes })")).toBeNull();
    expect(
      read("withThemeByClassName({ themes: { a: 'b', dark: DARK } })"),
    ).toBeNull();
  });
});
