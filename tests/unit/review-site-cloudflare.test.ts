import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findRemoteBindings } from "../../src/review/site-cloudflare";

let app: string;
beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-cloudflare-"));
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
  const source = pathToFileURL("src/review/site-cloudflare.ts").href;
  write(
    "program.mjs",
    `import { wrapCloudflare } from ${JSON.stringify(source)};
const tools = wrapCloudflare(${JSON.stringify({ appDir: app, folder: join(app, "copy"), remoteBindings })});
const { default: result } = await import("./config.mjs");
let error = null;
try { tools.check(${plugins}); } catch (thrown) { error = thrown.message; }
console.log(JSON.stringify({ result, error }));
`,
  );
  const output = execFileSync(process.execPath, [join(app, "program.mjs")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(output);
}

const PLUGIN = 'import { cloudflare, other } from "@cloudflare/vite-plugin";';
const OFF = { remoteBindings: false, experimental: { remoteBindings: false } };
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
        options: { ...OFF, persistState: { path: join(app, "copy") } },
        // The plugin's own calls stay as they are.
        own: { a: 1 },
      },
      {
        options: {
          ...{ remoteBindings: false, persistState: false },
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
      { ...OFF, environment: "x" },
      ...[OFF, OFF, "4", "4"],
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

  it("stay as the app has them when the project allows remote bindings", () => {
    write("wrangler.jsonc", EMAIL);
    const options = { remoteBindings: true };
    expect(
      run(
        `${PLUGIN}
import { getPlatformProxy } from "wrangler";
export default [cloudflare({ persistState: false }).options, getPlatformProxy({ a: 1 })];`,
        options,
      ),
    ).toEqual({ result: [{ persistState: false }, { a: 1 }], error: null });
    expect(run("export default 1;", options).error).toBeNull();
  });

  it("still point to a copy of the local data", () => {
    write(".wrangler/state/v3/d1/data.sqlite", "rows");
    run(`${PLUGIN}\nexport default cloudflare();`);
    const copy = join(app, "copy/v3/d1/data.sqlite");
    expect(existsSync(copy) && readFileSync(copy, "utf8")).toBe("rows");
  });
});

describe("a Worker that the app starts with wrangler", () => {
  const LOCAL = {
    ...{ remote: false, experimentalRemoteBindings: false },
    ...{ experimentalMixedMode: false, bindVectorizeToProd: false },
    imagesLocalMode: true,
  };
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
      input: { config: "other.jsonc", dev: { ...LOCAL, port: 1 } },
      rest: [true],
    };
    expect(result).toEqual([
      ...[worker, worker, worker],
      { ...worker.input, entrypoint: "worker.js" },
      { config: "other.jsonc", dev: LOCAL },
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
      { config: "other.jsonc", name: "a", dev: { ...LOCAL, port: 1 } },
      { config: "other.jsonc", name: "a", dev: LOCAL },
      { config: "other.jsonc", name: "a", dev: LOCAL },
      { name: "b", dev: LOCAL },
    ]);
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
        "RemoteBindingsError",
        expect.stringContaining("startRemoteProxySession"),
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
      "RemoteBindingsError",
      expect.stringMatching(
        new RegExp(`${name} of wrangler[^]*review\\.remoteBindings`),
      ),
    ];
    expect(result).toEqual([
      refusal("unstable_startWorker"),
      refusal("unstable_startWorker"),
      refusal("unstable_dev"),
      change.startsWith("delete exports")
        ? ["TypeError", expect.any(String)]
        : refusal("unstable_DevEnv"),
      OFF,
    ]);
  });

  it("stays as the app has it when the project allows remote bindings", () => {
    writePackages(DEV_API);
    const { result } = run(
      `import { startRemoteProxySession, unstable_startWorker } from "wrangler";
export default [(await unstable_startWorker(${WORKER})).config.input, await startRemoteProxySession()];`,
      { remoteBindings: true },
    );
    expect(result).toEqual([
      { config: "other.jsonc", dev: { remote: "minimal", port: 1 } },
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
