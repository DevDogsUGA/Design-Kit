/** The threads of an item, with what the reviewer can do to them. */
import { ArrowUpRight, Bot, MessageSquare } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Comment, CommentPlace } from "../comments";
import type { ReviewItem } from "../items";
import { commentsInside, commentsOn, isOnPage } from "../places";
import type { Annotations } from "./annotations";
import {
  BUILT_NAME,
  FailureNote,
  useAction,
  useDesigns,
  useStudio,
} from "./context";
import { useItemNames } from "./decisions";
import {
  draftAfterSave,
  draftOf,
  readDrafts,
  setDraft,
  takeOver,
  watchDrafts,
  type Written,
} from "./drafts";
import { SeverityChoice, severitiesOf, SeverityTag } from "./severity";
import { LostDrafts } from "./strays";
import { cls } from "./ui";

export function Comments({
  item,
  tool,
}: {
  item: ReviewItem;
  tool: Annotations;
}) {
  const comments = useStudio().state?.comments ?? [];
  const inside = commentsInside(item.id, comments);
  return (
    <>
      <LostDrafts item={item.id} />
      <List
        tool={tool}
        comments={commentsOn(item.id, comments)}
        empty="Choose Inspect and click an element to leave a comment."
      />
      {inside.length > 0 && (
        <List tool={tool} comments={inside} title="On components inside" />
      )}
    </>
  );
}

export function List({
  tool,
  comments,
  title,
  about,
  empty,
}: {
  tool: Annotations;
  comments: readonly Comment[];
  title?: string;
  /** A sentence about all of them. */
  about?: string;
  empty?: string;
}) {
  const open = comments.filter(({ isResolved }) => !isResolved);
  const resolved = comments.filter(({ isResolved }) => isResolved);
  const hasFocused = resolved.some(({ id }) => id === tool.focused);
  const card = (comment: Comment) => (
    <CommentCard key={comment.id} {...{ tool, comment }} />
  );
  return (
    <div className="notes">
      {title && (
        <h3>
          <MessageSquare />
          {title} <small>{open.length} open</small>
        </h3>
      )}
      {about && <p>{about}</p>}
      {open.map(card)}
      {open.length === 0 && empty && <p>{empty}</p>}
      {resolved.length > 0 && (
        <details open={hasFocused || undefined}>
          <summary>{resolved.length} resolved</summary>
          {resolved.map(card)}
        </details>
      )}
    </div>
  );
}

