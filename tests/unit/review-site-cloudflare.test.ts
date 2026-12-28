import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { walk } from "../../src/publish/files";
import { findRemoteBindings } from "../../src/review/site-cloudflare";

/** Windows needs a right for links. */
const onUnix = it.skipIf(process.platform === "win32");

/** `cache/design` stands in for the cache of the preview in that of the app. */
const CACHE = "cache/design/copy";

let app: string;
beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-cloudflare-")));
});
afterEach(() => rmSync(app, { recursive: true, maxRetries: 5 }));

function write(file: string, text: string) {
  mkdirSync(dirname(join(app, file)), { recursive: true });
  writeFileSync(join(app, file), text);
}

/** Stands in for Cloudflare's packages. Each function returns its options. */
function writePackages(devApi = "") {
  write("package.json", '{ "type": "module" }');
  write(
    "node_modules/@cloudflare/vite-plugin/package.json",
    '{ "type": "module", "exports": "./index.mjs" }',
  );
  write(
    "node_modules/@cloudflare/vite-plugin/index.mjs",
    `import { getPlatformProxy } from "wrangler";
export const cloudflare = (options) => ({ options, own: getPlatformProxy({ a: 1 }) });
export const other = "other";
`,
  );
  write(
    "node_modules/wrangler/package.json",
    '{ "main": "wrangler-dist/cli.js" }',
  );
  write(
    "node_modules/wrangler/wrangler-dist/cli.js",
    `exports.getPlatformProxy = (options) => options;
exports.version = "4";
${devApi}`,
  );
}

/** Each way to start a Worker ends in `set`, as in wrangler. */
const DEV_API = `
class Config {
  set(input, ...rest) { this.input = input; this.rest = rest; }
  patch(input) { this.input = { ...this.input, ...input }; }
}
class DevEnv { config = new Config(); }
async function startWorker(input) {
  const { config } = new DevEnv();
  config.set(input, true);
  return {
    config,
    setConfig: (next) => config.set(next),
    patchConfig: (next) => config.patch(next),
  };
}
exports.unstable_DevEnv = DevEnv;
exports.unstable_startWorker = startWorker;
exports.unstable_dev = (entrypoint, { local, config }) =>
  startWorker({ entrypoint, config, dev: { remote: !local, port: 1 } });
exports.startRemoteProxySession = async () => "session";
exports.maybeStartOrUpdateRemoteProxySession = async () => "session";
`;

/**
 * Runs the config of an app in a process of its own, as the site preview does,
 * because the change to Node's imports has no end. Returns what the config
 * exports and the error of the check.
 */
