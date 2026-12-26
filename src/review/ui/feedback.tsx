/** Shows feedback to agents, and says how an agent connects. */
import { Check, Copy, Send } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ReviewState } from "../contract";
import {
  countFeedback,
  describeFeedback,
  type Feedback,
  sendingOf,
  unsentFeedback,
} from "../feedback";
import type { ReviewItem } from "../items";
import { feedbackMarkdown } from "../markdown";
import { FailureNote, useAction, useStudio } from "./context";
import { Dialog } from "./dialog";

export type OnSent = (feedback: Feedback, state: ReviewState) => void;

/** One button for everything of the item that no agent can see yet. */
export function SendFeedback({
  item,
  state,
  onSent,
}: {
  item: ReviewItem;
  state: ReviewState;
  onSent: OnSent;
}) {
  const { run, isRunning, failure } = useAction();
  const unsent = unsentFeedback(state, item.id);
  const total = countFeedback(unsent);
  async function send() {
    const outcome = await run(sendingOf(unsent, state));
    if (outcome.ok) onSent(unsent, outcome.state);
  }
  return (
    <>
      {total > 0 && (
        <button
          type="button"
          className="sendFeedback"
          disabled={isRunning}
          title={`Send ${describeFeedback(unsent)} to agents`}
          onClick={() => void send()}
        >
          <Send />
          Send feedback
          <b className="count">{total}</b>
        </button>
      )}
      <FailureNote failure={failure} />
    </>
  );
}

const MCP_CONFIG = `{
  "mcpServers": {
    "design-kit": {
      "command": "npx",
      "args": ["--no", "--", "design-kit", "mcp"]
    }
  }
}`;

/** `sent` is null when the reviewer only asks how to connect. */
export function ConnectDialog({
  sent,
  onClose,
}: {
  sent: Feedback | null;
  onClose: () => void;
}) {
  const { state, project } = useStudio();
  return (
    <Dialog title="Connect an agent" onClose={onClose}>
      {(close) => (
        <>
          <p role="status">
            {sent && `You sent ${describeFeedback(sent)}. `}
            {state?.hasAgent
              ? "An agent has connected to this studio."
              : "No agent has connected since this studio started."}
          </p>
          <p>
            Add this server to the MCP settings of your agent, such as .mcp.json
            in the folder of design-kit.json. The agent then sees the text of
            each comment, its element and the line in the source file.
          </p>
          <pre className="settings" tabIndex={0}>
            {MCP_CONFIG}
          </pre>
          <p>
            You can also copy the open feedback that you sent, and paste it into
            your agent. Mark a change as done, or resolve a comment, when it is
            in the code.
          </p>
          <footer>
            <CopyButton
              text={() => (state ? feedbackMarkdown(state, project.name) : "")}
            >
              Copy as Markdown
            </CopyButton>
            <CopyButton text={() => MCP_CONFIG}>Copy settings</CopyButton>
            <button type="button" className="primary" onClick={close}>
              Done
            </button>
          </footer>
        </>
      )}
    </Dialog>
  );
}

const COPIED_MS = 2500;

function CopyButton({
  text,
  children,
}: {
  text: () => string;
  children: ReactNode;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text());
      setResult("copied");
    } catch {
      setResult("failed");
    }
    timer.current = window.setTimeout(() => setResult(null), COPIED_MS);
  }
  return (
    <button type="button" onClick={() => void copy()}>
      {result === "copied" ? <Check /> : <Copy />}
      <span aria-live="polite">
        {result === "copied"
          ? "Copied"
          : result === "failed"
            ? "The browser refused to copy"
            : children}
      </span>
    </button>
  );
}
