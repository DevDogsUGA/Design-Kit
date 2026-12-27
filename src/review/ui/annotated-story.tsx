import {
  Clapperboard,
  Columns2,
  MapPin,
  SquareMousePointer,
} from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import type { CommentPlace } from "../comments";
import type {
  ElementSpot,
  FrameReport,
  FrameRequest,
  ReviewRect,
  TrackedElement,
} from "../frame-messages";
import {
  isOnPage,
  isSamePlace,
  type LibraryPlace,
  type Pinned,
  pinsIn,
} from "../places";
import { type Annotations, labelOf } from "./annotations";
import { revealOnCanvas } from "./canvas";
import { useStudio } from "./context";
import { severitiesOf } from "./severity";
import { COMPARE_KEY, INSPECT_KEY, useIsHeld, useShortcuts } from "./shortcuts";
import { type FrameTools, StoryFrame } from "./story-frame";
import { cls, Icon, Tool } from "./ui";

/** Ids of what the popover is about. A comment's id is never one of these. */
const PICKED = "picked";
const PART = "part";
const OUTLINED = "outlined ";

/** While it is on, each click adds a preview and replaces none. */
export interface Compare {
  isOn: boolean;
  set: (isOn: boolean) => void;
}

/** A preview whose elements the reviewer can point at. */
export function AnnotatedStory({
  tool,
  place,
  ...story
}: {
  tool: Annotations;
  place: LibraryPlace;
} & Omit<ComponentProps<typeof StoryFrame>, "tools">) {
  return <StoryFrame {...story} tools={useFrameTools({ tool, place })} />;
}

/** Elements that the reviewer asked to see, such as one component of a page. */
export interface Outlined {
  label: string;
  elements: readonly Omit<TrackedElement, "id">[];
}

/** The outlines, the pins and the picks of one frame. */
export function useFrameTools({
  tool,
  place,
  outlined,
}: {
  tool: Annotations;
  place: CommentPlace;
  outlined?: Outlined | null;
}): FrameTools {
  const [hovered, setHovered] =
    useState<(FrameReport & { type: "hover" })["element"]>(null);
  const [spots, setSpots] = useState<ReadonlyMap<string, ElementSpot>>(
    new Map(),
  );
  const picked =
    tool.picked && isSamePlace(tool.picked.place, place) ? tool.picked : null;
  const comments = useStudio().state?.comments ?? [];
  const pins = tool.hasPins ? pinsIn(place, comments) : [];
  const tracked: TrackedElement[] = pins.map(({ id, element }) => ({
    ...{ id, path: element.path, name: element.name },
  }));
  outlined?.elements.forEach((element, index) =>
    tracked.push({ id: `${OUTLINED}${index}`, ...element }),
  );
  if (picked) {
    const { path, name } = picked.element;
    tracked.push({ id: PICKED, path, name });
    const { subject } = picked;
    if (subject.kind === "item") {
      const { path, name } = subject.part;
      if (path !== null && name !== null)
        tracked.push({ id: PART, path, name });
    }
  }

  const ask = useRef<(request: FrameRequest) => void>(null);
  const drawn = useRef<HTMLDivElement>(null);
  // The page inside scrolls first, because its scroll box can hide the pin.
  useEffect(() => {
    const wanted = tool.revealing.current;
    const pin = pins.find(({ id }) => id === wanted?.comment);
    const spot = pin && spots.get(pin.id);
    if (!wanted || !pin || !spot?.rect) return;
    if (spot.shown || Date.now() > wanted.until) {
      tool.revealing.current = null;
      const button = drawn.current?.querySelector(".pin.focused");
      if (button) revealOnCanvas(button);
    } else if (!wanted.isAsked) {
      wanted.isAsked = true;
      const { path, name } = pin.element;
      ask.current?.({ type: "reveal", path, name });
    }
  });

  function layer(area: ReviewRect) {
    const element = picked && spots.get(PICKED)?.rect;
    const part = picked && spots.get(PART)?.rect;
    return (
      <div className="annotationLayer" ref={drawn}>
        {outlined?.elements.map((_, index) => {
          const rect = spots.get(`${OUTLINED}${index}`)?.shown;
          const label = index === 0 ? outlined.label : undefined;
          return (
            rect && <Outline key={index} {...{ area, rect, label }} isPart />
          );
        })}
        {picked && element && (
          <>
            <Outline area={area} rect={element} label={picked.label} />
            <i
              ref={(node) => {
                tool.anchor.current = node;
              }}
              style={{
                left: element.x - area.x + element.width * picked.point.x,
                top: element.y - area.y + element.height * picked.point.y,
              }}
            />
          </>
        )}
        {part && <Outline area={area} rect={part} isPart />}
        {hovered && (
          <Outline area={area} rect={hovered.rect} label={labelOf(hovered)} />
        )}
        <Pins {...{ tool, pins, spots, area }} />
      </div>
    );
  }
  return {
    isInspecting: tool.isInspecting,
    isPaused: tool.isPaused,
    tracked,
    onReport(report, frame) {
      ask.current = frame.ask;
      switch (report.type) {
        case "hover":
          setHovered(report.element);
          break;
        case "click":
          tool.click(report);
          break;
        case "lost":
          tool.lose(report.pick);
          break;
        case "pick":
          tool.pick(report, place, frame.focus);
          break;
        case "pins":
          setSpots(new Map(report.pins.map((spot) => [spot.id, spot])));
          break;
        case "escape":
          tool.escape();
          break;
        default: {
          const _exhaustive: never = report;
          return _exhaustive;
        }
      }
    },
    layer,
  };
}

