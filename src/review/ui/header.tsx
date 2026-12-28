import {
  Globe,
  LayoutGrid,
  ListChecks,
  PanelLeft,
  PanelRight,
  Search,
  Settings,
} from "lucide-react";
import { type Area, LIBRARY_PATH, REVIEW_PATH } from "../address";
import type { ReviewItem } from "../items";
import { count, useStudio } from "./context";
import { PALETTE_KEY } from "./palette";
import { countOpen, nothingOpenText } from "./status";
import { tip } from "./tooltips";
import { cls, Icon, StudioLink } from "./ui";

export function Header({
  inert,
  area,
  item,
  returnTo,
  panels,
  onSearch,
  onSettings,
}: {
  inert: boolean;
  area: Area | "site";
  item: ReviewItem | null;
  /** The item that the other views show, when it is not this one. */
  returnTo: ReviewItem | null;
  panels: Record<"left" | "right", { open: boolean; toggle: () => void }>;
  onSearch: () => void;
  onSettings: () => void;
}) {
  const { project } = useStudio();
  return (
    <header className="head" inert={inert}>
      <div className="row">
        <Icon
          icon={PanelLeft}
          title="Item list"
          hint="Show or hide the list of items."
          active={panels.left.open}
          data-panel="left"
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
          <b>{project.name}</b>
        </span>
        {item && (
          <div className="crumb">
            <span>{item.group}</span>
            <h1>{item.name}</h1>
          </div>
        )}
      </div>
      <Views area={area} item={returnTo ?? item} />
      <div className="row actions">
        <button
          type="button"
          className="searchButton"
          aria-label={`Search ${PALETTE_KEY}`}
          {...tip(
            "Search and commands",
            "Find an item, story, step or command.",
            PALETTE_KEY,
          )}
          onClick={onSearch}
        >
          <Search />
          <span>Search</span> <kbd>{PALETTE_KEY}</kbd>
        </button>
        <Icon
          icon={Settings}
          title="Settings"
          hint="Change the studio theme, the preview sizes and design-kit.json."
          aria-haspopup="dialog"
          onClick={onSettings}
        />
        <Icon
          icon={PanelRight}
          title={area === "review" ? "Review panel" : "Details"}
          hint={
            area === "review"
              ? "Show or hide the review steps of this item."
              : "Show or hide the stories and props of this item."
          }
          active={panels.right.open}
          data-panel="right"
          onClick={panels.right.toggle}
        />
      </div>
    </header>
  );
}

function Views({
  area,
  item,
}: {
  area: Area | "site";
  item: ReviewItem | null;
}) {
  const { project, state, links } = useStudio();
  const open = state ? countOpen(state) : 0;
  const first = item ?? project.items[0];
  if (!first && area !== "site") return <span />;
  const views = [
    {
      id: "library",
      name: "Library",
      icon: LayoutGrid,
      href: first ? links.library(first) : LIBRARY_PATH,
      hint: "Browse every item with its stories, props and designs.",
    },
    {
      id: "review",
      name: "Review",
      icon: ListChecks,
      href: item ? links.review(item) : REVIEW_PATH,
      hint:
        open > 0
          ? `${count(open, "item is", "items are")} open.`
          : state
            ? nothingOpenText(state)
            : "Review and approve the items.",
    },
    {
      id: "site",
      name: "Site preview",
      icon: Globe,
      href: links.siteStart,
      hint: "Use the app's own pages on each device.",
    },
  ] as const;
  return (
    <nav className="seg" aria-label="Workspace">
      {views.map(({ id, name, icon: Glyph, href, hint }) => (
        <StudioLink
          key={id}
          href={href}
          className={cls(id === area && "active")}
          aria-current={id === area ? "page" : undefined}
          aria-label={
            id === "review" && open > 0 ? `${name} ${open} open` : name
          }
          {...tip(name, hint)}
        >
          <Glyph />
          <span>{name}</span>
          {id === "review" && open > 0 && (
            <>
              {/* Without the space, a label check reads one word. */}{" "}
              <b className="count">{open}</b>
            </>
          )}
        </StudioLink>
      ))}
    </nav>
  );
}
