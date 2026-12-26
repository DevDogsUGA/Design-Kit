/** What the reviewer points at in the previews, and the comment on it. */
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BUILT, formatAddress, type View } from "../address";
import type { Comment } from "../comments";
import type { FrameReport } from "../frame-messages";
import type { ReviewItem } from "../items";
import { findPreview, type LibraryPlace, type Part, partsAt } from "../places";
import { useAction, useStudio } from "./context";
import type { Failure } from "./data";
import { typedSince, type Written } from "./drafts";
import { isWorkspaceCovered } from "./drawer";
import { INSPECT_KEY, isTyping, useIsHeld } from "./shortcuts";
import { navigate, useAddress } from "./use-address";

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
  /** `ItemReview.earlierMoves` of each part, from the same moment. */
  earlierMoves: Readonly<Record<string, readonly string[]>>;
  /** After a pick with the keyboard, the focus goes back to the preview. */
  refocus: (() => void) | null;
}

const BLANK: Written = { text: "", severity: "blocking" };

export interface Annotations {
  /** The next click in a preview picks an element, and then this is off. */
  isInspecting: boolean;
  toggleInspect: () => void;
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
  draft: Written;
  setDraft: (draft: Written) => void;
  /** Saves the draft as a comment. */
  save: () => void;
  isSaving: boolean;
  failure: Failure | null;
  /** Throws the draft away. */
  cancel: () => void;
  hasPins: boolean;
  setPins: (hasPins: boolean) => void;
  /** The comment whose pin has to move into view, when its preview has it. */
  revealing: RefObject<{
    comment: string;
    until: number;
    /** The page inside the frame got the request to scroll. */
    isAsked: boolean;
  } | null>;
  /** The comment whose thread or pin the reviewer chose last. */
  focused: string | null;
  /** Counts up each time that the reviewer asks for a thread. */
  opened: number;
  /** The next thread that shows takes the focus, because someone asked for it. */
  takesFocus: RefObject<boolean>;
  /** Shows the thread of a comment. */
  open: (comment: string) => void;
  canShow: (comment: Comment) => boolean;
  /** Restores the preview where the comment was written. */
  show: (comment: Comment) => void;
  /** Turns Inspect off, or closes the box when it is off. */
  escape: () => void;
}

/** Time for the preview of a comment to open and find its element. */
const REVEAL_MS = 10_000;
/** A shorter press of the key is like a click on the button. */
const TAP_MS = 250;

/**
 * Inspect as in the developer tools of a browser. The button or a tap of the key
 * arms it for one pick. While the reviewer holds the key, every click picks.
 */
function useInspect(area: View["area"]) {
  const [isArmed, setArmed] = useState(false);
  const isHeld = useIsHeld(INSPECT_KEY);
  const press = useRef<{ at: number; wasOn: boolean } | null>(null);
  useLayoutEffect(() => {
    if (isHeld) {
      press.current = { at: Date.now(), wasOn: isArmed };
      return;
    }
    const last = press.current;
    if (!last) return;
    press.current = null;
    setArmed(!last.wasOn && Date.now() - last.at < TAP_MS);
    // Only the key ends a press.
  }, [isHeld]);
  useEffect(() => setArmed(false), [area]);
  return {
    isArmed,
    isInspecting: isArmed || isHeld,
    toggle: () => setArmed(!isArmed),
    /** After a pick, or when the reviewer stops. */
    disarm() {
      setArmed(false);
      if (press.current) press.current = { at: 0, wasOn: true };
    },
  };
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
  view,
  onAdded,
  openPanel,
  onShow,
}: {
  view: View;
  onAdded: (about: ReviewItem) => void;
  /** Without `isAsked`, only next to the preview and not over it. */
  openPanel: (isAsked: boolean) => void;
  /** Before the page opens the address of a comment's preview. */
  onShow: (to: {
    address: string;
    storyId: string;
    props: LibraryPlace["props"];
  }) => void;
}): Annotations {
  const { area, item, step } = view;
  const { project, state } = useStudio();
  const inspect = useInspect(area);
  const [isPaused, setPaused] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  /** It outlives the box, so choosing another element keeps the text. */
  const [draft, setDraft] = useState(BLANK);
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  });
  const { run, isRunning: isSaving, failure } = useAction();
  const anchor = useRef<HTMLElement>(null);
  const [hasPins, setPins] = useState(true);
  const revealing: Annotations["revealing"] = useRef(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [opened, setOpened] = useState(0);
  const takesFocus = useRef(false);

  // Another view does not have the element. The text waits for the next one.
  const address = useAddress();
  useEffect(() => setPicked(null), [address]);

  function close() {
    picked?.refocus?.();
    setPicked(null);
  }
  function escape() {
    if (inspect.isArmed) inspect.disarm();
    else if (picked) close();
  }
  async function save() {
    const text = draft.text.trim();
    if (!picked || !text || isSaving) return;
    const { place, element, part, sources, earlierMoves } = picked;
    const outcome = await run({
      type: "add-comment",
      item: part.item.id,
      ...{ place, element, text, severity: draft.severity },
      source: sources[part.item.id] ?? null,
      earlierMoves: [part.item.id, place.item].flatMap(
        (id) => earlierMoves[id] ?? [],
      ),
    });
    // The text stays in the box, so nothing is lost.
    if (!outcome.ok) return;
    // The reviewer can go on with another comment before the answer comes.
    const rest = typedSince(text, latest.current.text);
    setDraft(rest ? { ...latest.current, text: rest } : BLANK);
    if (!rest) close();
    const added = outcome.state.comments.findLast(
      (comment) => comment.item === part.item.id && comment.text === text,
    );
    if (added) openThread(added.id, false);
    onAdded(part.item);
  }
  function openThread(comment: string, isAsked: boolean) {
    setFocused(comment);
    takesFocus.current = isAsked;
    setOpened((count) => count + 1);
    openPanel(isAsked);
  }
  function show(comment: Comment) {
    const found = findPreview(comment.place, project.items);
    if (!found) return;
    const { place, story } = found;
    const hasProps = Object.keys(place.props).length > 0;
    const isVariation =
      step === "variations" && item?.id === place.item && !place.design;
    const address = formatAddress(
      {
        item: found.item,
        // Only the Library shows changed props.
        ...(area === "library" || hasProps
          ? { area: "library" }
          : { area, step: isVariation ? step : "comments" }),
        ...{ designs: [place.design ?? BUILT], stories: [place.story] },
        ...{ devices: [place.device], themes: [place.theme] },
      },
      project,
    );
    setFocused(comment.id);
    setPins(true);
    const until = Date.now() + REVEAL_MS;
    revealing.current = { comment: comment.id, until, isAsked: false };
    onShow({ address, storyId: story.id, props: place.props });
    navigate(address, "push");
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
      if (!picked && (!inspect.isArmed || isWorkspaceCovered())) return;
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
    ...{ isPaused, setPaused, picked, anchor, draft, setDraft },
    isInspecting: inspect.isInspecting,
    toggleInspect: inspect.toggle,
    ...{ isSaving, failure, escape, focused, opened, show },
    ...{ hasPins, setPins, revealing, takesFocus },
    open: (comment) => openThread(comment, true),
    canShow: ({ place }) => findPreview(place, project.items) !== null,
    pick(report, place, focus) {
      inspect.disarm();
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
        earlierMoves: Object.fromEntries(
          parts.map(({ item: { id } }) => [
            id,
            state.items[id]?.earlierMoves ?? [],
          ]),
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
