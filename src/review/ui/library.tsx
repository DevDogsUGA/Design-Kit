import { Search, X } from "lucide-react";
import { useState } from "react";
import { ITEM_GROUPS, type ReviewItem } from "../items";
import { cls, Icon, Section, StudioLink } from "./ui";

export function Library({
  items,
  current,
  hrefOf,
  onClose,
}: {
  items: readonly ReviewItem[];
  current: ReviewItem | null;
  hrefOf: (item: ReviewItem) => string;
  /** Set when the list covers the workspace in a narrow window. */
  onClose?: () => void;
}) {
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const groups = ITEM_GROUPS.map((name) => ({
    name,
    found: items.filter(
      (item) => item.group === name && item.name.toLowerCase().includes(wanted),
    ),
  })).filter(({ found }) => found.length > 0);
  return (
    <aside className="library" aria-label="Items">
      {onClose && (
        <div className="panelTitle row">
          <b>Library</b>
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
      <nav className="scroll" aria-label="Library">
        {groups.map(({ name, found }) => (
          <Section
            key={name}
            id={`list.${name}`}
            title={name}
            meta={<small>{found.length}</small>}
            // A search shows its results in closed sections too.
            forced={wanted !== ""}
          >
            {found.map((item) => (
              <StudioLink
                key={item.id}
                className={cls("node", item.id === current?.id && "here")}
                href={hrefOf(item)}
                aria-current={item.id === current?.id ? "page" : undefined}
              >
                {item.name}
              </StudioLink>
            ))}
          </Section>
        ))}
        {groups.length === 0 && (
          <p>
            {items.length === 0
              ? "Storybook has no stories yet."
              : "No matching items."}
          </p>
        )}
      </nav>
    </aside>
  );
}
