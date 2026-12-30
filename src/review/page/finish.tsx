import { Copy, ExternalLink, X } from "lucide-react";
import { useRef, useState } from "react";
import type { GateFile } from "../../gate/gate-file";
import { formatRecord, readRecord } from "../../gate/record";
import { count, listNames } from "../ui/context";
import { Icon } from "../ui/ui";
import type { DraftStore } from "./drafts";
import { type PageItem, pathText } from "./items";
import { listOpen, type Marks, mergeRecord, recordOf, withdraw } from "./marks";
import {
  type Found,
  findReviews,
  type PullRequest,
  pullRequestOf,
} from "./older";
import { placeLink } from "./place";

/** What a host calls the change. */
export const changeName = ({ host, change }: GateFile): string => {
  switch (host) {
    case "github":
      return `pull request ${change.id}`;
    case "gitlab":
      return `merge request ${change.id}`;
    case "local":
      return `the change ${change.id}`;
  }
};

export function Finish({
  gate,
  items,
  marks,
  drafts,
  isOutdated,
  onChange,
  onReload,
}: {
  gate: GateFile;
  items: readonly PageItem[];
  marks: Marks;
  /** Comments that the person wrote and did not add, by the key of the item. */
  drafts: DraftStore;
  /** True when the page found a newer version of the review. */
  isOutdated: boolean;
  onChange: (marks: Marks) => void;
  onReload: () => void;
}) {
  const record = recordOf(gate, items, marks);
  const open = listOpen(items, marks);
  const written = items.filter(({ story }) => drafts.get(story)?.text.trim());
  return (
    <div className="finish scrollArea">
      <h2 tabIndex={-1}>Finish the review</h2>
      <AuthorNote gate={gate} />
      {open.length > 0 && !isOutdated && (
        <p className="notice">
          {count(open.length, "changed component")} without a mark. You can post
          the review now and post a complete one later.{" "}
          <a href={placeLink("design", open[0]?.story)}>
            Go to {open[0]?.name}
          </a>
        </p>
      )}
      {written.length > 0 && (
        <p className="notice" role="alert">
          You wrote a comment on{" "}
          {listNames(written.slice(0, 10).map(({ name }) => name))} and did not
          add it, so it is not in the review.
        </p>
      )}
      {record.items.length > 0 && <Decided {...{ items, marks, onChange }} />}
      {isOutdated ? (
        <Outdated onReload={onReload} />
      ) : record.items.length > 0 ? (
        <RecordText gate={gate} text={formatRecord(record)} />
      ) : (
        <p>
          {open.length === 0
            ? "You have marked nothing, and no component waited for a review when the check wrote this page."
            : "You have marked nothing yet. Approve a component or ask for a change first."}
        </p>
      )}
      {/* Its approvals would all count as those of another version here. */}
      {!isOutdated && <Older {...{ gate, items, marks, onChange }} />}
    </div>
  );
}

/** A copy would have hashes that the check refuses by now. */
function Outdated({ onReload }: { onReload: () => void }) {
  return (
    <section aria-label="Your review">
      <h3>Your review</h3>
      <p className="notice" role="alert">
        There is a newer version of this review, so you cannot copy this one.
        Your marks stay in this tab. Load the page again, look at what changed,
        and then copy your review.
      </p>
      <div className="row">
        <button type="button" className="primary" onClick={onReload}>
          Load the page again
        </button>
      </div>
    </section>
  );
}

export function AuthorNote({ gate }: { gate: GateFile }) {
  const { author } = gate.change;
  if (!author || gate.authorCanApprove) return null;
  return (
    <p>
      {pathText(author.name)} is the author, so their own approval does not
      count. Their requests for a change count.
    </p>
  );
}

/**
 * Everything that the record will say, by name and path. A mark that the person
 * did not make would show here.
 */
function Decided({
  items,
  marks,
  onChange,
}: {
  items: readonly PageItem[];
  marks: Marks;
  onChange: (marks: Marks) => void;
}) {
  const nameOf = (story: string) =>
    items.find((item) => item.story === story)?.name;
  const known = items.map(({ story }) => story);
  const all = [
    ...known.filter((story) => marks.has(story)),
    ...[...marks.keys()].filter((story) => !known.includes(story)),
  ];
  const lists = [
    ["approved", "You approve"],
    ["changes", "You ask for a change to"],
  ] as const;
  return lists.map(([verdict, title]) => {
    const own = all.filter((story) => marks.get(story)?.verdict === verdict);
    if (own.length === 0) return null;
    return (
      <section key={verdict} aria-label={title}>
        <h3>
          {title} ({own.length})
        </h3>
        <ul className="decided">
          {own.map((story) => {
            const mark = marks.get(story);
            const name = nameOf(story);
            return (
              <li key={story}>
                <span>
                  <strong>
                    {name ?? "A component that is not in this pull request"}
                  </strong>
                  <small className="path">{pathText(story)}</small>
                  {mark?.verdict === "changes" &&
                    mark.comments.map(({ text, variation }, index) => (
                      <small className="said" key={index}>
                        {variation === undefined ? "" : `${variation}: `}
                        {text}
                      </small>
                    ))}
                </span>
                <Icon
                  icon={X}
                  title={`Remove ${name ?? pathText(story)}`}
                  onClick={() => onChange(withdraw(marks, story))}
                />
              </li>
            );
          })}
        </ul>
      </section>
    );
  });
}