function CommentCard({
  tool,
  comment,
}: {
  tool: Annotations;
  comment: Comment;
}) {
  const { id, number, text, severity, by, at, version, addressed } = comment;
  const [mode, setMode] = useState<"edit" | "reply" | "delete" | null>(null);
  const { run, isRunning, failure } = useAction();
  const card = useRef<HTMLElement>(null);
  const isFocused = tool.focused === id;
  useEffect(() => {
    if (!isFocused) return;
    card.current?.scrollIntoView({ block: "nearest" });
    if (tool.takesFocus.current) card.current?.focus();
    tool.takesFocus.current = false;
  }, [isFocused, tool.opened, tool.takesFocus]);
  /** The button that had the focus is gone. */
  function closeEditor() {
    setMode(null);
    card.current?.focus();
  }
  const source = comment.element?.sources[0];
  const isOwn = by.role === "human";
  return (
    <article
      ref={card}
      className={cls("comment", isFocused && "focusedComment")}
      tabIndex={-1}
      aria-label={`Comment ${number}`}
    >
      <div className="row">
        <span className="commentNumber">{number}</span>
        <Place tool={tool} comment={comment} />
        <button
          type="button"
          disabled={isRunning}
          onClick={() =>
            void run({
              type: "resolve-comment",
              ...{ comment: id, version, isResolved: !comment.isResolved },
            })
          }
        >
          {comment.isResolved ? "Reopen" : "Resolve"}
        </button>
      </div>
      {!isOwn && <By {...{ by, at }} />}
      {mode === "edit" ? (
        <Editor comment={comment} kind="edit" onClose={closeEditor} />
      ) : (
        <p>
          <SeverityTag severity={severity} isOnPage={isOnPage(comment)} />
          {text}
        </p>
      )}
      {source && (
        <small className="commentSource">
          {source.file.replace(/^\//, "")}:{source.line}
        </small>
      )}
      {isOwn && !comment.isSent && (
        <small className="commentSource">Not sent to agents</small>
      )}
      {comment.isAboutOldCode && !comment.isResolved && (
        <small className="commentSource noted">
          The code changed before this was saved. Check that it still applies.
        </small>
      )}
      {comment.replies.length > 0 && (
        <ol className="thread">
          {comment.replies.map((reply) => (
            <li key={reply.id}>
              <By {...reply} />
              <p>{reply.text}</p>
            </li>
          ))}
        </ol>
      )}
      {addressed && !comment.isResolved && (
        <p className="addressedNote">
          <strong>{addressed.by} addressed this.</strong> {addressed.text} Check
          the change, then resolve the comment or reply.
        </p>
      )}
      {mode === "reply" && (
        <Editor comment={comment} kind="reply" onClose={closeEditor} />
      )}
      {mode === "delete" && (
        <div className="row commentActions">
          <small>Delete this comment and its replies?</small>
          <button
            type="button"
            disabled={isRunning}
            onClick={() =>
              void run({ type: "delete-comment", comment: id, version })
            }
          >
            Delete comment
          </button>
          <button type="button" onClick={closeEditor}>
            Keep
          </button>
        </div>
      )}
      {mode === null && (
        <div className="row commentActions">
          <button type="button" onClick={() => setMode("reply")}>
            Reply
          </button>
          <button type="button" onClick={() => setMode("edit")}>
            {isOwn ? "Edit" : "Change severity"}
          </button>
          <button type="button" onClick={() => setMode("delete")}>
            Delete
          </button>
        </div>
      )}
      <FailureNote failure={failure} />
    </article>
  );
}

const TIME = new Intl.DateTimeFormat([], {
  ...{ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
});

function By({ by, at }: Pick<Comment, "by" | "at">) {
  return (
    <small className="commentBy">
      {by.role === "agent" && <Bot role="img" aria-label="Agent" />}
      <strong>{by.name}</strong> {TIME.format(at)}
    </small>
  );
}

/** Where the comment was written. A click shows it there again. */
function Place({ tool, comment }: { tool: Annotations; comment: Comment }) {
  const itemNames = useItemNames();
  const placeName = usePlaceName();
  const { items } = useStudio().project;
  const { place, item: about } = comment;
  const isGone = about !== null && items.every(({ id }) => id !== about);
  const gone = isGone && about;
  if (!place)
    return (
      <span className="locate">
        {[gone, "The whole item"].filter(Boolean).join(" · ")}
      </span>
    );
  const host = place.item ?? null;
  const isInner = about !== null && about !== host;
  const named = [about, host].filter((id) => id !== null);
  const parts: ReactNode[] = [
    isInner ? named.flatMap((id) => itemNames([id])).join(" in ") : gone,
    placeName(place),
  ];
  const text = parts.filter(Boolean).join(" · ");
  return tool.canShow(comment) ? (
    <button
      type="button"
      className="locate"
      title="Show it in the preview"
      onClick={() => tool.show(comment)}
    >
      {text}
      <ArrowUpRight />
    </button>
  ) : (
    <span className="locate" title="The app no longer has this preview.">
      {text}
    </span>
  );
}

function usePlaceName(): (place: CommentPlace) => string {
  const { project } = useStudio();
  const { nameOf } = useDesigns();
  return (place) => {
    const screen = [
      `${project.devices[place.device].width} px`,
      project.colorSchemes.length > 1 && place.theme,
    ];
    if (place.view === "site")
      return [place.path, ...screen].filter(Boolean).join(" · ");
    const story = project.items
      .find(({ id }) => id === place.item)
      ?.stories.find(({ slug }) => slug === place.story);
    return [
      place.design === null ? BUILT_NAME : nameOf(place.design),
      story?.name ?? place.story,
      ...screen,
      Object.keys(place.props).length > 0 && "edited props",
    ]
      .filter(Boolean)
      .join(" · ");
  };
}

/** Edits a comment, or writes a reply to it. */
function Editor({
  comment,
  kind,
  onClose,
}: {
  comment: Comment;
  kind: "edit" | "reply";
  onClose: () => void;
}) {
  const isEdit = kind === "edit";
  const key = `${kind} ${comment.id}` as const;
  const written = useSyncExternalStore(watchDrafts, readDrafts).get(key);
  // Until the reviewer writes something, the editor shows the comment as it is.
  const draft = written ?? draftOf(comment, isEdit ? comment.text : "");
  /** Another studio changed the comment that this editor hides. */
  const isOld = isEdit && draft.comment.text !== comment.text;
  const hasNewSeverity =
    isEdit &&
    draft.comment.severity !== comment.severity &&
    draft.base.severity === comment.severity;
  /** An agent's words stay its own. */
  const hasText = !isEdit || comment.by.role === "human";
  const { run, isRunning, failure } = useAction();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const first = form.current?.querySelector<HTMLElement>("textarea, button");
    first?.focus();
    form.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const change = (next: Partial<Written>) =>
    setDraft(key, { ...draft, ...next });
  function close() {
    setDraft(key, null);
    onClose();
  }
  async function save() {
    const text = hasText ? draft.text.trim() : comment.text;
    if (!text || isRunning) return;
    const { id } = comment;
    const { severity, base } = draft;
    const outcome = await run(
      isEdit
        ? {
            type: "edit-comment",
            ...{ comment: id, text, severity, version: base.version },
          }
        : { type: "reply", comment: id, text, isSent: base.isSent },
    );
    if (!outcome.ok) return;
    const now = readDrafts().get(key);
    const saved = outcome.state.comments.find((one) => one.id === id);
    const rest =
      now &&
      (saved ? draftAfterSave({ text, severity }, now, saved, isEdit) : now);
    setDraft(key, rest ?? null);
    // Escape can have closed this editor, and the card may show another one.
    if (!rest && form.current) onClose();
  }
  // After a refused save the reviewer sees the new thread, and can save again.
  useEffect(() => {
    const { version, isSent } = draft.base;
    if (!failure) return;
    if (version === comment.version && isSent === comment.isSent) return;
    setDraft(key, takeOver(draft, comment));
  }, [failure, draft, comment, key]);
  const action = isEdit ? "Save" : "Reply";
  return (
    <form
      ref={form}
      className="commentEditor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // The panel around it also closes with Escape. The text stays for the
        // next time, and Cancel throws it away.
        event.preventDefault();
        onClose();
      }}
    >
      {hasText ? (
        <textarea
          aria-label={isEdit ? "Edit comment" : "Reply"}
          rows={3}
          value={draft.text}
          onChange={({ target }) => change({ text: target.value })}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            void save();
          }}
        />
      ) : (
        <p>{comment.text}</p>
      )}
      {isOld && <small>The comment is now: {comment.text}</small>}
      {hasNewSeverity && (
        <small>
          Someone changed the severity to{" "}
          {severitiesOf(isOnPage(comment))[comment.severity][0]}.
        </small>
      )}
      {isEdit && (
        <SeverityChoice
          value={draft.severity}
          isOnPage={isOnPage(comment)}
          onChange={(severity) => change({ severity })}
        />
      )}
      <FailureNote failure={failure} />
      <div className="row">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button type="submit" disabled={!draft.text.trim() || isRunning}>
          {action}
        </button>
      </div>
    </form>
  );
}
