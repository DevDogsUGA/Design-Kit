import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { STORAGE_SCRIPT } from "../../src/storybook/frame-storage";

const refuse = () => {
  throw new Error("The document is sandboxed.");
};
/** A page as in a frame with a `sandbox` that has no "allow-same-origin". */
const SANDBOXED = `
  const window = {};
  const document = {};
  for (const name of ["localStorage", "sessionStorage"])
    Object.defineProperty(window, name, { get: refuse, configurable: true });
  Object.defineProperty(document, "cookie", {
    get: refuse, set: refuse, configurable: true,
  });
`;
const run = (page: string, code: string): unknown =>
  runInNewContext(`${page}\n${STORAGE_SCRIPT}\n${code}`, { refuse });

describe("the storage of a preview without access to its origin", () => {
  it("works until the preview closes", () => {
    const text = run(
      SANDBOXED,
      `const { localStorage: store, sessionStorage: other } = window;
       store.setItem("theme", 1);
       store.setItem("size", "l");
       store.removeItem("size");
       const first = [
         store.getItem("theme"), store.getItem("size"), store.length,
         store.key(0), store.key(1), other.length,
       ];
       store.clear();
       JSON.stringify([...first, store.length]);`,
    );
    expect(text).toBe('["1",null,1,"theme",null,0,0]');
  });

  it("has each entry as a property too, as in a browser", () => {
    const text = run(
      SANDBOXED,
      `const { localStorage: store, sessionStorage: other } = window;
       store.theme = "dark";
       store["size"] = 2;
       store.setItem("getItem", "mine");
       const first = [
         store.getItem("theme"), store.size, store.length, store.absent ?? "none",
         "theme" in store, "absent" in store, "getItem" in store,
         Object.keys(store), { ...store }, typeof store.getItem,
         "theme" in other,
       ];
       delete store.theme;
       JSON.stringify([
         ...first, store.getItem("theme"), "theme" in store, store.length,
       ]);`,
    );
    expect(JSON.parse(String(text))).toEqual([
      ...["dark", "2", 3, "none", true, false, true],
      // The method wins over the entry with its name, and hides it.
      ["theme", "size"],
      { theme: "dark", size: "2" },
      ...["function", false, null, false, 2],
    ]);
  });

  it("reaches an entry with the name of a method only through a method", () => {
    const text = run(
      SANDBOXED,
      `const { localStorage: store } = window;
       store.setItem("getItem", "mine");
       delete store.getItem;
       JSON.stringify([
         Object.keys(store), Object.hasOwn(store, "getItem"),
         store.getItem("getItem"), store.key("00"), store.key("x"), store.key(1),
       ]);`,
    );
    expect(JSON.parse(String(text))).toEqual([
      ...[[], false, "mine", "getItem", "getItem", null],
    ]);
  });

  it("has an empty cookie that keeps nothing", () => {
    const code = 'document.cookie = "a=1"; document.cookie;';
    expect(run(SANDBOXED, code)).toBe("");
  });

  it("stays as it is where the browser allows it", () => {
    const page = `
      const window = { localStorage: "own", sessionStorage: "own" };
      const document = { cookie: "a=1" };`;
    expect(
      run(
        page,
        "window.localStorage + window.sessionStorage + document.cookie",
      ),
    ).toBe("ownowna=1");
  });
});