function RecordText({
  gate,
  text: written,
}: {
  gate: GateFile;
  text: ReturnType<typeof formatRecord>;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<{ text: string; ok: boolean } | null>(
    null,
  );
  if (written.kind === "too-long")
    return (
      <p role="alert">
        The review has {written.length.toLocaleString("en")} characters, and one
        comment takes 60,000. Shorten your comments, or remove some of them.
      </p>
    );
  if (written.kind === "invalid")
    return <p role="alert">No review can hold these marks. {written.reason}</p>;
  const { text } = written;
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied({ text, ok: true });
    } catch {
      // The browser refused, or the page has no clipboard without https.
      field.current?.focus();
      field.current?.select();
      setCopied({ text, ok: false });
    }
  }
  // A later mark makes another text, which nobody has copied.
  const answer = copied?.text === text ? copied : null;
  return (
    <section aria-label="Your review">
      <h3>Your review</h3>
      <NextSteps gate={gate} />
      <div className="row">
        <button type="button" className="primary" onClick={() => void copy()}>
          <Copy />
          Copy the review
        </button>
        {gate.change.url && (
          <a
            className="button"
            href={gate.change.url}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink />
            Open {changeName(gate)}
          </a>
        )}
        <span role="status">
          {answer &&
            (answer.ok
              ? "Copied."
              : "The browser did not allow it. The text is selected, so copy it with Ctrl+C or Command+C.")}
        </span>
      </div>
      <textarea
        ref={field}
        readOnly
        aria-label="Text of the review"
        rows={14}
        value={text}
      />
    </section>
  );
}

function NextSteps({ gate }: { gate: GateFile }) {
  if (gate.host === "local")
    return (
      <p>
        Save this text as a file, and run{" "}
        <code>design-kit gate --host local --add &lt;file&gt;</code> in the app.
        Your newest review replaces the older one.
      </p>
    );
  return (
    <p>
      Post this text as a new comment on {changeName(gate)}. The check then
      reads it and shows the result there. Do not edit the comment later,
      because an edited review does not count. Post a new one to change your
      mind. It replaces the older one.
    </p>
  );
}

/** The newest review replaces the older ones, so it has to repeat them. */
function Older({
  gate,
  items,
  marks,
  onChange,
}: {
  gate: GateFile;
  items: readonly PageItem[];
  marks: Marks;
  onChange: (marks: Marks) => void;
}) {
  const [text, setText] = useState("");
  const [answer, setAnswer] = useState<string[]>([]);
  const pull = pullRequestOf(gate);
  function take(body: string) {
    // People also paste the JSON alone.
    const block = body.trimStart().startsWith("{")
      ? `\`\`\`json\n${body.trim()}\n\`\`\``
      : body;
    const read = readRecord(block);
    if (read.kind !== "record") {
      setAnswer([refusalOf(read)]);
      return;
    }
    const merged = mergeRecord(marks, items, read.record);
    onChange(merged.marks);
    setText("");
    setAnswer([
      `${count(merged.added, "component")} added from the older review.`,
      ...(merged.kept.length > 0
        ? [
            `Your new marks stay for ${listNames(merged.kept.slice(0, 10).map(pathText))}.`,
          ]
        : []),
      ...(merged.dropped.length > 0
        ? [
            `Your approval was for another version, or this page cannot show the component now: ${listNames(merged.dropped.slice(0, 10).map(pathText))}.`,
          ]
        : []),
    ]);
  }
  return (
    <section aria-label="Your older review">
      <h3>Did you review this before?</h3>
      <p>
        Your newest review replaces your older one completely. Paste the older
        comment here to keep what it says.
      </p>
      {pull && <OnGitHub pull={pull} onTake={take} />}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          take(text);
        }}
      >
        <textarea
          aria-label="Text of your older review"
          rows={3}
          value={text}
          onChange={({ target }) => setText(target.value)}
        />
        <div className="row">
          <button type="submit" disabled={!text.trim()}>
            Add the older review
          </button>
        </div>
      </form>
      <div role="status">
        {answer.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
    </section>
  );
}

/**
 * The page asks GitHub only after a press. It does not know who the person is,
 * so they have to find their own name.
 */
function OnGitHub({
  pull,
  onTake,
}: {
  pull: PullRequest;
  onTake: (body: string) => void;
}) {
  const [found, setFound] = useState<Found | "asking" | null>(null);
  async function look() {
    setFound("asking");
    setFound(await findReviews(pull, (...request) => fetch(...request)));
  }
  return (
    <>
      <div className="row">
        <button
          type="button"
          disabled={found === "asking"}
          onClick={() => void look()}
        >
          Look for it on GitHub
        </button>
        <span role="status">
          {found === "asking" && "Reading the comments."}
          {found !== "asking" &&
            found?.kind === "found" &&
            (found.reviews.length === 0
              ? "No comment has a review."
              : "Take only your own review.")}
        </span>
      </div>
      {found !== "asking" && found?.kind === "failed" && (
        <p role="alert">{found.error} You can still paste the comment.</p>
      )}
      {found !== "asking" && found?.kind === "found" && (
        <ul className="decided">
          {found.reviews.map(({ id, name, createdAt, isEdited, body }) => (
            <li key={id}>
              <span>
                <strong>{pathText(name)}</strong>
                <small>
                  {new Date(createdAt).toLocaleString("en", {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                  {isEdited && ", edited, so it does not count now"}
                </small>
              </span>
              <button type="button" onClick={() => onTake(body)}>
                Add the review of {pathText(name)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function refusalOf(
  read: Exclude<ReturnType<typeof readRecord>, { kind: "record" }>,
): string {
  switch (read.kind) {
    case "none":
      return "This text has no review. Copy the whole comment, with the block at its end.";
    case "damaged":
      return `This review is damaged. ${read.reason}`;
    case "unknown-version":
      return `This review has version ${read.version}, and this page reads version 1.`;
  }
}
