import { ArrowRight, Globe } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ReviewState } from "../contract";
import type { Area } from "../address";
import type { Subject } from "../places";
import { pagesOf, type SitePage } from "../site";
import { type Annotations, type Picked, subjectName } from "./annotations";
import { count, FailureNote, useStudio } from "./context";
import { SeverityChoice } from "./severity";
import { reopenedBy } from "./status";
import { navigate } from "./use-address";

/** Space to the click, and to the edges of the canvas. */
const GAP = 16;
const EDGE = 8;
/** The click is this far from the left side of the box. */
const INDENT = 24;

/**
 * What the comment is about and what waits for it. In the other views, only when
 * that is not what the reviewer expects.
 */
function noteOn(
  { subjects, subject, place }: Picked,
  isBlocking: boolean,
  state: ReviewState,
  pages: readonly SitePage[],
): string | null {
  const name = subjectName(subject, place, pages);
  if (subject.kind === "page")
    return `About the page ${name}. It holds up no approval.`;
  const { id } = subject.part.item;
  const reopened = isBlocking ? reopenedBy([id], state) : [];
  const others = reopened.filter((other) => other !== id).length;
  const reopens = !reopened.includes(id)
    ? null
    : others > 0
      ? `This reopens ${name} and ${count(others, "approved item")} that ${others === 1 ? "uses" : "use"} it.`
      : `This reopens ${name}.`;
  if (place.view === "site") {
    const waits = isBlocking
      ? "Its approval waits until you resolve the comment."
      : "It holds up no approval.";
    return [`About ${name}.`, waits, reopens].filter(Boolean).join(" ");
  }
  if (reopens) return reopens;
  return subject === subjects[0]
    ? null
    : `The comment appears in the review of ${name}.`;
}

/** The one popover of Inspect: a comment on the element, and what it is about. */
export function CommentBox({
  tool,
  picked,
  area,
}: {
  tool: Annotations;
  picked: Picked;
  area: Area;
}) {
  const { state, links, site } = useStudio();
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const { anchor, draft, setDraft, isSaving } = tool;

  // The element moves with the page and with the canvas, and neither says so.
  useEffect(() => {
    let request = 0;
    function follow() {
      request = requestAnimationFrame(follow);
      const box = form.current;
      const parent = box?.offsetParent;
      if (!box || !parent) return;
      const point = anchor.current?.getBoundingClientRect();
      // Without the element, the box stays where it is.
      if (!point && box.style.visibility === "visible") return;
      const all = parent.getBoundingClientRect();
      const x = (point?.x ?? all.x) - all.x;
      const y = (point?.y ?? all.y) - all.y;
      const { offsetWidth: width, offsetHeight: height } = box;
      const below = y + GAP;
      const top = below + height > all.height - EDGE ? y - height - GAP : below;
      const within = (value: number, size: number, whole: number) =>
        `${Math.round(Math.max(EDGE, Math.min(value, whole - size - EDGE)))}px`;
      box.style.left = within(x - INDENT, width, all.width);
      box.style.top = within(top, height, all.height);
      box.style.visibility = "visible";
    }
    follow();
    return () => cancelAnimationFrame(request);
  }, [anchor]);
  // A hidden field takes no focus, so this comes after the first placement.
  useEffect(() => field.current?.focus(), [picked.element]);

  const { subject, next } = picked;
  const part = subject.kind === "item" ? subject.part : null;
  const isInner = subject !== picked.subjects[0];
  const isOnSite = picked.place.view === "site";
  const page =
    part && !isOnSite
      ? pagesOf(part.item.id, site.pages).find(({ path }) => path !== null)
      : null;
  const note =
    state && noteOn(picked, draft.severity === "blocking", state, site.pages);
  return (
    <form
      ref={form}
      className="commentBox"
      style={{ visibility: "hidden" }}
      aria-label={`Comment on ${picked.label}`}
      onSubmit={(event) => {
        event.preventDefault();
        tool.save();
      }}
    >
      {next ? (
        <p role="status">
          {next === "loading"
            ? "Loading the element that you clicked."
            : "The preview no longer has the element that you clicked. Pick one again."}
        </p>
      ) : (
        <>
          <strong>{picked.label}</strong>
          <SubjectPath {...{ picked, note, choose: tool.chooseSubject }} />
        </>
      )}
      {part && !next && (isInner || isOnSite || page) && (
        <div className="partActions">
          {(isInner || isOnSite) && (
            <button
              type="button"
              onClick={() => navigate(links[area](part.item), "push")}
            >
              <ArrowRight />
              Open {part.item.name}
            </button>
          )}
          {page?.path && (
            <button
              type="button"
              onClick={() =>
                navigate(links.site(page.path ?? "/", part.item), "push")
              }
            >
              <Globe />
              See it on the site
            </button>
          )}
        </div>
      )}
      <textarea
        ref={field}
        aria-label="Comment"
        placeholder="What should change?"
        rows={3}
        value={draft.text}
        onChange={({ target }) => setDraft({ ...draft, text: target.value })}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey) return;
          if (event.nativeEvent.isComposing) return;
          event.preventDefault();
          tool.save();
        }}
      />
      <SeverityChoice
        value={draft.severity}
        isOnPage={subject.kind === "page"}
        isDisabled={isSaving}
        onChange={(severity) => setDraft({ ...draft, severity })}
      />
      <FailureNote failure={tool.failure} />
      <div className="row">
        <small>Shift+Enter for a new line</small>
        <button type="button" onClick={tool.cancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="primary"
          disabled={!draft.text.trim() || isSaving || next !== null}
        >
          Add
        </button>
      </div>
    </form>
  );
}

/** What the comment can be about, from the preview or the page inward. */
function SubjectPath({
  picked,
  note,
  choose,
}: {
  picked: Picked;
  note: string | null;
  choose: (subject: Subject) => void;
}) {
  const { subjects, subject } = picked;
  if (subjects.length < 2)
    return note && <small className="partNote">{note}</small>;
  return (
    <div className="partPath">
      <div role="group" aria-label="Comment on">
        {subjects.map((other) => (
          <button
            key={other.kind === "item" ? other.part.item.id : ""}
            type="button"
            aria-pressed={other === subject}
            onClick={() => choose(other)}
          >
            {other.kind === "item" ? other.part.item.name : "This page"}
          </button>
        ))}
      </div>
      {note && <small>{note}</small>}
    </div>
  );
}