function Outline({
  area,
  rect,
  label,
  isPart = false,
}: {
  area: ReviewRect;
  rect: ReviewRect;
  label?: string;
  isPart?: boolean;
}) {
  const [left, top] = [rect.x - area.x, rect.y - area.y];
  return (
    <div
      className={cls("pickOutline", isPart && "scope")}
      style={{ left, top, width: rect.width, height: rect.height }}
    >
      {label && <span className={cls(top < 24 && "inside")}>{label}</span>}
    </div>
  );
}

/** The numbers of the comments, each at the upper right of its element. */
function Pins({
  tool,
  pins,
  spots,
  area,
}: {
  tool: Annotations;
  pins: readonly Pinned[];
  spots: ReadonlyMap<string, ElementSpot>;
  area: ReviewRect;
}) {
  /** Pins of one element are next to each other. */
  const counts = new Map<string, number>();
  return pins.map((comment) => {
    const { id, number, text, severity, addressed, element } = comment;
    const spot = spots.get(id);
    // The frame has not looked for it yet, or a scroll box hides it.
    if (!spot || (spot.rect && !spot.shown)) return null;
    const isLost = !spot.shown;
    const at = isLost ? "" : element.path;
    const before = counts.get(at) ?? 0;
    counts.set(at, before + 1);
    const [left, top] = spot.shown
      ? [spot.shown.x + spot.shown.width - area.x, spot.shown.y - area.y]
      : [0, 0];
    return (
      <button
        key={id}
        type="button"
        className={cls(
          "pin",
          severity,
          addressed !== null && "addressed",
          isLost && "lost",
          tool.focused === id && "focused",
        )}
        style={{
          ["--left" as string]: `${left}px`,
          ["--top" as string]: `${top}px`,
          ["--before" as string]: before,
        }}
        title={
          isLost ? `${text}\nThe element is no longer in this preview.` : text
        }
        aria-label={`${severitiesOf(isOnPage(comment))[severity][0]} comment ${number}${
          isLost ? ", element not found" : ""
        }`}
        onClick={() => tool.open(id)}
      >
        {number}
      </button>
    );
  });
}

/** The toolbar in the upper left corner of the canvas. */
export function CanvasTools({
  tool,
  compare,
}: {
  tool: Annotations;
  compare: Compare;
}) {
  const isAdding = useIsHeld(COMPARE_KEY);
  return (
    <div
      className="canvasControls previewTools"
      role="toolbar"
      aria-label="Tools"
    >
      <Tool
        icon={Columns2}
        name="Compare"
        hint={`Show several designs, devices, themes and stories side by side. Or hold ${COMPARE_KEY} and click them.`}
        keys={COMPARE_KEY}
        isOn={compare.isOn || isAdding}
        onClick={() => compare.set(!compare.isOn)}
      />
      <Tool
        icon={SquareMousePointer}
        name="Inspect"
        hint="Click one element to comment on it or open its component. Hold the key to pick several."
        keys={INSPECT_KEY}
        isOn={tool.isInspecting}
        onClick={tool.toggleInspect}
      />
    </div>
  );
}

/** What the previews show, in the toolbar with the zoom. */
export function DisplayToggles({ tool }: { tool: Annotations }) {
  const { isPaused, setPaused, hasPins, setPins } = tool;
  useShortcuts({
    // A approves the variations on screen.
    M: () => setPaused(!isPaused),
    P: () => setPins(!hasPins),
  });
  return (
    <>
      <Icon
        icon={Clapperboard}
        title="Animations"
        hint="Play or pause the animations in the previews."
        keys="M"
        active={!isPaused}
        onClick={() => setPaused(!isPaused)}
      />
      <Icon
        icon={MapPin}
        title="Pins"
        hint="Show or hide the comment pins."
        keys="P"
        active={hasPins}
        onClick={() => setPins(!hasPins)}
      />
    </>
  );
}
