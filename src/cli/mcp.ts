/**
 * Connects an agent to the studio that runs for an app. The agent's program
 * starts this and talks to it over standard input and output. It looks for the
 * studio at each call, so the studio can start later or start again.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type CallToolResult,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { formatDesignKitCommand } from "../core/paths";
import {
  type CallTool,
  createToolServer,
  failure,
} from "../review/agent-tools";
import { findStudios, type StudioAddress } from "../review/studio-file";
import { isRecord } from "../review/values";

const askToStart = (appDir: string) =>
  `Ask the user to run "${formatDesignKitCommand(appDir, "review")}"`;
const noStudio = (appDir: string) =>
  `No review studio runs for this app. ${askToStart(appDir)}, then call this tool again.`;
const lostStudio = (appDir: string) =>
  `The review studio stopped during this call. ${askToStart(appDir)}. Then call list_work to see what was saved.`;

/** Standard output belongs to the protocol, so nothing else prints there. */
export async function runMcp({ cwd }: { cwd: string }): Promise<void> {
  const ended = new AbortController();
  const call: CallTool = (name, input, signal) =>
    forward(cwd, name, input, AbortSignal.any([signal, ended.signal]));
  const server = createToolServer(call);
  // The studio shows that an agent is there before the first call.
  server.server.oninitialized = () => {
    void ask(cwd, "ping", {}, ended.signal).catch(() => {});
  };
  const closed = new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  await server.connect(new StdioServerTransport());
  await closed;
  ended.abort();
  await server.close();
}

async function forward(
  appDir: string,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const answer = await ask(
    appDir,
    "tools/call",
    { name, arguments: input },
    signal,
  );
  if (typeof answer === "string") return failure(answer);
  if (isRecord(answer.error))
    return failure(String(answer.error.message ?? "The studio has an error."));
  return CallToolResultSchema.parse(answer.result);
}

/** The JSON-RPC answer of the newest studio, or why there is none. */
async function ask(
  appDir: string,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown> | string> {
  for (const studio of await findStudios(appDir)) {
    let response: Response;
    try {
      response = await send(studio, method, params, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Nobody has this port any more, so nothing was sent.
      if (isRefused(error)) continue;
      return lostStudio(appDir);
    }
    // Another program has the port of a killed studio now.
    if (response.status === 401 || response.status === 404) {
      await response.body?.cancel();
      continue;
    }
    const answer: unknown = await response.json().catch(() => null);
    if (!isRecord(answer)) return lostStudio(appDir);
    return typeof answer.error === "string" ? answer.error : answer;
  }
  return noStudio(appDir);
}

const send = (
  { url, token }: StudioAddress,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) =>
  fetch(url, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

function isRefused(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : null;
  return isRecord(cause) && cause.code === "ECONNREFUSED";
}
