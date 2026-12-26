import { type MouseEvent, useEffect, useMemo, useState } from "react";
import { choose, formatAddress, readAddress, type View } from "../address";
import { arrange, type Frame } from "../arrange";
import type { ReviewItem } from "../items";
import type { ReviewProject } from "../project";
import type { PropValue } from "../props";
import { Header, ViewBar } from "./bars";
import { useProject } from "./data";
import { Details } from "./details";
import { Library } from "./library";
import { Resizer, usePanels } from "./panels";
import { readSaved, save } from "./saved";
import { Stage } from "./stage";
import { Tooltips } from "./tooltips";
import { cls, StudioLink, useSize } from "./ui";
import { navigate, useAddress } from "./use-address";

/** Changed props by Storybook id. They last until a reload. */
export type Edits = Readonly<Record<string, Record<string, PropValue>>>;
/** What a preview frame reports about its story. */
export interface Prepared {
  initialArgs: unknown;
  argTypes: unknown;
}

const COMPACT_WIDTH = 900;

export function App() {
  const { project, error } = useProject();
  if (project) return <Studio project={project} error={error} />;
  return (
    <main className="message">
      {error ? <p role="alert">{error}</p> : <p>Loading the stories.</p>}
    </main>
  );
}

function Studio({
  project,
  error,
}: {
  project: ReviewProject;
  error: string | null;
}) {
  const address = useAddress();
  const view = useMemo(() => {
    const { pathname, search } = new URL(address, location.origin);
    return readAddress({ pathname, search }, project);
  }, [address, project]);
  const { item } = view;

  const [isDark, setDark] = useState(() => {
    const saved = readSaved("dark");
    return typeof saved === "boolean"
      ? saved
      : matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const [isMulti, setMulti] = useState(false);
  const [isFull, setFull] = useState(false);
  const [edits, setEdits] = useState<Edits>({});
  const [prepared, setPrepared] = useState<Readonly<Record<string, Prepared>>>(
    {},
  );
  const [shell, { width }] = useSize();
  const isCompact = width > 0 && width < COMPACT_WIDTH;
  const [wide, setWide] = useState({ left: true, right: true });
  /** A narrow window shows one panel at a time, above the workspace. */
  const [drawer, setDrawer] = useState<"left" | "right" | null>(null);
  const open = isCompact
    ? { left: drawer === "left", right: drawer === "right" }
    : wide;
  const panels = usePanels(width, open);
  const toggle = (side: "left" | "right") => () => {
    if (isCompact) setDrawer(drawer === side ? null : side);
    else setWide({ ...wide, [side]: !wide[side] });
  };

  const first = project.items[0];
  useEffect(() => {
    // "/" is not a place of its own, so Back must not stop there.
    if (view.requested === null && first)
      navigate(
        formatAddress({ ...view, item: first, stories: [] }, project),
        "replace",
      );
  }, [view, first, project]);
  useEffect(() => {
    document.title = [item?.name, `${project.name} review`]
      .filter(Boolean)
      .join(" · ");
  }, [item, project.name]);
  useEffect(() => setDrawer(null), [item?.id]);

  const stories = useMemo(
    () =>
      view.stories.flatMap(
        (slug) => item?.stories.find((story) => story.slug === slug) ?? [],
      ),
    [view.stories, item],
  );
  const layout = useMemo(
    () => arrange({ stories, devices: view.devices, themes: view.themes }),
    [stories, view.devices, view.themes],
  );

  /** Another way to look at the same item, so it replaces the history entry. */
  function show(change: Partial<Pick<View, "stories" | "devices" | "themes">>) {
    if (item)
      navigate(formatAddress({ ...view, ...change, item }, project), "replace");
  }
  const adds = (event: MouseEvent) => isMulti || event.ctrlKey || event.metaKey;
  const pickStory = (slug: string, event: MouseEvent) =>
    show({ stories: choose(view.stories, slug, adds(event)) });
  function isolate({ story, device, theme }: Frame) {
    show({ stories: [story.slug], devices: [device], themes: [theme] });
  }
  const hrefOf = (target: ReviewItem) =>
    formatAddress({ ...view, item: target, stories: [] }, project);

  const story = stories.at(-1);
  const bars = !isFull;
  return (
    <div
      className={cls("studioApp", isCompact && "compact")}
      data-ui={isDark ? "dark" : "light"}
    >
      {bars && (
        <Header
          name={project.name}
          item={item}
          isDark={isDark}
          setDark={(dark) => {
            save("dark", dark);
            setDark(dark);
          }}
          panels={{
            left: { open: open.left, toggle: toggle("left") },
            right: { open: open.right, toggle: toggle("right") },
          }}
        />
      )}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <div
        className="shell"
        ref={shell}
        style={{
          ["--left" as string]: `${panels.widths.left}px`,
          ["--right" as string]: `${panels.widths.right}px`,
        }}
      >
        {bars && open.left && (
          <Library
            items={project.items}
            current={item}
            hrefOf={hrefOf}
            onClose={isCompact ? () => setDrawer(null) : undefined}
          />
        )}
        {bars && open.left && !isCompact && (
          <Resizer panels={panels} side="left" label="Width of the item list" />
        )}
        <main className="workspace">
          {item && bars && (
            <ViewBar
              view={view}
              item={item}
              colorSchemes={project.colorSchemes}
              isMulti={isMulti}
              setMulti={setMulti}
              onStory={pickStory}
              onDevice={(id, event) =>
                show({
                  devices: atLeastOne(
                    choose(view.devices, id, adds(event)),
                    id,
                  ),
                })
              }
              onTheme={(id, event) =>
                show({
                  themes: atLeastOne(choose(view.themes, id, adds(event)), id),
                })
              }
            />
          )}
          {item ? (
            <Stage
              project={project}
              item={item}
              layout={layout}
              edits={edits}
              isFull={isFull}
              setFull={setFull}
              onIsolate={isolate}
              onPrepared={(id, next) =>
                setPrepared((before) => ({ ...before, [id]: next }))
              }
            />
          ) : (
            view.requested !== null && (
              <div className="message">
                <p>
                  This project has no item named "{view.requested}". Its story
                  file may have a new title.
                </p>
                {first && (
                  <StudioLink href={hrefOf(first)}>
                    Open {first.name}
                  </StudioLink>
                )}
              </div>
            )
          )}
        </main>
        {bars && item && story && open.right && !isCompact && (
          <Resizer panels={panels} side="right" label="Width of the details" />
        )}
        {bars && item && story && open.right && (
          <Details
            storybook={project.storybook}
            item={item}
            selected={view.stories}
            story={story}
            prepared={prepared[story.id]}
            args={edits[story.id] ?? {}}
            onStory={pickStory}
            onArgs={(args) => setEdits({ ...edits, [story.id]: args })}
            onClose={isCompact ? () => setDrawer(null) : undefined}
          />
        )}
      </div>
      <Tooltips />
    </div>
  );
}

function atLeastOne<T>([first, ...rest]: T[], fallback: T): [T, ...T[]] {
  return [first ?? fallback, ...rest];
}
