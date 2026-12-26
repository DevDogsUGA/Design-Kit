import {
  CopyPlus,
  type LucideIcon,
  Monitor,
  Moon,
  PanelLeft,
  PanelRight,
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
import type { View } from "../address";
import type { ReviewItem, ReviewStory } from "../items";
import { DEVICE_IDS, type Device, DEVICES } from "../project";
import { tip } from "./tooltips";
import { cls, Icon, Switch } from "./ui";

export function Header({
  name,
  item,
  panels,
  isDark,
  setDark,
}: {
  name: string;
  item: ReviewItem | null;
  panels: Record<"left" | "right", { open: boolean; toggle: () => void }>;
  isDark: boolean;
  setDark: (dark: boolean) => void;
}) {
  return (
    <header className="head">
      <div className="row">
        <Icon
          icon={PanelLeft}
          title="Item list"
          hint="Show or hide the list of items."
          active={panels.left.open}
          onClick={panels.left.toggle}
        />
        <span className="brand">
          <svg
            width="24"
            height="24"
            viewBox="0 0 32 32"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M2 9 16 1l14 8-14 8z" />
            <path d="m2 16 5-3 9 5.1 9-5.1 5 3-14 8z" opacity=".76" />
            <path d="m2 23 5-3 9 5.1 9-5.1 5 3-14 8z" opacity=".5" />
          </svg>
          <b>{name}</b>
        </span>
        {item && (
          <div className="crumb">
            <span>{item.group}</span>
            <h1>{item.name}</h1>
          </div>
        )}
      </div>
      <div className="row actions">
        <Icon
          icon={isDark ? Sun : Moon}
          title={isDark ? "Light studio" : "Dark studio"}
          hint="Change the colors of the studio. The previews keep theirs."
          onClick={() => setDark(!isDark)}
        />
        <Icon
          icon={PanelRight}
          title="Details"
          hint="Show or hide the stories and props of this item."
          active={panels.right.open}
          onClick={panels.right.toggle}
        />
      </div>
    </header>
  );
}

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

/** The stories scroll when they do not fit. A shadow marks a side with more. */
function StoryChips({
  stories,
  selected,
  onPick,
}: {
  stories: readonly ReviewStory[];
  selected: readonly string[];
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
  return (
    <div
      className={cls(
        "seg storyChips",
        more.start && "moreStart",
        more.end && "moreEnd",
      )}
    >
      <div ref={list} role="group" aria-label="Story" onScroll={measure}>
        {stories.map(({ slug, name }) => (
          <button
            key={slug}
            type="button"
            data-story={slug}
            aria-pressed={selected.includes(slug)}
            className={cls(selected.includes(slug) && "active")}
            {...tip(name, "Show this story in the preview.")}
            onClick={(event) => onPick(slug, event)}
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}

const DEVICE_ICONS = {
  desktop: Monitor,
  tablet: Tablet,
  phone: Smartphone,
} as const satisfies Record<Device, LucideIcon>;

const THEMES = {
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
  colorSchemes,
  isMulti,
  setMulti,
  onDevice,
  onTheme,
  onStory,
}: {
  view: View;
  item: ReviewItem;
  colorSchemes: readonly ColorScheme[];
  isMulti: boolean;
  setMulti: (multi: boolean) => void;
  onDevice: Pick<Device>;
  onTheme: Pick<ColorScheme>;
  onStory: Pick<string>;
}) {
  return (
    <div className="bar" role="toolbar" aria-label="Preview">
      <Labelled label="Device">
        <Choices
          label="Device"
          selected={view.devices}
          onPick={onDevice}
          options={DEVICE_IDS.map((id) => ({
            id,
            title: DEVICES[id].name,
            hint: `${DEVICES[id].width} by ${DEVICES[id].height} pixels.`,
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
      {item.stories.length > 1 && (
        <Labelled label="Story" className="storyGroup">
          <StoryChips
            stories={item.stories}
            selected={view.stories}
            onPick={onStory}
          />
        </Labelled>
      )}
      <Labelled label="Multi-select" className="multi">
        <Switch
          icon={CopyPlus}
          label="Multi-select"
          hint="Select several devices, themes and stories. Or hold Ctrl or Command and click."
          checked={isMulti}
          onChange={setMulti}
        />
      </Labelled>
    </div>
  );
}
