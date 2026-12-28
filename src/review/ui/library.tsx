import { MessageSquare, Search, X } from "lucide-react";
import { useState } from "react";
import type { Area } from "../address";
import { ITEM_GROUPS, type ReviewItem } from "../items";
import { useStudio } from "./context";
import { Mark, StatusBar } from "./marks";
import {
  emphasisOf,
  type ListSection,
  nothingOpenText,
  reviewSections,
  SHOWN_STATUSES,
  shownStatus,
} from "./status";
import { cls, Icon, Section, StudioLink } from "./ui";

/** The item list. The Library groups by folder, and the Review by status. */
export function Library({
  area,
  current,
  strays,
  onPages,
  onClose,
}: {
  area: Area;
  current: ReviewItem | null;
  /** Comments whose item the list cannot have. */
  strays: { count: number; open: () => void };
  /** Comments on pages of the site, which are no items. */
  onPages: { count: number; open: () => void };
  /** Set when the list covers the workspace in a narrow window. */
  onClose?: () => void;
}) {
  const { project, state } = useStudio();
  const { items } = project;
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const title = area === "library" ? "Library" : "Review";
  const all: ListSection[] =
    area === "library"
      ? ITEM_GROUPS.map((name) => ({
          title: name,
          items: items.filter(({ group }) => group === name),
        }))
      : state
        ? reviewSections(items, state)
        : [];
  const sections = all
    .map((section) => ({
      ...section,
      items: section.items.filter(({ name }) =>
        name.toLowerCase().includes(wanted),
      ),
    }))
    .filter((section) => section.items.length > 0);
  function emptyText() {
    if (area === "review" && !state) return "Loading the review.";
    if (items.length === 0) return "Storybook has no stories yet.";
    if (all.length === 0 && state) return nothingOpenText(state);
    return "No matching items.";
  }
  return (
    <aside className="library" aria-label="Items">
      {onClose && (
        <div className="panelTitle row">
          <b>{title}</b>
          <Icon icon={X} title="Close item list" onClick={onClose} />
        </div>
      )}
      <label className="search row">
        <Search />
        <input
          type="search"
          aria-label="Find an item"
          placeholder="Find an item"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <nav className="scroll" aria-label={title}>
        {sections.map((section) => (
          <Section
            key={section.title}
            id={`list.${section.title}`}
            title={section.title}
            meta={<small>{section.items.length}</small>}
            // A search shows its results in closed sections too.
            forced={wanted !== ""}
          >
            {section.items.map((item) => (
              <Node
                key={item.id}
                item={item}
                area={area}
                isCurrent={item.id === current?.id}
              />
            ))}
          </Section>
        ))}
        {sections.length === 0 && <p>{emptyText()}</p>}
      </nav>
      {onPages.count > 0 && (
        <button type="button" className="strays" onClick={onPages.open}>
          <MessageSquare />
          <span>Comments on pages</span>
          <b className="count">{onPages.count}</b>
        </button>
      )}
      {strays.count > 0 && (
        <button type="button" className="strays" onClick={strays.open}>
          <MessageSquare />
          <span>Comments on missing items</span>
          <b className="count">{strays.count}</b>
        </button>
      )}
      {area === "library" && state && <StatusBar items={items} state={state} />}
    </aside>
  );
}

function Node({
  item,
  area,
  isCurrent,
}: {
  item: ReviewItem;
  area: Area;
  isCurrent: boolean;
}) {
  const { state, links } = useStudio();
  const review = state?.items[item.id];
  const status = review && shownStatus(review);
  return (
    <StudioLink
      className={cls("node", status && emphasisOf(status), isCurrent && "here")}
      href={links[area](item)}
      title={status && `${item.name} · ${SHOWN_STATUSES[status]}`}
      aria-current={isCurrent ? "page" : undefined}
    >
      <span>{item.name}</span>
      {/* An approved item needs nothing, so it has no icon. */}
      {status && status !== "approved" && <Mark status={status} />}
    </StudioLink>
  );
}
