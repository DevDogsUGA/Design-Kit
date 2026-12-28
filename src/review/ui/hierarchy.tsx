import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useState } from "react";
import type { Area } from "../address";
import type { ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { Canvas } from "./canvas";
import { useStudio } from "./context";
import { type GraphNode, layoutGraph, NODE } from "./graph";
import { Mark } from "./marks";
import { emphasisOf, SHOWN_STATUSES, shownStatus } from "./status";
import { cls, StudioLink } from "./ui";

interface HierarchyProps {
  area: Area;
  item: ReviewItem;
  state: ReviewState;
}

/** The direct connections of an item. The full graph is one click away. */
export function Hierarchy({ area, item, state }: HierarchyProps) {
  const [showsAll, setShowsAll] = useState(false);
  const { uses = [], usedBy = [] } = state.items[item.id] ?? {};
  const direct = new Set([item.id, ...uses, ...usedBy]);
  const more = layoutGraph(item.id, state.items).nodes.filter(
    ({ id }) => !direct.has(id),
  ).length;
  return (
    <>
      {showsAll && more > 0 ? (
        <Graph area={area} item={item} state={state} />
      ) : (
        <div className="direct">
          <Neighbors title="Depends on" ids={uses} area={area} state={state} />
          <strong className="graphNode self" aria-current="true">
            {item.name}
          </strong>
          <Neighbors title="Used by" ids={usedBy} area={area} state={state} />
        </div>
      )}
      {more > 0 && (
        <button
          type="button"
          className="link showMore"
          aria-expanded={showsAll}
          onClick={() => setShowsAll(!showsAll)}
        >
          {showsAll ? <ChevronsDownUp /> : <ChevronsUpDown />}
          {showsAll ? "Show direct connections only" : `Show ${more} more`}
        </button>
      )}
    </>
  );
}

function Neighbors({
  title,
  ids,
  area,
  state,
}: {
  title: string;
  ids: readonly string[];
  area: Area;
  state: ReviewState;
}) {
  return (
    <div className="neighbors" role="group" aria-label={title}>
      <small>
        {title}
        {ids.length === 0 && ": nothing"}
      </small>
      {ids.length > 0 && (
        <div>
          {ids.map((id) => (
            <NodeLink key={id} id={id} area={area} state={state} />
          ))}
        </div>
      )}
    </div>
  );
}

/** A link to an item. An item that Storybook no longer lists has no link. */
function NodeLink({
  id,
  area,
  state,
  node,
  onActive,
}: {
  id: string;
  area: Area;
  state: ReviewState;
  /** Its place in the graph. */
  node?: GraphNode;
  onActive?: (id: string | null) => void;
}) {
  const { project, links } = useStudio();
  const item = project.items.find((other) => other.id === id);
  const review = state.items[id];
  if (!item || !review) return null;
  const status = shownStatus(review);
  return (
    <StudioLink
      className={cls("graphNode", emphasisOf(status))}
      href={links[area](item)}
      style={
        node && {
          left: node.x - NODE.width / 2,
          top: node.y,
          width: NODE.width,
          height: NODE.height,
        }
      }
      aria-label={`${item.name}, ${SHOWN_STATUSES[status]}`}
      title={`${item.name} · ${SHOWN_STATUSES[status]}`}
      onPointerEnter={() => onActive?.(id)}
      onPointerLeave={() => onActive?.(null)}
      onFocus={() => onActive?.(id)}
      onBlur={() => onActive?.(null)}
    >
      <Mark status={status} />
      <span>{item.name}</span>
    </StudioLink>
  );
}

function Graph({ area, item, state }: HierarchyProps) {
  const [active, setActive] = useState<string | null>(null);
  const { nodes, edges, captions, width, height } = layoutGraph(
    item.id,
    state.items,
  );
  const focus = active ?? item.id;
  return (
    <Canvas
      label="Hierarchy"
      className="hierarchy"
      fitKey={item.id}
      padding={14}
      smallest={0.8}
    >
      <div className="graph" style={{ width, height }}>
        <svg aria-hidden="true" width={width} height={height}>
          {edges
            .map((edge) => ({
              ...edge,
              isLit: edge.from.id === focus || edge.to.id === focus,
            }))
            // A lit line is above the others.
            .sort((a, b) => Number(a.isLit) - Number(b.isLit))
            .map(({ from, to, isLit }) => {
              const start = from.y + NODE.height;
              const bend = Math.min(40, (to.y - start) / 2);
              return (
                <path
                  key={`${from.id} ${to.id}`}
                  className={cls(isLit && "lit")}
                  d={`M${from.x} ${start}C${from.x} ${start + bend} ${to.x} ${to.y - bend} ${to.x} ${to.y}`}
                />
              );
            })}
        </svg>
        {captions.map(({ y, text }) => (
          <small key={text} style={{ top: y }}>
            {text}
          </small>
        ))}
        {nodes.map((node) =>
          node.id === item.id ? (
            <strong
              key={node.id}
              className="graphNode self"
              data-focus-node=""
              aria-current="true"
              style={{
                left: node.x - NODE.width / 2,
                top: node.y,
                width: NODE.width,
                height: NODE.height,
              }}
            >
              {item.name}
            </strong>
          ) : (
            <NodeLink
              key={node.id}
              id={node.id}
              area={area}
              state={state}
              node={node}
              onActive={setActive}
            />
          ),
        )}
      </div>
    </Canvas>
  );
}
