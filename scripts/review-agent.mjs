// An agent for the browser checks. It runs "design-kit mcp" in the app, as the
// program of a real agent does, and calls its tools.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function startAgent(app) {
  const kit = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
  const child = spawn(process.execPath, [kit, "mcp"], {
    cwd: app,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise((done) => child.once("exit", done));
  const waiting = new Map();
  let count = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const write = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  function ask(method, params) {
    count += 1;
    const id = count;
    return new Promise((done, fail) => {
      waiting.set(id, ({ result, error }) =>
        error ? fail(new Error(error.message)) : done(result),
      );
      void exited.then(() => fail(new Error("design-kit mcp stopped.")));
      write({ id, method, params });
    });
  }
  await ask("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "browser-check", version: "1.0.0" },
  });
  write({ method: "notifications/initialized" });
  async function call(name, input) {
    const result = await ask("tools/call", {
      name,
      arguments: { author: "Claude", ...input },
    });
    const text = result.content.map((part) => part.text).join("\n");
    if (result.isError) throw new Error(`${name}: ${text}`);
    return text;
  }
  /** What an agent has read before it says that something is fixed. */
  async function versionOf({ comment, change }) {
    const { items, otherComments } = JSON.parse(
      await call("list_work", { all: true }),
    );
    const other = otherComments.find(({ id }) => id === comment);
    if (other) return other.version;
    for (const { id: item } of items) {
      const { comments, requestedChanges } = JSON.parse(
        await call("get_item", { item }),
      );
      const found = [...comments, ...requestedChanges].find(
        ({ id }) => id === (comment ?? change),
      );
      if (found) return found.version;
    }
    throw new Error(`No item has ${comment ?? change}.`);
  }
  return {
    call: async (name, input) =>
      call(
        name,
        name.startsWith("mark_")
          ? { version: await versionOf(input), ...input }
          : input,
      ),
    async stop() {
      child.stdin.end();
      await exited;
    },
  };
}
