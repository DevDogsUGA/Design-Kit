import { useState } from "react";
import {
  type Arrangement,
  bestColumns,
  type Frame,
  labelOf,
  type Size,
} from "../arrange";
import type { ReviewItem } from "../items";
import { DEVICES, type ReviewProject } from "../project";
import { Canvas } from "./canvas";
import type { Edits, Prepared } from "./app";
import { StoryFrame } from "./story-frame";
import { useSize } from "./ui";

const NO_ARGS = {};

export function Stage({
  project,
  item,
  layout,
  edits,
  onPrepared,
  onIsolate,
  isFull,
  setFull,
}: {
  project: ReviewProject;
  item: ReviewItem;
  layout: Arrangement;
  edits: Edits;
  onPrepared: (storyId: string, prepared: Prepared) => void;
  onIsolate: (frame: Frame) => void;
  isFull: boolean;
  setFull: (full: boolean) => void;
}) {
  const [host, area] = useSize();
  const [sizes, setSizes] = useState<Readonly<Record<string, Size>>>({});
  const { frames, varying } = layout;
  const columns = bestColumns(
    layout,
    ({ id, device }) => sizes[id] ?? DEVICES[device],
    area,
  );
  const fitKey = [item.id, columns, ...frames.map(({ id }) => id)].join(" ");
  return (
    <div className="canvasHost" ref={host}>
      <Canvas fitKey={fitKey} isFull={isFull} setFull={setFull}>
        <div
          className="frames"
          style={{ gridTemplateColumns: `repeat(${columns}, max-content)` }}
        >
          {frames.map((frame) => {
            const { id, story, device, theme } = frame;
            const label = labelOf(frame, varying);
            return (
              <section className="frame" key={`${item.id} ${id}`}>
                {label && (
                  <button
                    type="button"
                    className="frameLabel"
                    title={`Show only ${label}`}
                    onClick={() => onIsolate(frame)}
                  >
                    <span>{label}</span>
                  </button>
                )}
                <StoryFrame
                  storybook={project.storybook}
                  storyId={story.id}
                  viewMode={item.kind === "docs" ? "docs" : "story"}
                  theme={project.colorSchemes.length > 1 ? theme : null}
                  device={DEVICES[device]}
                  title={[
                    item.name,
                    story.name,
                    DEVICES[device].name,
                    theme,
                  ].join(", ")}
                  args={edits[story.id] ?? NO_ARGS}
                  onPrepared={({ storyId, ...rest }) =>
                    onPrepared(storyId, rest)
                  }
                  onSize={(size) =>
                    setSizes((before) => ({ ...before, [id]: size }))
                  }
                />
              </section>
            );
          })}
        </div>
      </Canvas>
    </div>
  );
}
