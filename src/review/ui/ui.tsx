import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useRef,
  useState,
} from "react";
import { readSaved, save } from "./saved";
import { useIsHeld } from "./shortcuts";
import { tip } from "./tooltips";
import { navigate } from "./use-address";

export const cls = (...names: (string | false | undefined)[]) =>
  names.filter(Boolean).join(" ");

export function Icon({
  icon: Glyph,
  title,
  hint,
  keys,
  active,
  ...rest
}: {
  icon: LucideIcon;
  title: string;
  hint?: string;
  keys?: string;
  active?: boolean;
} & Omit<ComponentProps<"button">, "title" | "className">) {
  return (
    <button
      type="button"
      className={cls("icon", active && "active", useIsHeld(keys) && "pressed")}
      aria-label={title}
      aria-pressed={active}
      {...tip(title, hint, keys)}
      {...rest}
    >
      <Glyph />
    </button>
  );
}

/** A button with its name that stays on. The name never changes. */
export function Tool({
  icon: Glyph,
  name,
  hint,
  keys,
  isOn,
  onClick,
}: {
  icon: LucideIcon;
  name: string;
  hint: string;
  keys: string;
  isOn: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cls("tool", isOn && "active", useIsHeld(keys) && "pressed")}
      aria-label={name}
      aria-pressed={isOn}
      {...tip(name, hint, keys)}
      onClick={onClick}
    >
      <Glyph />
      <span>{name}</span>
    </button>
  );
}

/** A link that changes the address here, or opens a tab with Ctrl or Command. */
export function StudioLink({
  href,
  ...rest
}: { href: string } & ComponentProps<"a">) {
  function open(event: MouseEvent) {
    const { button, ctrlKey, metaKey, shiftKey, altKey } = event;
    if (button !== 0 || ctrlKey || metaKey || shiftKey || altKey) return;
    event.preventDefault();
    navigate(href, "push");
  }
  return <a href={href} onClick={open} {...rest} />;
}

function closedSections(): unknown[] {
  const list = readSaved("closed-sections");
  return Array.isArray(list) ? list : [];
}

/** A titled part of a panel that can close. The browser remembers it by `id`. */
export function Section({
  id,
  title,
  meta,
  action,
  className,
  forced = false,
  opener = 0,
  children,
}: {
  id: string;
  title: string;
  meta?: ReactNode;
  action?: ReactNode;
  className?: string;
  /** Shows the content even when the section is closed. */
  forced?: boolean;
  /** Opens the section each time that it changes. */
  opener?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => !closedSections().includes(id));
  const [seen, setSeen] = useState(0);
  if (seen !== opener) {
    setSeen(opener);
    setOpen(true);
  }
  function toggle() {
    const rest = closedSections().filter((other) => other !== id);
    save("closed-sections", open ? [...rest, id] : rest);
    setOpen(!open);
  }
  const shown = open || forced;
  return (
    <section className={cls("section", className, shown && "open")}>
      <h2>
        <button
          type="button"
          className="sectionTitle"
          aria-expanded={shown}
          onClick={toggle}
        >
          {shown ? <ChevronDown /> : <ChevronRight />}
          <span>{title}</span>
          {meta}
        </button>
        {shown && action}
      </h2>
      {shown && children}
    </section>
  );
}

/** The size of an element. Zero until the first measurement. */
export function useSize() {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!node) return;
    observer.current = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSize({ width, height });
    });
    observer.current.observe(node);
  }, []);
  return [ref, size] as const;
}
