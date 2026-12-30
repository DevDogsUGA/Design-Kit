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
    ...{ root, waitMs: 12_000, now: () => time },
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
    expect(app.lookAfter(1000)).toEqual({
      kind: "changed",
      reason: "The package card changed from 1.0.0 to 2.0.0.",
    });
  });
  it("changed when one behind a listed one has another version", () => {
    const app = start();
    app.write("node_modules/deep/package.json", { version: "1.0.1" });
    app.write("package-lock.json", { at: 2, deep: "1.0.1" });
    app.lookAfter(0);
    expect(app.lookAfter(1000)).toEqual({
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
  it("are looked at again while an install has removed one", () => {
    const app = start();
    rmSync(join(app.root, "node_modules/deep"), { recursive: true });
    app.write("package-lock.json", { at: 2, more: true });
    app.lookAfter(0);
    expect(app.lookAfter(5000)).toEqual({ kind: "waiting" });
    expect(app.lookAfter(8000)).toEqual({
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
