/** What the reviewer points at in the previews, and the comment on it. */
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Area } from "../address";
import type { Comment, Severity } from "../comments";
import type { FrameReport } from "../frame-messages";
import type { ReviewItem } from "../items";
import { type LibraryPlace, type Part, partsAt } from "../places";
import { isTyping } from "./canvas";
import { useAction, useStudio } from "./context";
import type { Failure } from "./data";
import { isWorkspaceCovered } from "./drawer";
import { useAddress } from "./use-address";

export interface Picked {
  place: LibraryPlace;
  element: NonNullable<Comment["element"]>;
  label: string;
  parts: [Part, ...Part[]];
  /** The one that the comment belongs to. */
  part: Part;
  /** Where the click was in the element, from 0 to 1. */
  point: { x: number; y: number };
  /**
   * `ItemReview.source` of each part when the reviewer picked the element. The
   * code can change while they write.
   */
  sources: Readonly<Record<string, string>>;
  /** After a pick with the keyboard, the focus goes back to the preview. */
  refocus: (() => void) | null;
}

export interface Draft {
  text: string;
  severity: Severity;
}
const BLANK: Draft = { text: "", severity: "blocking" };

export interface Annotations {
  isInspecting: boolean;
  setInspecting: (isOn: boolean) => void;
  isPaused: boolean;
  setPaused: (isPaused: boolean) => void;
  picked: Picked | null;
  /** The place of the click on screen, for the box next to it. */
  anchor: RefObject<HTMLElement | null>;
  pick: (
    report: FrameReport & { type: "pick" },
    place: LibraryPlace,
    focus: () => void,
  ) => void;
  choosePart: (part: Part) => void;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  /** Saves the draft as a comment. */
  save: () => void;
  isSaving: boolean;
  failure: Failure | null;
  /** Throws the draft away. */
  cancel: () => void;
  /** Closes the box, or turns Inspect off when no box is open. */
  escape: () => void;
}

/** "Card · h2", or only the tag for an element without a component. */
export const labelOf = ({
  name,
  component,
}: {
  name: string;
  component?: string | null;
}): string =>
  // A story's own function has a name that says nothing, such as "render".
  component && /^[A-Z]/.test(component) ? `${component} · ${name}` : name;

export function useAnnotations({
  area,
  item,
  onAdded,
}: {
  area: Area;
  item: ReviewItem | null;
  onAdded: (comment: Comment, about: ReviewItem) => void;
}): Annotations {
  const { project, state } = useStudio();
  const [isInspecting, setInspecting] = useState(true);
  const [isPaused, setPaused] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  /** It outlives the box, so choosing another element keeps the text. */
  const [draft, setDraft] = useState(BLANK);
  const { run, isRunning: isSaving, failure } = useAction();
  const anchor = useRef<HTMLElement>(null);

  // Library and Review both open with Inspect on.
  useEffect(() => setInspecting(true), [area]);
  // Another view does not have the element. The text waits for the next one.
  const address = useAddress();
  useEffect(() => setPicked(null), [address]);

  function close() {
    picked?.refocus?.();
    setPicked(null);
  }
  function escape() {
    if (picked) close();
    else setInspecting(false);
  }
  async function save() {
    const text = draft.text.trim();
    if (!picked || !text || isSaving) return;
    const { place, element, part, sources } = picked;
    const outcome = await run({
      type: "add-comment",
      item: part.item.id,
      ...{ place, element, text, severity: draft.severity },
      source: sources[part.item.id] ?? null,
    });
    // The text stays in the box, so nothing is lost.
    if (!outcome.ok) return;
    setDraft(BLANK);
    close();
    const added = outcome.state.comments.findLast(
      (comment) => comment.item === part.item.id && comment.text === text,
    );
    if (added) onAdded(added, part.item);
  }

  const press = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    press.current = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || document.querySelector("dialog[open]")) return;
      const isInBox =
        event.target instanceof Element && event.target.closest(".commentBox");
      // Another field uses Escape itself.
      if (isTyping(event) && !isInBox) return;
      if (!picked && (!isInspecting || isWorkspaceCovered())) return;
      event.preventDefault();
      escape();
    };
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => press.current(event);
    // Before the canvas, which leaves the full screen with the same key.
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  return {
    ...{ isInspecting, isPaused, setPaused, picked, anchor, draft, setDraft },
    ...{ isSaving, failure, escape },
    setInspecting(isOn) {
      setInspecting(isOn);
      if (!isOn) setPicked(null);
    },
    pick(report, place, focus) {
      if (!item || !state?.items[item.id] || isSaving) return;
      const { rect: _, ...element } = report.element;
      const parts = partsAt(report.parts, {
        ...{ item, items: project.items, reviews: state.items },
      });
      setPicked({
        ...{ place, element, parts, part: parts[0], point: report.point },
        label: labelOf({
          name: element.name,
          component: element.sources[0]?.component,
        }),
        sources: Object.fromEntries(
          parts.flatMap(({ item: { id } }) => {
            const source = state.items[id]?.source;
            return source === undefined ? [] : [[id, source]];
          }),
        ),
        refocus: report.isKeyboard ? focus : null,
      });
    },
    choosePart: (part) => setPicked(picked && { ...picked, part }),
    save: () => void save(),
    cancel() {
      setDraft(BLANK);
      close();
    },
  };
}
