import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createInstalledPackages } from "../../src/addon/installed";
import { canTakeOver, listExtensions } from "../../src/review/takeover";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

/** An app that lists `card`, which needs `deep`. The clock moves by hand. */
function start() {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "design-kit-packages-")),
  );
  roots.push(root);
  const write = (name: string, value: unknown) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), JSON.stringify(value));
  };
  write("package.json", { dependencies: { card: "1.0.0" } });
  write("package-lock.json", { at: 1 });
  write("node_modules/card/package.json", {
    version: "1.0.0",
    dependencies: { deep: "1.0.0" },
  });
  write("node_modules/deep/package.json", { version: "1.0.0" });
  let time = 0;
  const packages = createInstalledPackages({
    ...{ root, quietMs: 1000, now: () => time },
  });
  packages.follow(root);
  return {
    ...{ root, write, packages },
    lookAfter(ms: number) {
      time += ms;
      return packages.look();
    },
  };
}

describe("the installed packages", () => {
  it("keeps an installed change when it follows another workspace", () => {
    const app = start();
    app.write("node_modules/card/package.json", { version: "2.0.0" });
    app.write("package-lock.json", { at: 2 });
    app.write("parts/package.json", {});
    app.packages.follow(join(app.root, "parts"));
    expect(app.lookAfter(0)).toMatchObject({ kind: "waiting" });
    expect(app.lookAfter(1000)).toMatchObject({ kind: "changed" });
  });

  it("keeps watching installed files after their declaration is removed", () => {
    const app = start();
    app.write("package.json", { dependencies: {} });
    expect(app.lookAfter(0)).toEqual({ kind: "same" });
    app.write("node_modules/card/package.json", { version: "1.0.1" });
    expect(app.lookAfter(0)).toMatchObject({ kind: "waiting" });
    expect(app.lookAfter(1000)).toMatchObject({
      kind: "changed",
      reason: "The package card changed from 1.0.0 to 1.0.1.",
    });
  });

  it("detects a patch to a transitive file without a lockfile or manifest change", () => {
    const app = start();
    app.write("node_modules/deep/index.js", "Old code");
    const running = createInstalledPackages({
      root: app.root,
      waitMs: 12_000,
      quietMs: 0,
    });
    running.follow(app.root);
    app.write("node_modules/deep/index.js", "New code");
    expect(running.look()).toMatchObject({ kind: "changed" });
  });

  it("detects the entry of a paused install after Storybook has restarted", () => {
    const app = start();
    app.write("node_modules/card/index.js", "Old code");
    app.write("node_modules/card/package.json", { version: "2.0.0" });
    const restarted = createInstalledPackages({
      root: app.root,
      waitMs: 12_000,
      quietMs: 0,
    });
    restarted.follow(app.root);
    app.write("node_modules/card/index.js", "New code");
    expect(restarted.look()).toMatchObject({ kind: "changed" });
  });
  it("are the same without an install", () => {
    const app = start();
    expect(app.lookAfter(5000)).toEqual({ kind: "same" });
  });
  it("changed when a listed one has another version, after the install ends", () => {
    const app = start();
    app.write("node_modules/card/package.json", { version: "2.0.0" });
    expect(app.lookAfter(0)).toEqual({ kind: "waiting" });
    expect(app.lookAfter(900)).toEqual({ kind: "waiting" });
    app.write("package-lock.json", { at: 2, card: "2.0.0" });
    expect(app.lookAfter(200)).toEqual({ kind: "waiting" });
    expect(app.lookAfter(1000)).toMatchObject({
      kind: "changed",
      reason: "The package card changed from 1.0.0 to 2.0.0.",
    });
  });
  it("changed when one behind a listed one has another version", () => {
    const app = start();
    app.write("node_modules/deep/package.json", { version: "1.0.1" });
    app.write("package-lock.json", { at: 2, deep: "1.0.1" });
    app.lookAfter(0);
    expect(app.lookAfter(1000)).toMatchObject({
      kind: "changed",
      reason: "The package deep changed from 1.0.0 to 1.0.1.",
    });
  });
  it("changed when a link leads to another folder", () => {
    const app = start();
    for (const version of ["1.0.0", "1.1.0"])
      app.write(`node_modules/.pnpm/linked@${version}/package.json`, {
        version,
      });
    const link = join(app.root, "node_modules/linked");
    symlinkSync(
      join(app.root, "node_modules/.pnpm/linked@1.0.0"),
      link,
      "junction",
    );
    app.write("package.json", { dependencies: { card: "1", linked: "1" } });
    app.write("package-lock.json", { at: 2, linked: "1.0.0" });
    app.lookAfter(0);
    // It is new, so it changes nothing. From now on it counts.
    expect(app.lookAfter(1000)).toEqual({ kind: "same" });
    rmSync(link);
    symlinkSync(
      join(app.root, "node_modules/.pnpm/linked@1.1.0"),
      link,
      "junction",
    );
    app.lookAfter(0);
    expect(app.lookAfter(1000)).toMatchObject({
      reason: "The package linked changed from 1.0.0 to 1.1.0.",
    });
  });
  it("are the same when an install only adds one", () => {
    const app = start();
    app.write("node_modules/fresh/package.json", { version: "1.0.0" });
    app.write("package.json", { dependencies: { card: "1", fresh: "1" } });
    app.write("package-lock.json", { at: 2, fresh: "1.0.0" });
    app.lookAfter(0);
    expect(app.lookAfter(1000)).toEqual({ kind: "same" });
    expect(app.lookAfter(1000)).toEqual({ kind: "same" });
  });
  it("restart after the short delay when an install removes one", () => {
    const app = start();
    rmSync(join(app.root, "node_modules/deep"), { recursive: true });
    app.write("package-lock.json", { at: 2, more: true });
    app.lookAfter(0);
    expect(app.lookAfter(500)).toEqual({ kind: "waiting" });
    expect(app.lookAfter(500)).toMatchObject({
      kind: "changed",
      reason: "The package deep is gone.",
    });
  });
  it("count for a workspace package only when a preview has a file of it", () => {
    const app = start();
    app.write("parts/package.json", { dependencies: { own: "1.0.0" } });
    app.write("parts/node_modules/own/package.json", { version: "1.0.0" });
    app.packages.follow(join(app.root, "parts"));
    app.write("parts/node_modules/own/package.json", { version: "1.2.0" });
    app.lookAfter(0);
    expect(app.lookAfter(1000)).toMatchObject({ kind: "changed" });
  });
});

describe("rivals for extensionless imports", () => {
  it("counts extensions that the last viteFinal may have added", () => {
    const exts = listExtensions([".jsx"]);
    expect(canTakeOver("src/card.web.tsx", "src/card.tsx", exts)).toBe(true);
    for (const middle of ["stories", "test", "spec", "d"])
      expect(canTakeOver(`src/card.${middle}.tsx`, "src/card.tsx", exts)).toBe(
        false,
      );
  });
});
