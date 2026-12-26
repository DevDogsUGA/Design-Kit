import { Clapperboard, MessageSquarePlus } from "lucide-react";
import { type ComponentProps, useState } from "react";
import type {
  ElementSpot,
  FrameReport,
  ReviewRect,
  TrackedElement,
} from "../frame-messages";
import { isSamePlace, type LibraryPlace } from "../places";
import { type Annotations, labelOf } from "./annotations";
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
  const tracked: TrackedElement[] = [];
  if (picked) {
    const { path, name } = picked.element;
    tracked.push({ id: PICKED, path, name });
    const { part } = picked;
    if (part.path !== null && part.name !== null)
      tracked.push({ id: PART, path: part.path, name: part.name });
  }

  function layer(area: ReviewRect) {
    const element = picked && spots.get(PICKED)?.rect;
    const part = picked && spots.get(PART)?.rect;
    return (
      <div className="annotationLayer">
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
    </div>
  );
}
