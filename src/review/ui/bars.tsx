import {
  Check,
  CopyPlus,
  Hammer,
  type LucideIcon,
  Monitor,
  Moon,
  Smartphone,
  Sun,
  Tablet,
} from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ColorScheme } from "../../theme/types";
import {
  BUILT,
  showsOnlyBuilt,
  storiesOf,
  versionsOf,
  type View,
} from "../address";
import type { Variation } from "../contract";
import type { ReviewItem, ReviewStory } from "../items";
import { DEVICE_IDS, type Device, DEVICES } from "../project";
import { BUILT_NAME, Swatch, useDesigns, useStudio } from "./context";
import { tip } from "./tooltips";
import { cls, Icon, Switch } from "./ui";

function Labelled({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cls("labelled", className)}>
      <small aria-hidden="true">{label}</small>
      {children}
    </div>
  );
}

/** True when a click adds to the selection and does not replace it. */
type Pick<T> = (value: T, event: MouseEvent) => void;

function Choices<T extends string>({
  label,
  options,
  selected,
  onPick,
}: {
  label: string;
  options: readonly { id: T; title: string; hint: string; icon: LucideIcon }[];
  selected: readonly T[];
  onPick: Pick<T>;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(({ id, ...option }) => (
        <Icon
          key={id}
          {...option}
          active={selected.includes(id)}
          onClick={(event) => onPick(id, event)}
        />
      ))}
    </div>
  );
}

function DesignSwitch({
  item,
  view,
  onPick,
}: {
  item: ReviewItem;
  view: View;
  onPick: Pick<string>;
}) {
  const { nameOf, aboutOf } = useDesigns();
  if (showsOnlyBuilt(item, view.step))
    return (
      <strong
        className="builtLabel"
        {...tip(
          BUILT_NAME,
          "The app's code with the requested changes. You approve this and not a design.",
        )}
      >
        <Hammer />
        {BUILT_NAME}
      </strong>
    );
  return (
    <div className="seg designSwitch" role="group" aria-label="Design">
      {versionsOf(item).map(({ design }) => (
        <button
          key={design}
          type="button"
          aria-label={nameOf(design)}
          aria-pressed={view.designs.includes(design)}
          className={cls(view.designs.includes(design) && "active")}
          {...tip(nameOf(design), aboutOf(design))}
          onClick={(event) => onPick(design, event)}
        >
          {design === BUILT ? <Hammer /> : <Swatch design={design} />}
          <span>{nameOf(design)}</span>
        </button>
      ))}
    </div>
  );
}

