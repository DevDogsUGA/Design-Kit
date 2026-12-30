import { Check } from "lucide-react";
import { useMemo, useState } from "react";
import {
  arrange,
  bestColumns,
  type Frame,
  labelOf,
  type Size,
} from "../arrange";
import { BUILT, versionsOf, type View } from "../address";
import type { ItemReview, Variation, VariationKey } from "../contract";
import type { ReviewItem } from "../items";
import { DEVICES } from "../project";
import {
  AnnotatedStory,
  CanvasTools,
  type Compare,
  DisplayToggles,
} from "./annotated-story";
import type { Annotations } from "./annotations";
import type { Edits, Prepared } from "./app";
import { Canvas } from "./canvas";
import type { Reports } from "./check-run";
import { CommentBox } from "./comment-box";
import { useDesigns, useStudio } from "./context";
import type { Show } from "./previews";
import { cls, useSize } from "./ui";
import type { VariationReview } from "./variation-review";

const NO_ARGS = {};

/** Every selected preview of an item, on one canvas. */
export function Stage({
  view,
  item,
  review,
  current,
  edits,
  tool,
  report,
  onStale,
  show,
  onPrepared,
  onIsolate,
  compare,
  full,
}: {
  view: View;
  item: ReviewItem;
  review: ItemReview | undefined;
  /** Set while the reviewer approves variations. */
  current: VariationReview | null;
  edits: Edits;
  tool: Annotations;
  report: Reports["report"];
  /** Files of the item changed after its previews had loaded them. */
  onStale: (item: ReviewItem) => void;
  show: Show;
  onPrepared: (storyId: string, prepared: Prepared) => void;
  onIsolate: (frame: Frame) => void;
  compare: Compare;
  full: { isOn: boolean; set: (full: boolean) => void };
}) {
  const { project } = useStudio();
  const { nameOf } = useDesigns();
  const [host, area] = useSize();
  const [sizes, setSizes] = useState<Readonly<Record<string, Size>>>({});
  const layout = useMemo(
    () =>
      arrange({
        versions: versionsOf(item).filter(({ design }) =>
          view.designs.includes(design),
        ),
        stories: view.stories,
        devices: view.devices,
        themes: view.themes,
      }),
    [item, view],
  );
  const { frames, varying } = layout;
  const columns = bestColumns(
    layout,
    ({ id, device }) => sizes[id] ?? project.devices[device],
    area,
  );
  const fitKey = [item.id, columns, ...frames.map(({ id }) => id)].join(" ");
  const hasThemes = project.colorSchemes.length > 1;

  /** The variation that a frame shows. A design has none. */
  function variationOf(frame: Frame): Variation | undefined {
    const key: VariationKey = `${frame.story.slug}/${frame.device}/${frame.theme}`;
    return frame.design === BUILT
      ? review?.variations.find((variation) => variation.key === key)
      : undefined;
  }
  return (
    <div className="canvasHost" ref={host}>
      <Canvas
        label="Previews"
        fitKey={fitKey}
        full={full}
        tools={<CanvasTools {...{ tool, compare }} />}
        display={<DisplayToggles tool={tool} />}
      >
        <div
          className={cls("frames", columns === 1 && "oneColumn")}
          style={{ gridTemplateColumns: `repeat(${columns}, max-content)` }}
        >
          {frames.map((frame) => {
            const { id, at, design, story, device, theme } = frame;
            const label =
              labelOf(frame, varying, nameOf) || DEVICES[device].name;
            const { width, height } = project.devices[device];
            const variation = variationOf(frame);
            // Only the Library shows and resets the changed props.
            const args =
              view.area === "library" ? (edits[story.id] ?? NO_ARGS) : null;
            // Each design is another component, so it has its own page.
            const key = `${item.id} ${design} ${id}`;
            return (
              <section
                className="frame"
                key={key}
                style={{
                  gridColumn: (at % columns) + 1,
                  gridRow: Math.floor(at / columns) + 1,
                }}
              >
                <div className="frameHead">
                  <div className="frameName">
                    {frames.length > 1 && current && variation && (
                      <ApproveToggle
                        label={label}
                        isApproved={variation.isApproved}
                        isDisabled={
                          current.isRunning ||
                          current.isCovered ||
                          current.isFlagged(variation) ||
                          // Taking an approval back needs no preview.
                          !(variation.isApproved || current.isSeen(variation))
                        }
                        onChange={(isApproved) =>
                          current.mark([variation], isApproved)
                        }
                      />
                    )}
                    {frames.length > 1 ? (
                      <button
                        type="button"
                        className="frameLabel"
                        title={`Show only ${label}`}
                        onClick={() => onIsolate(frame)}
                      >
                        <span>{label}</span>
                      </button>
                    ) : (
                      <b className="frameLabel">
                        <span>{label}</span>
                      </b>
                    )}
                  </div>
                  <small className="frameSize">
                    {width} × {height}
                  </small>
                </div>
                <AnnotatedStory
                  tool={tool}
                  place={{
                    ...{ view: "library", item: item.id, device, theme },
                    ...{ story: story.slug, props: args ?? NO_ARGS },
                    design: design === BUILT ? null : design,
                  }}
                  storybook={project.storybook}
                  storyId={story.id}
                  viewMode={item.kind === "docs" ? "docs" : "story"}
                  {...{ theme, hasThemes }}
                  device={project.devices[device]}
                  title={[
                    item.name,
                    design !== BUILT && nameOf(design),
                    story.name,
                    DEVICES[device].name,
                    theme,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  args={args}
                  code={(variation && review?.code) ?? null}
                  onPrepared={({ storyId, ...rest }) =>
                    onPrepared(storyId, rest)
                  }
                  onSize={(size) =>
                    setSizes((before) => ({ ...before, [id]: size }))
                  }
                  onShow={(preview) =>
                    show(
                      key,
                      preview && variation
                        ? {
                            ...preview,
                            item: item.id,
                            variation: variation.key,
                          }
                        : null,
                    )
                  }
                  onResult={(result) => {
                    if (variation && result.storyId === story.id)
                      report({
                        item,
                        variation: variation.key,
                        ...{ result, run: result.run },
                      });
                  }}
                  onStale={() => onStale(item)}
                />
              </section>
            );
          })}
        </div>
      </Canvas>
      {tool.picked && (
        <CommentBox tool={tool} picked={tool.picked} area={view.area} />
      )}
    </div>
  );
}

/** Approves one of several previews, or takes that back. */
function ApproveToggle({
  label,
  isApproved,
  isDisabled,
  onChange,
}: {
  label: string;
  isApproved: boolean;
  isDisabled: boolean;
  onChange: (isApproved: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      className={cls("approveToggle", isApproved && "approved")}
      aria-checked={isApproved}
      aria-label={`Approve ${label}`}
      title={isApproved ? "Undo this approval" : "Approve only this preview"}
      disabled={isDisabled}
      onClick={() => onChange(!isApproved)}
    >
      <i className="tick">{isApproved && <Check />}</i>
    </button>
  );
}
