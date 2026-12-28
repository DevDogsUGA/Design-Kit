/** Answers agents. It uses the book as an agent, so `refuseActor` decides. */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BookAction } from "./actions";
import {
  answer,
  type CallTool,
  createToolServer,
  failure,
  type ToolName,
  TOOLS,
} from "./agent-tools";
import {
  describeChange,
  describeComment,
  describeEvent,
  describeItem,
  listWork,
  type Work,
} from "./agent-work";
import type { ReviewBook } from "./book";
import type { ReviewEvent } from "./comments";
import type { ReviewState } from "./contract";
import { FILE_EDIT } from "./events";

/** More of them would not fit in the context of an agent. */
const MAX_BATCH = 50;

export interface Studio {
  book: ReviewBook;
  origin: string;
}

/**
 * One request of the Streamable HTTP protocol. The state is in the book, so each
 * request has its own server and there are no sessions.
 */
export async function answerMcp(
  studio: Studio,
  request: Request,
  body: unknown,
): Promise<Response> {
  const server = createToolServer(createRunner(studio, request.signal));
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody: body });
  } finally {
    await server.close();
  }
}

function createRunner({ book, origin }: Studio, closed: AbortSignal): CallTool {
  /** The cursor comes first. So an event can come twice, and never not at all. */
  async function read(name = "Agent"): Promise<Work & { cursor: number }> {
    const { cursor } = await book.waitForEvents({
      after: null,
      milliseconds: 0,
    });
    const state = await book.readState({ role: "agent", name });
    return { ...(await workOf(state)), cursor };
  }

  async function workOf(state: ReviewState): Promise<Work> {
    const isAsked = state.comments.some(({ place }) => place?.view === "site");
    // A route file that disappears now must not take the comments away.
    const pages = isAsked ? await book.readRoutes().catch(() => []) : [];
    return { state, origin, pages };
  }

  async function act(
    action: BookAction,
    name: string,
    describe: (work: Work) => unknown,
  ): Promise<CallToolResult> {
    const result = await book.act(action, {
      role: "agent",
      // A name with several lines would look like more than a name.
      name: name.replace(/\s+/g, " "),
    });
    return result.ok
      ? answer(describe(await workOf(result.state)))
      : failure(result.error);
  }

  const showComment = (id: string) => (work: Work) => {
    const comment = work.state.comments.find((other) => other.id === id);
    return comment && describeComment(work, comment);
  };

  return async (
    name: ToolName,
    given: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> => {
    switch (name) {
      case "list_work": {
        const { all } = TOOLS[name].input.parse(given);
        const { cursor, ...work } = await read();
        return answer({ ...listWork(work, all), cursor });
      }
      case "get_item": {
        const { item, includeResolved } = TOOLS[name].input.parse(given);
        const work = await read();
        const found = describeItem(work, item, includeResolved);
        // No cursor. It would skip the events of every other item.
        return found
          ? answer(found)
          : failure(
              `There is no item "${item}". Call list_work with all to get every id.`,
            );
      }
      case "reply_to_comment": {
        const { comment, text, author } = TOOLS[name].input.parse(given);
        return act(
          { type: "reply", comment, text },
          author,
          showComment(comment),
        );
      }
      case "add_comment": {
        const { item, text, severity, author } = TOOLS[name].input.parse(given);
        return act(
          { type: "report-comment", item, text, severity },
          author,
          (work) => {
            // The newest one has the highest number.
            const comment = work.state.comments.at(-1);
            return comment && describeComment(work, comment);
          },
        );
      }
      case "mark_addressed": {
        const { comment, version, summary, author } =
          TOOLS[name].input.parse(given);
        return act(
          { type: "address-comment", comment, version, text: summary },
          author,
          showComment(comment),
        );
      }
      case "mark_change_addressed": {
        const { change, version, summary, author } =
          TOOLS[name].input.parse(given);
        return act(
          { type: "mark-addressed", decision: change, version, text: summary },
          author,
          (work) => {
            const found = work.state.changes.find(
              ({ decision }) => decision === change,
            );
            return found && describeChange(work, found);
          },
        );
      }
      case "wait_for_event":
        return waitForEvent(
          TOOLS[name].input.parse(given),
          AbortSignal.any([signal, closed]),
        );
    }
  };

  async function waitForEvent(
    {
      cursor: after,
      seconds,
      includeAgents,
    }: ReturnType<typeof TOOLS.wait_for_event.input.parse>,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    const { events, cursor, hasMissed } = await book.waitForEvents({
      after: after ?? null,
      milliseconds: seconds * 1000,
      accept: (event) => includeAgents || isNews(event),
      signal,
    });
    if (hasMissed)
      return answer({
        ...{ events: [], missed: true, cursor },
        next: "Call list_work. The review no longer has the older events.",
      });
    const batch = events.slice(0, MAX_BATCH);
    const { state } =
      batch.length > 0 ? await read() : { state: { decisions: [] } };
    return answer({
      events: batch.map((event) => describeEvent(state, event)),
      cursor: batch.length < events.length ? batch.at(-1)?.id : cursor,
    });
  }
}

/** An agent does not wait for its own work, and wants to know what it broke. */
const isNews = ({ by, type }: ReviewEvent): boolean =>
  by.role === "human" ||
  (type === "item.outdated" && by.name === FILE_EDIT.name);
