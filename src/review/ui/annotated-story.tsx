import { Clapperboard, MapPin, MessageSquarePlus } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import type {
  ElementSpot,
  FrameReport,
  FrameRequest,
  ReviewRect,
  TrackedElement,
} from "../frame-messages";
import { isSamePlace, type LibraryPlace, type Pinned, pinsIn } from "../places";
import { type Annotations, labelOf } from "./annotations";
import { revealOnCanvas } from "./canvas";
import { useStudio } from "./context";
import { SEVERITIES } from "./severity";
import { StoryFrame } from "./story-frame";
import { cls, Switch } from "./ui";

/** Ids of what the popover is about. A comment's id is never one of these. */
const PICKED = "picked";
const PART = "part";

/** A preview whose elements the reviewer can point at. */
export function AnnotatedStory({
  tool,
  place,
  ...story
}: {
  tool: Annotations;
  place: LibraryPlace;
} & Omit<ComponentProps<typeof StoryFrame>, "tools">) {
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
  if (picked) {
    const { path, name } = picked.element;
    tracked.push({ id: PICKED, path, name });
    const { part } = picked;
    if (part.path !== null && part.name !== null)
      tracked.push({ id: PART, path: part.path, name: part.name });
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
        {!tool.picked && hovered && (
          <Outline area={area} rect={hovered.rect} label={labelOf(hovered)} />
        )}
        <Pins {...{ tool, pins, spots, area }} />
      </div>
    );
  }
  return (
    <StoryFrame
      {...story}
      tools={{
        isInspecting: tool.isInspecting,
        isPaused: tool.isPaused,
        tracked,
        onReport(report, frame) {
          ask.current = frame.ask;
          switch (report.type) {
            case "hover":
              setHovered(report.element);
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
      }}
    />
  );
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
  return pins.map(({ id, number, text, severity, addressed, element }) => {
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
        aria-label={`${SEVERITIES[severity][0]} comment ${number}${
          isLost ? ", element not found" : ""
        }`}
        onClick={() => tool.open(id)}
      >
        {number}
      </button>
    );
  });
}

/** The switches in the upper left corner of the canvas. */
export function CanvasTools({ tool }: { tool: Annotations }) {
  return (
    <div
      className="canvasControls previewTools"
      data-tips="right"
      role="toolbar"
      aria-label="Preview options"
    >
      <Switch
        icon={MessageSquarePlus}
        label="Inspect"
        hint="Click an element to comment on it or open its component. Escape turns this off."
        checked={tool.isInspecting}
        onChange={tool.setInspecting}
      />
      <Switch
        icon={Clapperboard}
        label="Animations"
        hint="Play or pause the animations in the previews."
        checked={!tool.isPaused}
        onChange={(isOn) => tool.setPaused(!isOn)}
      />
      <Switch
        icon={MapPin}
        label="Pins"
        hint="Show or hide the comment pins."
        checked={tool.hasPins}
        onChange={tool.setPins}
      />
    </div>
  );
}
