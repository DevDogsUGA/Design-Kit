import { ArrowRight, Globe } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ReviewState } from "../contract";
import type { Area } from "../address";
import type { Part } from "../places";
import { pagesOf } from "../site";
import type { Annotations, Picked } from "./annotations";
import { count, FailureNote, useStudio } from "./context";
import { SeverityChoice } from "./severity";
import { reopenedBy } from "./status";
import { navigate } from "./use-address";

/** Space to the click, and to the edges of the canvas. */
const GAP = 16;
const EDGE = 8;
/** The click is this far from the left side of the box. */
const INDENT = 24;

/** Where the comment goes, when that is not what the reviewer expects. */
function noteOn(
  { parts, part }: Picked,
  isBlocking: boolean,
  state: ReviewState,
): string | null {
  if (!part) return null;
  const { id, name } = part.item;
  const reopened = isBlocking ? reopenedBy([id], state) : [];
  const others = reopened.filter((other) => other !== id).length;
  if (reopened.includes(id))
    return others > 0
      ? `This reopens ${name} and ${count(others, "approved item")} that ${others === 1 ? "uses" : "use"} it.`
      : `This reopens ${name}.`;
  return part === parts[0]
    ? null
    : `The comment appears in the review of ${name}.`;
}

/** The one popover of Inspect: a comment on the element, and its component. */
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
  const closer = useRef<HTMLButtonElement>(null);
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
  useEffect(() => (field.current ?? closer.current)?.focus(), [picked.element]);

  const [outer] = picked.parts;
  const { part, next } = picked;
  const isOnSite = picked.place.view === "site";
  const page =
    part && !isOnSite
      ? pagesOf(part.item.id, site.pages).find(({ path }) => path !== null)
      : null;
  const note = state && noteOn(picked, draft.severity === "blocking", state);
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
          <PartPath {...{ picked, note, choose: tool.choosePart }} />
        </>
      )}
      {part && !next && (part !== outer || isOnSite || page) && (
        <div className="partActions">
          {(part !== outer || isOnSite) && (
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
      {part ? (
        <>
          <textarea
            ref={field}
            aria-label="Comment"
            placeholder="What should change?"
            rows={3}
            value={draft.text}
            onChange={({ target }) =>
              setDraft({ ...draft, text: target.value })
            }
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              if (event.nativeEvent.isComposing) return;
              event.preventDefault();
              tool.save();
            }}
          />
          <SeverityChoice
            value={draft.severity}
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
        </>
      ) : (
        <>
          <p>
            This page is not an item of the library, and no item is around this
            element. So it takes no comment.
          </p>
          <div className="row">
            <button ref={closer} type="button" onClick={tool.escape}>
              Close
            </button>
          </div>
        </>
      )}
    </form>
  );
}

/** The components around the element, from the item in the preview inward. */
function PartPath({
  picked,
  note,
  choose,
}: {
  picked: Picked;
  note: string | null;
  choose: (part: Part) => void;
}) {
  const { parts, part } = picked;
  if (parts.length < 2)
    return note && <small className="partNote">{note}</small>;
  return (
    <div className="partPath">
      <div role="group" aria-label="Comment on">
        {parts.map((other) => (
          <button
            key={other.item.id}
            type="button"
            aria-pressed={other === part}
            onClick={() => choose(other)}
          >
            {other.item.name}
          </button>
        ))}
      </div>
      {note && <small>{note}</small>}
    </div>
  );
}