/** The stories scroll when they do not fit. A shadow marks a side with more. */
function StoryChips({
  stories,
  selected,
  variations,
  onPick,
}: {
  stories: readonly ReviewStory[];
  selected: readonly string[];
  /** Set while the reviewer approves them. */
  variations: readonly Variation[] | null;
  onPick: Pick<string>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ start: false, end: false });
  function measure() {
    if (!list.current) return;
    const { scrollLeft, scrollWidth, clientWidth } = list.current;
    const start = scrollLeft > 1;
    const end = scrollLeft + clientWidth < scrollWidth - 1;
    setMore((before) =>
      before.start === start && before.end === end ? before : { start, end },
    );
  }
  useEffect(() => {
    const node = list.current;
    if (!node) return;
    // A vertical wheel scrolls the row, so a mouse can reach every story.
    function wheel(event: WheelEvent) {
      if (!node || event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (node.scrollWidth <= node.clientWidth) return;
      event.preventDefault();
      node.scrollLeft += event.deltaY * (event.deltaMode ? 16 : 1);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("wheel", wheel, { passive: false });
    return () => {
      observer.disconnect();
      node.removeEventListener("wheel", wheel);
    };
  }, []);
  const last = selected.at(-1);
  // scrollIntoView could also move the page, so only the row scrolls.
  useEffect(() => {
    const node = list.current;
    const chip = [...(node?.children ?? [])].find(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.dataset.story === last,
    );
    if (!node || !chip) return;
    const left = chip.offsetLeft - 24;
    const right = chip.offsetLeft + chip.offsetWidth + 24;
    if (left < node.scrollLeft) node.scrollLeft = left;
    else if (right > node.scrollLeft + node.clientWidth)
      node.scrollLeft = right - node.clientWidth;
    measure();
  }, [last, stories]);
  function progressOf(slug: string) {
    const own = variations?.filter(({ story }) => story === slug) ?? [];
    const approved = own.filter(({ isApproved }) => isApproved).length;
    return {
      isDone: own.length > 0 && approved === own.length,
      about: variations
        ? `${approved} of ${own.length} variations approved.`
        : "Show this story in the preview.",
    };
  }
  return (
    <div
      className={cls(
        "seg storyChips",
        more.start && "moreStart",
        more.end && "moreEnd",
      )}
    >
      <div ref={list} role="group" aria-label="Story" onScroll={measure}>
        {stories.map(({ slug, name }) => {
          const { isDone, about } = progressOf(slug);
          return (
            <button
              key={slug}
              type="button"
              data-story={slug}
              aria-pressed={selected.includes(slug)}
              className={cls(selected.includes(slug) && "active")}
              {...tip(name, about)}
              onClick={(event) => onPick(slug, event)}
            >
              {isDone && (
                <Check className="done" role="img" aria-label="Approved" />
              )}
              {name}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export const DEVICE_ICONS = {
  desktop: Monitor,
  tablet: Tablet,
  phone: Smartphone,
} as const satisfies Record<Device, LucideIcon>;

export const THEMES = {
  light: {
    title: "Light theme",
    hint: "Show the previews in light colors.",
    icon: Sun,
  },
  dark: {
    title: "Dark theme",
    hint: "Show the previews in dark colors.",
    icon: Moon,
  },
} as const;

export function ViewBar({
  view,
  item,
  variations,
  isMulti,
  setMulti,
  onDesign,
  onDevice,
  onTheme,
  onStory,
}: {
  view: View;
  item: ReviewItem;
  variations: readonly Variation[] | null;
  isMulti: boolean;
  setMulti: (multi: boolean) => void;
  onDesign: Pick<string>;
  onDevice: Pick<Device>;
  onTheme: Pick<ColorScheme>;
  onStory: Pick<string>;
}) {
  const { colorSchemes, devices } = useStudio().project;
  const stories = storiesOf(
    versionsOf(item).filter(({ design }) => view.designs.includes(design)),
  );
  return (
    <div className="bar" role="toolbar" aria-label="Preview">
      {item.versions.length > 0 && (
        <Labelled label="Design">
          <DesignSwitch item={item} view={view} onPick={onDesign} />
        </Labelled>
      )}
      <Labelled label="Device">
        <Choices
          label="Device"
          selected={view.devices}
          onPick={onDevice}
          options={DEVICE_IDS.map((id) => ({
            id,
            title: DEVICES[id].name,
            hint: `${devices[id].width} by ${devices[id].height} pixels.`,
            icon: DEVICE_ICONS[id],
          }))}
        />
      </Labelled>
      {colorSchemes.length > 1 && (
        <Labelled label="Theme">
          <Choices
            label="Theme"
            selected={view.themes}
            onPick={onTheme}
            options={colorSchemes.map((id) => ({ id, ...THEMES[id] }))}
          />
        </Labelled>
      )}
      {stories.length > 1 && (
        <Labelled label="Story" className="storyGroup">
          <StoryChips
            stories={stories}
            selected={view.stories}
            variations={variations}
            onPick={onStory}
          />
        </Labelled>
      )}
      <Labelled label="Multi-select" className="multi">
        <Switch
          icon={CopyPlus}
          label="Multi-select"
          hint="Select several designs, devices, themes and stories. Or hold Ctrl or Command and click."
          checked={isMulti}
          onChange={setMulti}
        />
      </Labelled>
    </div>
  );
}