function run(
  config: string,
  { remoteBindings = false, plugins = "[]" } = {},
): { result: unknown; error: string | null } {
  write("config.mjs", config);
  const source = pathToFileURL(
    join(import.meta.dirname, "../../src/review/site-cloudflare.ts"),
  ).href;
  write(
    "program.mjs",
    `import { wrapCloudflare } from ${JSON.stringify(source)};
const tools = wrapCloudflare(${JSON.stringify({ appDir: app, folder: join(app, CACHE), remoteBindings })});
const { default: result } = await import("./config.mjs");
let error = null;
try { tools.check(${plugins}); } catch (thrown) { error = thrown.message; }
console.log(JSON.stringify({ result, error }));
`,
  );
  const output = execFileSync(process.execPath, [join(app, "program.mjs")], {
    encoding: "utf8",
    cwd: app,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(output);
}

const PLUGIN = 'import { cloudflare, other } from "@cloudflare/vite-plugin";';
const OFF = { remoteBindings: false, experimental: { remoteBindings: false } };
/** The Vite plugin always gets these. */
const CLOSED = { tunnel: false, inspectorPort: false };
/** The first folder of local data that a tool asked for. */
const copy = (path = "") => join(app, CACHE, "1", path);
const copied = () => ({ persist: { path: copy("v3") } });
const EMAIL = '{ "send_email": [{ "name": "EMAIL", "remote": true }] }';

describe("the options of Cloudflare's tools", () => {
  beforeEach(() => writePackages());

  it("turn remote bindings off in the Vite plugin, also when the app turns them on", () => {
    write("wrangler.jsonc", EMAIL);
    const { result, error } = run(`${PLUGIN}
export default [
  cloudflare(),
  cloudflare({ remoteBindings: true, persistState: false, experimental: { remoteBindings: true, b: 2 } }),
  other,
];`);
    expect(error).toBeNull();
    expect(result).toEqual([
      {
        options: { ...OFF, ...CLOSED, persistState: { path: copy() } },
        // The plugin's own calls stay as they are.
        own: { a: 1 },
      },
      {
        options: {
          ...{ remoteBindings: false, persistState: false, ...CLOSED },
          experimental: { remoteBindings: false, b: 2 },
        },
        own: { a: 1 },
      },
      "other",
    ]);
  });

  it("turn them off in wrangler's proxy, for every way to import it", () => {
    write("wrangler.jsonc", EMAIL);
    write(
      "old.cjs",
      'module.exports = require("wrangler").getPlatformProxy();',
    );
    const { result, error } =
      run(`import wrangler, { getPlatformProxy, version } from "wrangler";
import old from "./old.cjs";
export default [
  getPlatformProxy({ environment: "x" }), wrangler.getPlatformProxy(), old,
  version, wrangler.version,
];`);
    expect(error).toBeNull();
    expect(result).toEqual([
      { ...OFF, ...copied(), environment: "x" },
      ...[{ ...OFF, ...copied() }, { ...OFF, ...copied() }, "4", "4"],
    ]);
  });

  it("are on one object for every way to load wrangler", () => {
    write("old.cjs", 'module.exports = require("wrangler");');
    write("module.mjs", 'export { default } from "wrangler";');
    const { result } = run(`import { createRequire } from "node:module";
import wrangler from "wrangler";
import old from "./old.cjs";
const require = createRequire(import.meta.url);
export default [old, require("wrangler"), require("./old.cjs"), require("./module.mjs").default]
  .map((loaded) => loaded === wrangler);`);
    expect(result).toEqual([true, true, true, true]);
  });

  it("keep remote bindings as the app has them when the project allows that", () => {
    write("wrangler.jsonc", EMAIL);
    const options = { remoteBindings: true };
    expect(
      run(
        `${PLUGIN}
import { getPlatformProxy } from "wrangler";
export default [cloudflare({ persistState: false }).options, getPlatformProxy({ a: 1 })];`,
        options,
      ),
    ).toEqual({
      result: [
        { persistState: false, ...CLOSED },
        { a: 1, ...copied() },
      ],
      error: null,
    });
    expect(run("export default 1;", options).error).toBeNull();
  });

  it.each([false, true])(
    "open no tunnel, also when remote bindings are %s",
    (remoteBindings) => {
      writePackages(
        `${DEV_API}exports.runCfWranglerDev = (options) => options;`,
      );
      const { result } = run(
        `${PLUGIN}
import { runCfWranglerDev } from "wrangler";
export default [
  cloudflare({ tunnel: true }).options.tunnel,
  cloudflare({ tunnel: { autoStart: true, name: "a" } }).options.tunnel,
  process.env.CLOUDFLARED_PATH,
  runCfWranglerDev({ tunnel: true, port: 1 }),
];`,
        { remoteBindings },
      );
      expect(result).toEqual([
        ...[false, false, expect.any(String)],
        { tunnel: false, port: 1 },
      ]);
      const [, , program] = Array.isArray(result) ? result : [];
      expect(existsSync(String(program))).toBe(false);
    },
  );
});

describe("the names of wrangler in the preview", () => {
  it.each([false, true])(
    "are exactly those of the real module, with remote bindings %s",
    (remoteBindings) => {
      writePackages();
      write(
        "node_modules/wrangler/wrangler-dist/cli.js",
        `Object.defineProperty(exports, "__esModule", { value: true });
exports.version = "3";
exports.startRemoteProxySession = () => {};`,
      );
      write("old.cjs", 'module.exports = require("wrangler");');
      const config = `import * as star from "wrangler";
import wrangler from "wrangler";
import old from "./old.cjs";
export default [star, wrangler, old, star.default].map((loaded) =>
  [Object.getOwnPropertyNames(loaded).sort(), Object.keys(loaded).sort(), loaded.__esModule]);`;
      const { result } = run(config, { remoteBindings });
      // The same file without the preview.
      write(
        "plain.mjs",
        'import names from "./config.mjs";\nconsole.log(JSON.stringify(names));',
      );
      const plain = execFileSync(process.execPath, [join(app, "plain.mjs")], {
        encoding: "utf8",
      });
      expect(result).toEqual(JSON.parse(plain));
      expect(plain).toContain("startRemoteProxySession");
      expect(plain).not.toContain("getPlatformProxy");
    },
  );
});

describe("a second wrangler", () => {
  const cli = (version: string) =>
    `exports.version = "${version}";\nexports.getPlatformProxy = (options) => options;`;
  const wrangler = (folder: string, version: string) => {
    write(`${folder}/package.json`, '{ "main": "wrangler-dist/cli.js" }');
    write(`${folder}/wrangler-dist/cli.js`, cli(version));
  };
  const tool = (folder: string, name = "wrangler") => {
    write(`${folder}/package.json`, '{ "exports": "./index.mjs" }');
    write(
      `${folder}/index.mjs`,
      `import { createRequire } from "node:module";
import { getPlatformProxy, version } from "${name}";
const { getPlatformProxy: old } = createRequire(import.meta.url)("${name}");
export default [version, getPlatformProxy(), old()];`,
    );
  };
  const wanted = (version: string) => {
    const options = { ...OFF, ...copied() };
    return [version, options, options];
  };
  beforeEach(() => writePackages());

  it("has the same limits in the packages of a package", () => {
    wrangler("node_modules/tool/node_modules/wrangler", "3");
    tool("node_modules/tool");
    const { result } = run(`import tool from "tool";
import { getPlatformProxy } from "wrangler";
export default [...tool, getPlatformProxy()];`);
    expect(result).toEqual([...wanted("3"), { ...OFF, ...copied() }]);
  });

  it("has them in the store of pnpm", () => {
    const store = "node_modules/.pnpm";
    wrangler(`${store}/wrangler@3.0.0/node_modules/wrangler`, "3");
    tool(`${store}/tool@1.0.0/node_modules/tool`);
    for (const [from, to] of [
      [
        `${store}/wrangler@3.0.0/node_modules/wrangler`,
        `${store}/tool@1.0.0/node_modules/wrangler`,
      ],
      [`${store}/tool@1.0.0/node_modules/tool`, "node_modules/tool"],
    ])
      symlinkSync(join(app, String(from)), join(app, String(to)), "junction");
    const { result } = run('export { default } from "tool";');
    expect(result).toEqual(wanted("3"));
  });

  it("has them under another name", () => {
    wrangler("node_modules/wrangler-old", "2");
    tool("node_modules/tool", "wrangler-old");
    const { result } = run('export { default } from "tool";');
    expect(result).toEqual(wanted("2"));
  });
});

describe("the local data", () => {
  const STATE = ".wrangler/state/v3/d1/data.sqlite";
  const read = (path: string) =>
    existsSync(path) ? readFileSync(path, "utf8") : null;
  const IMPORTS = `${PLUGIN}
import { getPlatformProxy, unstable_startWorker } from "wrangler";
const stateOf = async (input) => (await unstable_startWorker(input)).config.input.dev.persist;
const own = (options) => cloudflare(options).options.persistState;
const proxy = (options) => getPlatformProxy(options).persist;`;

  it.each([false, true])(
    "is one copy for every tool that uses one folder, with remote bindings %s",
    (remoteBindings) => {
      writePackages(DEV_API);
      write(STATE, "rows");
      const { result } = run(
        `${IMPORTS}
import { writeFileSync } from "node:fs";
const first = own();
// A page of the preview changes its data, and then Vite starts again.
writeFileSync(first.path + "/v3/d1/data.sqlite", "changed");
export default [
  first, own({ persistState: true }), own({ persistState: { path: ".wrangler/state" } }),
  proxy(), proxy({ persist: true }), proxy({ persist: { path: "./.wrangler/state/v3" } }),
  await stateOf({}), await stateOf({ dev: { persist: ".wrangler/state" } }),
];`,
        { remoteBindings },
      );
      const [state, data] = [{ path: copy() }, { path: copy("v3") }];
      expect(result).toEqual([
        ...[state, state, state, data, data, data, copy(), copy()],
      ]);
      expect(read(copy("v3/d1/data.sqlite"))).toBe("changed");
      expect(read(join(app, STATE))).toBe("rows");
    },
  );

  it("stays apart when the app has it apart", () => {
    writePackages(DEV_API);
    write(STATE, "rows");
    write("data/d1/data.sqlite", "other rows");
    write("shared/v3/d1/data.sqlite", "shared rows");
    const { result } = run(`${IMPORTS}
export default [proxy(), proxy({ persist: { path: "data" } }), own({ persistState: { path: "shared" } }),
  proxy({ persist: { path: "shared/v3" } })];`);
    const at = (path: string) => ({ path: join(app, CACHE, path) });
    expect(result).toEqual([at("1/v3"), at("2/v3"), at("3"), at("3/v3")]);
    const rows = (folder: number) =>
      read(join(app, CACHE, `${folder}/v3/d1/data.sqlite`));
    expect([1, 2, 3].map(rows)).toEqual(["rows", "other rows", "shared rows"]);
  });

  it("leaves out only the traces of requests, by their place", () => {
    writePackages(DEV_API);
    write(".wrangler/state/v3/observability/trace", "");
    write(".wrangler/state/v3/kv/observability/blob", "blob");
    run(`${IMPORTS}\nexport default own();`);
    expect(existsSync(copy("v3/observability"))).toBe(false);
    expect(read(copy("v3/kv/observability/blob"))).toBe("blob");
  });

  onUnix(
    "comes along when it is in the folder with the preview's cache",
    () => {
      writePackages(DEV_API);
      write(".wrangler/state/v3/kv/blob", "blob");
      write("cache/data.sqlite", "rows");
      write("cache/other/blob", "other");
      symlinkSync("../../../cache", join(app, ".wrangler/state/v3/d1"));
      run(`${IMPORTS}\nexport default own();`);
      expect(read(copy("v3/d1/data.sqlite"))).toBe("rows");
      expect(read(copy("v3/d1/other/blob"))).toBe("other");
      expect(existsSync(copy("v3/d1/design"))).toBe(false);
    },
  );

  describe("that two folders of the app share through a link", () => {
    it.each([
      ["the folder first", "own({ persistState: { path: 'a' } }), proxied()"],
      ["the link first", "proxied(), own({ persistState: { path: 'a' } })"],
    ])("is shared in the copy too, with %s", (_, calls) => {
      writePackages(DEV_API);
      write("a/v3/d1/data.sqlite", "rows");
      mkdirSync(join(app, "b"));
      symlinkSync(join(app, "a/v3/d1"), join(app, "b/d1"), "junction");
      const { result } = run(`${IMPORTS}
import { readFileSync, writeFileSync } from "node:fs";
const proxied = () => proxy({ persist: { path: "b" } });
const [first, second] = [${calls}].map(({ path }) =>
  path.endsWith("v3") ? path : path + "/v3");
const seen = [readFileSync(second + "/d1/data.sqlite", "utf8")];
writeFileSync(first + "/d1/data.sqlite", "by the first");
seen.push(readFileSync(second + "/d1/data.sqlite", "utf8"));
writeFileSync(second + "/d1/data.sqlite", "by the second");
seen.push(readFileSync(first + "/d1/data.sqlite", "utf8"));
export default seen;`);
      expect(result).toEqual(["rows", "by the first", "by the second"]);
      expect(read(join(app, "a/v3/d1/data.sqlite"))).toBe("rows");
    });

    it("is one copy when a tool asks for a folder inside another", () => {
      writePackages(DEV_API);
      write("data/inner/d1/data.sqlite", "rows");
      const { result } = run(`${IMPORTS}
import { readFileSync, writeFileSync } from "node:fs";
const [inner, outer] = ["data/inner", "data"].map((path) => proxy({ persist: { path } }).path);
writeFileSync(inner + "/d1/data.sqlite", "changed");
export default readFileSync(outer + "/inner/d1/data.sqlite", "utf8");`);
      expect(result).toBe("changed");
      expect(read(join(app, "data/inner/d1/data.sqlite"))).toBe("rows");
    });
  });

  onUnix("has the newest rows of a database behind a link", () => {
    writePackages(DEV_API);
    write("shared/one.sqlite", "rows");
    // SQLite looks for the log beside the file that the link leads to.
    write("shared/one.sqlite-wal", "newest rows");
    mkdirSync(join(app, ".wrangler/state/v3/d1"), { recursive: true });
    symlinkSync(
      "../../../../shared/one.sqlite",
      join(app, ".wrangler/state/v3/d1/data.sqlite"),
    );
    run(`${IMPORTS}\nexport default own();`);
    const place = realpathSync(copy("v3/d1/data.sqlite"));
    expect(read(place)).toBe("rows");
    expect(read(`${place}-wal`)).toBe("newest rows");
  });

  describe("that another program changes during the copy", () => {
    /** Runs `code` after each copy of a file. `times` counts them. */
    const during = (code: string) => `${IMPORTS}
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { copyFileSync } = fs;
let times = 0;
fs.copyFileSync = (...args) => {
  copyFileSync(...args);
  times += 1;
  ${code}
};
syncBuiltinESMExports();
const errorOf = (job) => { try { job(); return null; } catch (error) { return [error.name, error.message]; } };`;
    const D1 = ".wrangler/state/v3/d1";

    it("is of one moment", () => {
      writePackages(DEV_API);
      write(`${D1}/a.sqlite`, "old");
      write(`${D1}/b.sqlite`, "old");
      const { result } =
        run(`${during(`if (times === 1) for (const name of ["a", "b", "c"])
    writeFileSync("${D1}/" + name + ".sqlite", "new rows");`)}
own();
export default times;`);
      for (const name of ["a", "b", "c"])
        expect(read(copy(`v3/d1/${name}.sqlite`))).toBe("new rows");
      expect(result).toBe(5);
    });

    it("can lose a file, and the copy has it no more", () => {
      writePackages(DEV_API);
      write(`${D1}/a.sqlite`, "rows");
      write(`${D1}/a.sqlite-journal`, "journal");
      const { result } = run(`${during("")}
// It goes right after the first look at it.
let looks = 0;
for (const name of ["existsSync", "lstatSync"]) {
  const look = fs[name];
  fs[name] = (path, ...rest) => {
    const found = look(path, ...rest);
    if (String(path).endsWith("d1/a.sqlite-journal") && ++looks === 1)
      fs.unlinkSync(path);
    return found;
  };
}
syncBuiltinESMExports();
export default errorOf(own);`);
      expect(result).toBeNull();
      expect(read(copy("v3/d1/a.sqlite"))).toBe("rows");
      expect(existsSync(copy("v3/d1/a.sqlite-journal"))).toBe(false);
    });

    it("stops the start with its path when it never stands still", () => {
      writePackages(DEV_API);
      write(`${D1}/a.sqlite`, "rows");
      const { result } =
        run(`${during(`writeFileSync("${D1}/a.sqlite", "rows " + times);`)}
export default errorOf(own);`);
      expect(result).toEqual([
        "SiteStartError",
        expect.stringContaining(join(app, ".wrangler/state/v3")),
      ]);
    });

    it("is copied once when nothing changes it", () => {
      writePackages(DEV_API);
      write(`${D1}/a.sqlite`, "rows");
      const { result } = run(`${during("")}\nown();\nexport default times;`);
      expect(result).toBe(1);
    });
  });

  onUnix("is a copy behind links too, so no page changes the app's own", () => {
    writePackages(DEV_API);
    write(STATE, "rows");
    write("shared/kv/blob", "shared rows");
    write("shared/one.sqlite", "one row");
    const link = (to: string, from: string) =>
      symlinkSync(to, join(app, ".wrangler/state/v3", from));
    link("../../../shared/kv", "kv");
    link("../../../../shared/one.sqlite", "d1/one.sqlite");
    link("../../../../shared", "d1/shared");
    const { result } = run(
      `${IMPORTS}
import { writeFileSync } from "node:fs";
const { path } = own();
for (const file of ["kv/blob", "d1/one.sqlite", "d1/shared/kv/blob"])
  writeFileSync(path + "/v3/" + file, "changed");
export default path;`,
    );
    expect(result).toBe(copy());
    expect(read(join(app, "shared/kv/blob"))).toBe("shared rows");
    expect(read(join(app, "shared/one.sqlite"))).toBe("one row");
    expect(read(copy("v3/d1/data.sqlite"))).toBe("rows");
  });

  onUnix("has only links that lead to the copy, also in a circle", () => {
    writePackages(DEV_API);
    write(STATE, "rows");
    write(".wrangler/state/v3/kv/blob", "blob");
    const link = (to: string, from: string) =>
      symlinkSync(to, join(app, ".wrangler/state/v3", from));
    link("nowhere", "gone");
    link("nowhere", "d1/gone");
    link("around", "around");
    link("..", "d1/up");
    link("../kv", "d1/kv");
    link("../d1", "kv/d1");
    link(app, "app");
    link(app, "d1/app");
    const { result } = run(`${IMPORTS}
import { writeFileSync } from "node:fs";
const { path } = own();
writeFileSync(path + "/v3/app/.wrangler/state/v3/d1/up/kv/d1/kv/blob", "changed");
export default { path };`);
    expect(result).toEqual({ path: copy() });
    expect(read(copy("v3/d1/data.sqlite"))).toBe("rows");
    expect(read(copy("v3/d1/kv/blob"))).toBe("changed");
    expect(read(copy("v3/kv/blob"))).toBe("changed");
    expect(read(join(app, ".wrangler/state/v3/kv/blob"))).toBe("blob");
    for (const name of ["gone", "around", "d1/gone"])
      expect(lstatSync(copy(`v3/${name}`), { throwIfNoEntry: false })).toBe(
        undefined,
      );
    const root = realpathSync(join(app, CACHE));
    const links = [...walk(root)]
      .filter(({ kind }) => kind === "other")
      .map(({ path }) => realpathSync(join(root, path)));
    expect(links.length).toBeGreaterThan(3);
    for (const target of links) expect(target.startsWith(root)).toBe(true);
    // The preview's own cache is not in the copy of itself.
    expect(existsSync(copy("v3/app/cache/design"))).toBe(false);
  });

  it("comes from the other folder that version 2 of the Vite plugin uses", () => {
    writePackages(DEV_API);
    write(STATE, "old rows");
    write(".cloudflare/state/v3/d1/data.sqlite", "rows");
    write(
      "node_modules/@cloudflare/vite-plugin/package.json",
      '{ "type": "module", "exports": "./index.mjs", "version": "2.2.3" }',
    );
    const { result } = run(`${IMPORTS}\nexport default [own(), proxy()];`);
    expect(result).toEqual([
      { path: copy() },
      { path: join(app, CACHE, "2/v3") },
    ]);
    expect(read(copy("v3/d1/data.sqlite"))).toBe("rows");
    expect(read(join(app, CACHE, "2/v3/d1/data.sqlite"))).toBe("old rows");
  });

  it("is beside the config of a Worker, as wrangler has it", () => {
    writePackages(DEV_API);
    write("workers/api/wrangler.jsonc", "{}");
    write("workers/api/.wrangler/state/v3/d1/data.sqlite", "rows");
    write("workers/api/src/index.js", "");
    const { result } = run(`${IMPORTS}
export default [
  await stateOf({ config: "workers/api/wrangler.jsonc" }),
  await stateOf({ config: { userConfigPath: "workers/api/wrangler.jsonc" } }),
  await stateOf({ entrypoint: "workers/api/src/index.js" }),
  await stateOf({}),
];`);
    expect(result).toEqual([copy(), copy(), copy(), join(app, CACHE, "2")]);
    expect(read(copy("v3/d1/data.sqlite"))).toBe("rows");
  });

  it("stays a copy when a plugin gives a Worker its own options back", () => {
    writePackages(DEV_API);
    const { result } = run(`${IMPORTS}
const { config, patchConfig } = await unstable_startWorker({ dev: { persist: "data" } });
const seen = [config.input.dev.persist];
await patchConfig({ dev: { ...config.input.dev, liveReload: true } });
seen.push(config.input.dev.persist);
export default seen;`);
    expect(result).toEqual([copy(), copy()]);
  });

  it("does not exist for a tool that keeps none", () => {
    writePackages(`${DEV_API}exports.createTestHarness = () => {};`);
    const off = "{ persist: false }";
    const calls = `${IMPORTS}
export default [getPlatformProxy(${off}).persist, await stateOf({ dev: ${off} })];`;
    expect(run(calls).result).toEqual([false, false]);
    // Older versions of wrangler use the app's own data for a Worker then.
    writePackages(DEV_API);
    expect(run(calls).result).toEqual([false, copy()]);
  });
});

describe("a Worker that the app starts with wrangler", () => {
  /** Also with remote bindings. */
  const OWN = {
    // Any free port, also in wrangler 3, which reads `false` as port 9229.
    inspector: { hostname: "127.0.0.1", port: 0 },
    server: { hostname: "127.0.0.1" },
    get persist() {
      return copy();
    },
  };
  const LOCAL = {
    ...{ remote: false, experimentalRemoteBindings: false },
    ...{ experimentalMixedMode: false, bindVectorizeToProd: false },
    imagesLocalMode: true,
  };
  const local = () => ({ ...LOCAL, ...OWN });
  const WORKER =
    '{ config: "other.jsonc", dev: { remote: "minimal", port: 1 } }';
  /** Runs a starter and returns its error, as a plugin of the app gets it. */
  const errorOf = (call: string) =>
    `await (async () => ${call})().then(() => null, (thrown) => [thrown.name, thrown.message])`;

  it("has no remote bindings, for every way to start it", () => {
    writePackages(DEV_API);
    write(
      "old.cjs",
      `module.exports = require("wrangler").unstable_startWorker(${WORKER});`,
    );
    const { result, error } =
      run(`import wrangler, { unstable_DevEnv, unstable_dev, unstable_startWorker } from "wrangler";
import old from "./old.cjs";
const own = new unstable_DevEnv();
own.config.set({ config: "other.jsonc" });
export default [
  (await unstable_startWorker(${WORKER})).config,
  (await wrangler.unstable_startWorker(${WORKER})).config,
  (await old).config,
  (await unstable_dev("worker.js", { config: "other.jsonc" })).config.input,
  own.config.input,
];`);
    expect(error).toBeNull();
    const worker = {
      input: { config: "other.jsonc", dev: { ...local(), port: 1 } },
      rest: [true],
    };
    expect(result).toEqual([
      ...[worker, worker, worker],
      { ...worker.input, entrypoint: "worker.js" },
      { config: "other.jsonc", dev: local() },
    ]);
  });

  it("gets none from a later change of its config", () => {
    writePackages(DEV_API);
    const { result } = run(`import { unstable_startWorker } from "wrangler";
const inputs = [];
const { config, setConfig, patchConfig } = await unstable_startWorker(${WORKER});
patchConfig({ name: "a" });
inputs.push(config.input);
patchConfig({ dev: { remote: true } });
inputs.push(config.input);
patchConfig({ dev: undefined });
inputs.push(config.input);
setConfig({ name: "b" });
inputs.push(config.input);
export default inputs;`);
    expect(result).toEqual([
      { config: "other.jsonc", name: "a", dev: { ...local(), port: 1 } },
      { config: "other.jsonc", name: "a", dev: local() },
      { config: "other.jsonc", name: "a", dev: local() },
      { name: "b", dev: local() },
    ]);
  });

  it.each([false, true])(
    "answers only this computer and opens no tunnel, with remote bindings %s",
    (remoteBindings) => {
      writePackages(DEV_API);
      const { result } = run(
        `import { unstable_startWorker } from "wrangler";
const server = async (dev) => (await unstable_startWorker({ dev })).config.input.dev;
export default [
  await server({ tunnel: { enabled: true }, server: { hostname: "0.0.0.0", port: 0 } }),
  await server({ server: { hostname: "localhost" }, inspector: { hostname: "0.0.0.0" } }),
  await server({ inspector: false }),
];`,
        { remoteBindings },
      );
      const dev = remoteBindings ? { ...OWN } : local();
      expect(result).toEqual([
        { ...dev, server: { hostname: "127.0.0.1", port: 0 } },
        { ...dev, server: { hostname: "localhost" } },
        { ...dev, inspector: false },
      ]);
    },
  );

  it("does not start when the preview cannot copy its data, whatever the project allows", () => {
    writePackages("exports.unstable_dev = () => {};");
    const [off, on] = [false, true].map(
      (remoteBindings) =>
        run(
          `import { unstable_dev } from "wrangler";
export default ${errorOf("unstable_dev()")};`,
          { remoteBindings },
        ).result,
    );
    expect(off).toEqual([
      "SiteStartError",
      expect.stringMatching(
        /unstable_dev of wrangler[^]*local data[^]*version of wrangler/,
      ),
    ]);
    // The setting for remote bindings does not help.
    expect(on).toEqual(off);
    expect(JSON.stringify(off)).not.toContain("review.remoteBindings");
  });

  it("gets no session for remote bindings", () => {
    writePackages(DEV_API);
    const { result } =
      run(`import { maybeStartOrUpdateRemoteProxySession, startRemoteProxySession } from "wrangler";
export default [
  await maybeStartOrUpdateRemoteProxySession({}),
  ${errorOf("startRemoteProxySession({})")},
];`);
    expect(result).toEqual([
      null,
      [
        "SiteStartError",
        expect.stringMatching(
          /startRemoteProxySession of wrangler[^]*review\.remoteBindings/,
        ),
      ],
    ]);
  });

  it.each([
    ["has no DevEnv", "delete exports.unstable_DevEnv;"],
    [
      "sets the config in another way",
      "exports.unstable_DevEnv = class { config = { set() {}, patch() {} }; };",
    ],
    ["has no patch", "delete Config.prototype.patch;"],
    [
      "cannot make a DevEnv",
      'exports.unstable_DevEnv = class { constructor() { throw new Error("no"); } };',
    ],
  ])("does not start when wrangler %s", (_, change) => {
    writePackages(DEV_API + change);
    const { result, error } =
      run(`import wrangler, { getPlatformProxy, unstable_dev, unstable_startWorker } from "wrangler";
export default [
  ${errorOf("unstable_startWorker({})")},
  ${errorOf("wrangler.unstable_startWorker({})")},
  ${errorOf('unstable_dev("worker.js", { local: true })')},
  ${errorOf("new wrangler.unstable_DevEnv()")},
  getPlatformProxy(),
];`);
    // An app that only reads its config with wrangler can still start.
    expect(error).toBeNull();
    const refusal = (name: string) => [
      "SiteStartError",
      expect.stringMatching(new RegExp(`${name} of wrangler[^]*local data`)),
    ];
    expect(result).toEqual([
      refusal("unstable_startWorker"),
      refusal("unstable_startWorker"),
      refusal("unstable_dev"),
      change.startsWith("delete exports")
        ? ["TypeError", expect.any(String)]
        : refusal("unstable_DevEnv"),
      { ...OFF, ...copied() },
    ]);
  });

  it("keeps its remote bindings when the project allows them", () => {
    writePackages(DEV_API);
    const { result } = run(
      `import { startRemoteProxySession, unstable_startWorker } from "wrangler";
export default [(await unstable_startWorker(${WORKER})).config.input, await startRemoteProxySession()];`,
      { remoteBindings: true },
    );
    expect(result).toEqual([
      { config: "other.jsonc", dev: { ...OWN, remote: "minimal", port: 1 } },
      "session",
    ]);
  });
});

// The last two are for the sign-in of the person. The host gets "https://".
describe.each([
  ["CLOUDFLARE_API_BASE_URL", "", "http://127.0.0.1:1/remote-bindings-are-off"],
  ["WRANGLER_TOKEN_URL", "", "http://127.0.0.1:1/remote-bindings-are-off"],
  ["WRANGLER_AUTH_DOMAIN", "https://", "127.0.0.1:1"],
])("the address of Cloudflare in %s", (variable, protocol, address) => {
  // Another program than this one, such as `wrangler dev`, gets it too.
  const config = `import { execFileSync } from "node:child_process";
export default execFileSync(process.execPath, ["-p", "process.env.${variable}"], { encoding: "utf8" }).trim();`;

  it("leads nowhere, for the bindings that ignore the setting", async () => {
    const { result } = run(config);
    expect(result).toBe(address);
    await expect(fetch(protocol + String(result))).rejects.toThrow(
      "fetch failed",
    );
  });

  it("stays when the project allows remote bindings", () => {
    expect(run(config, { remoteBindings: true }).result).toBe("undefined");
  });
});

describe("a binding that the preview cannot turn off", () => {
  it("stops the start, and the message names it", () => {
    write("wrangler.jsonc", EMAIL);
    const { error } = run("export default 1;");
    expect(error).toContain(
      `- EMAIL, in send_email of ${join(app, "wrangler.jsonc")}`,
    );
    expect(error).toContain("review.remoteBindings");
  });

  it("is possible for each copy of the Vite plugin that the preview did not see", () => {
    const plugins = '[{ name: "vite-plugin-cloudflare" }]';
    expect(run("export default 1;", { plugins }).error).toContain(
      "cannot reach the options of Cloudflare's Vite plugin",
    );
  });

  it("does not exist in an app without one", () => {
    expect(run("export default 1;").error).toBeNull();
    write("wrangler.jsonc", '{ "d1_databases": [{ "binding": "DB" }] }');
    expect(run("export default 1;").error).toBeNull();
  });
});

describe("the remote bindings of a wrangler config", () => {
  const names = (folder = app) =>
    findRemoteBindings(folder).map(
      ({ name, section }) => `${section}: ${name}`,
    );

  it("are found for every kind, in every environment", () => {
    write(
      "wrangler.jsonc",
      `{
  // The comment and the last comma are fine.
  "vars": { "FLAGS": { "name": "x", "remote": true } },
  "d1_databases": [{ "binding": "DB", "remote": true }, { "binding": "LOCAL" }],
  "kv_namespaces": [{ "binding": "KV", "remote": true }],
  "r2_buckets": [{ "binding": "FILES", "remote": true }],
  "queues": { "producers": [{ "binding": "JOBS", "queue": "jobs", "remote": true }] },
  "services": [{ "binding": "API", "service": "api", "remote": true }],
  "send_email": [{ "name": "EMAIL", "remote": true }, { "name": "OFF", "remote": false }],
  "ai": { "binding": "AI" },
  "env": { "staging": { "images": { "binding": "IMAGES", "remote": true } } },
  "previews": { "send_email": [{ "name": "PREVIEW", "remote": true }] },
}`,
    );
    expect(names()).toEqual([
      ...["d1_databases: DB", "kv_namespaces: KV", "r2_buckets: FILES"],
      ...["queues.producers: JOBS", "services: API", "send_email: EMAIL"],
      ...["ai: AI", "env.staging.images: IMAGES"],
    ]);
  });

  it("are found in TOML, as tables and between braces", () => {
    write(
      "wrangler.toml",
      `name = "app"
kv_namespaces = [
  { binding = "KV", id = "1", remote = true },
  { binding = "LOCAL", id = "2" },
]
# remote = true
[vars]
remote = true
[[d1_databases]]
binding = "DB"
remote = true # the real one
[[d1_databases]]
binding = "OTHER"
[[queues.producers]]
queue = "jobs"
binding = 'JOBS'
remote = true
[ai]
binding = "AI"
[env.staging]
send_email = [{ name = "EMAIL", remote = true }]
`,
    );
    expect(names()).toEqual([
      ...["kv_namespaces: KV", "d1_databases: DB", "queues.producers: JOBS"],
      ...["ai: AI", "env.staging.send_email: EMAIL"],
    ]);
  });

  it("are found in a folder above the app, as wrangler does", () => {
    write("wrangler.json", EMAIL);
    mkdirSync(join(app, "apps/web"), { recursive: true });
    expect(names(join(app, "apps/web"))).toEqual(["send_email: EMAIL"]);
    write("apps/web/wrangler.jsonc", "{}");
    expect(names(join(app, "apps/web"))).toEqual([]);
  });
});
