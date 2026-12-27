/** The page selector of the site view. */
import { Check, ChevronsUpDown } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { pageAt, type SitePage } from "../site";
import { useStudio } from "./context";
import type { PickEvent } from "./palette-search";
import { filterTree, listTree } from "./site-tree";
import { tip } from "./tooltips";

const EDGE = 8;
const WIDTH = 280;

/** A page with parameters can show many paths, so its path is its name. */
export function pageName(pages: readonly SitePage[], path: string): string {
  const page = pageAt(pages, path);
  const [plain = path] = path.split(/[?#]/, 1);
  return page && !/[$[]/.test(page.route) ? page.name : plain;
}

/**
 * A field that searches the pages. The field keeps the focus and names the
 * active page of the tree below it.
 */
export function PageSelect({
  selected,
  isAdding,
  onPick,
  onMissing,
}: {
  /** Paths of the pages on the canvas. */
  selected: readonly string[];
  /** Compare is on, so the list stays open. */
  isAdding: boolean;
  onPick: (path: string, event: PickEvent) => void;
  /** The page needs an example path first. */
  onMissing: (page: SitePage) => void;
}) {
  const { pages } = useStudio().site;
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [isOpen, setOpen] = useState(false);
  const tree = useMemo(() => listTree(pages), [pages]);
  const { rows, first } = useMemo(() => filterTree(tree, query), [tree, query]);
  const shown = new Set(selected.map((path) => pageAt(pages, path)?.route));
  const isSelected = (page: SitePage) => shown.has(page.route);
  const current = rows.findIndex(({ page }) => isSelected(page));
  const start = query ? first : Math.max(0, current);
  // Each list starts at its own row. An effect would come after a quick Enter.
  const listKey = `${isOpen} ${start} ${query}`;
  const [moved, setMoved] = useState({ listKey, index: start });
  const active = moved.listKey === listKey ? moved.index : start;
  const setActive = (index: number) => setMoved({ listKey, index });
  const optionId = (index: number) => `${id}-${index}`;
  useEffect(() => {
    if (!isOpen) return;
    list.current
      ?.querySelector("[data-active]")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, query, isOpen]);

  function open() {
    if (isOpen || !field.current || !list.current) return;
    // The list is in the top layer, so a bar that scrolls cannot clip it.
    list.current.showPopover();
    const { left, bottom } = field.current.getBoundingClientRect();
    const last = innerWidth - WIDTH - EDGE;
    list.current.style.left = `${Math.max(EDGE, Math.min(left, last))}px`;
    list.current.style.top = `${bottom + 5}px`;
    setOpen(true);
    field.current.select();
  }
  function close() {
    setQuery("");
    setOpen(false);
    if (list.current?.matches(":popover-open")) list.current.hidePopover();
  }
  function pick(index: number, event: PickEvent) {
    const page = rows[index]?.page;
    if (!page) return;
    if (page.path === null) {
      onMissing(page);
      close();
      return;
    }
    onPick(page.path, event);
    if (!isAdding && !event.ctrlKey && !event.metaKey) close();
  }

  const text =
    selected.length > 1
      ? `${selected.length} pages`
      : pageName(pages, selected[0] ?? "/");
  return (
    <div className="pageSelect">
      <input
        ref={field}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-label="Page"
        aria-autocomplete="list"
        aria-controls={id}
        aria-expanded={isOpen}
        aria-haspopup="tree"
        aria-activedescendant={
          isOpen && rows.length > 0 ? optionId(active) : undefined
        }
        {...tip("Page", "Choose a page, or type to search.")}
        placeholder={text}
        value={isOpen ? query : text}
        onChange={({ target, nativeEvent }) => {
          open();
          // The closed field shows a name, which is no search.
          const typed =
            nativeEvent instanceof InputEvent ? nativeEvent.data : null;
          setQuery(isOpen ? target.value : (typed ?? ""));
        }}
        onClick={open}
        onBlur={close}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const { key } = event;
          const by = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
          if (key === "Escape" && isOpen) close();
          else if (key === "Enter" && !isOpen) open();
          else if (key === "Enter") pick(active, event);
          else if (by !== 0 && !isOpen) open();
          else if (by !== 0 && rows.length > 0)
            setActive((active + by + rows.length) % rows.length);
          else return;
          event.preventDefault();
        }}
      />
      <ChevronsUpDown />
      <div
        id={id}
        ref={list}
        popover="manual"
        className="pageTree"
        role="tree"
        aria-label="Pages"
        aria-multiselectable="true"
        style={{ width: WIDTH }}
      >
        {rows.map(({ page, level }, index) => (
          <div
            key={page.route}
            id={optionId(index)}
            role="treeitem"
            aria-level={level}
            aria-selected={isSelected(page)}
            data-active={index === active || undefined}
            className="option"
            style={{ paddingLeft: 10 + (level - 1) * 16 }}
            // The field would lose the focus.
            onPointerDown={(event) => event.preventDefault()}
            onPointerMove={() => setActive(index)}
            onClick={(event) => pick(index, event)}
          >
            <span>{page.name}</span>
            <small>
              {page.route}
              {page.path === null && ", needs an example"}
            </small>
            {isSelected(page) && <Check />}
          </div>
        ))}
        {rows.length === 0 && (
          <p>
            {pages.length === 0
              ? "The app has no pages yet."
              : "No matching pages."}
          </p>
        )}
      </div>
    </div>
  );
}
