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
  return {
    async call(name, input) {
      const result = await ask("tools/call", {
        name,
        arguments: { author: "Claude", ...input },
      });
      const text = result.content.map((part) => part.text).join("\n");
      if (result.isError) throw new Error(`${name}: ${text}`);
      return text;
    },
    async stop() {
      child.stdin.end();
      await exited;
    },
  };
}
