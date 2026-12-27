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
