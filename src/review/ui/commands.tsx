import {
  BookOpen,
  Columns2,
  Component,
  FileText,
  Fullscreen,
  Globe,
  Hammer,
  LayoutGrid,
  ListChecks,
  type LucideIcon,
  Maximize,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Plug,
  Send,
  Settings,
} from "lucide-react";
import {
  BUILT,
  showsOnlyBuilt,
  storiesOf,
  versionsOf,
  type SiteView,
  type View,
} from "../address";
import { REVIEW_STEPS } from "../contract";
import { DEVICE_IDS, DEVICES } from "../project";
import { pageAt } from "../site";
import { DEVICE_ICONS, THEMES } from "./bars";
import { fitPreviews } from "./canvas";
import type { Studio } from "./context";
import type { Command, PickEvent } from "./palette-search";
import { SHOWN_STATUSES, shownStatus, STEP_NAMES } from "./status";
import { navigate } from "./use-address";

export interface Toggle {
  name: string;
  isOn: boolean;
  set: (isOn: boolean) => void;
}

/** Selects what the canvas shows, as the buttons above it do. */
export interface Picks {
  story: (slug: string, event?: PickEvent) => void;
  design: (id: string, event?: PickEvent) => void;
  device: (id: View["devices"][0], event?: PickEvent) => void;
  theme: (id: View["themes"][0], event?: PickEvent) => void;
  /** Set in the site view. */
  page: ((path: string, event?: PickEvent) => void) | null;
}

/**
 * Everything the palette can do. A command calls what its button calls, so the
 * same rules apply.
 */
export function listCommands({
  studio: { project, state, links, site },
  view,
  shown,
  picks,
  toggles,
  nameOf,
  openSettings,
  feedback,
}: {
  studio: Studio;
  view: View;
  /** Set while the pages of the site are on screen. */
  shown: SiteView | null;
  picks: Picks;
  toggles: Record<"compare" | "full" | "left" | "right" | "dark", Toggle>;
  nameOf: (design: string) => string;
  openSettings: () => void;
  /** Of every item. */
  feedback: {
    unsent: number;
    send: () => void;
    connect: () => void;
    strays: { count: number; open: () => void };
    onPages: { count: number; open: () => void };
  };
}): Command[] {
  const { item } = view;
  const go = (address: string) => () => navigate(address, "push");
  const flag = (
    id: keyof typeof toggles,
    icon: LucideIcon,
    keys?: string,
  ): Command => {
    const { name, isOn, set } = toggles[id];
    return {
      id: `toggle ${id}`,
      kind: "command",
      group: "Commands",
      ...{ name, icon, keys },
      note: isOn ? "On" : "Off",
      run: () => set(!isOn),
    };
  };
  const items = project.items.map((other): Command => {
    const review = state?.items[other.id];
    const status = review && shownStatus(review);
    return {
      id: `item ${other.id}`,
      kind: "item",
      group: "Items",
      name: other.name,
      icon: Component,
      note: status && SHOWN_STATUSES[status],
      more: other.group,
      itemGroup: other.group,
      status,
      run: go(links[view.area](other)),
    };
  });
  const onSite = new Set(
    shown?.pages.map((path) => pageAt(site.pages, path)?.route),
  );
  const pages = site.pages.flatMap(({ route, name, path }): Command[] =>
    path === null
      ? []
      : [
          {
            id: `page ${route}`,
            kind: "page",
            group: "Site pages",
            name,
            icon: FileText,
            note: route,
            more: route,
            canAdd: picks.page !== null,
            isOn: onSite.has(route),
            run: (event) =>
              picks.page
                ? picks.page(path, event)
                : navigate(links.site(path), "push"),
          },
        ],
  );
  const openSite: Command = {
    id: "view site",
    kind: "command",
    group: "Commands",
    name: "Open Site preview",
    icon: Globe,
    more: "pages app",
    run: go(links.siteStart),
  };
  const views: Command[] = item
    ? [
        {
          id: "view library",
          kind: "command",
          group: "Commands",
          name: "Open Library",
          icon: LayoutGrid,
          run: go(links.library(item)),
        },
        {
          id: "view review",
          kind: "command",
          group: "Commands",
          name: "Open Review",
          icon: ListChecks,
          run: go(links.review(item)),
        },
        openSite,
      ]
    : [openSite];
  const agents: Command[] = [
    ...(feedback.unsent > 0
      ? [
          {
            id: "send",
            kind: "command",
            group: "Commands",
            name: "Send all feedback",
            icon: Send,
            note: String(feedback.unsent),
            more: "agents comments changes",
            run: feedback.send,
          } satisfies Command,
        ]
      : []),
    ...(feedback.onPages.count > 0
      ? [
          {
            id: "page comments",
            kind: "command",
            group: "Commands",
            name: "Comments on pages",
            icon: MessageSquare,
            note: String(feedback.onPages.count),
            more: "site preview",
            run: feedback.onPages.open,
          } satisfies Command,
        ]
      : []),
    ...(feedback.strays.count > 0
      ? [
          {
            id: "strays",
            kind: "command",
            group: "Commands",
            name: "Comments on missing items",
            icon: MessageSquare,
            note: String(feedback.strays.count),
            more: "deleted lost story",
            run: feedback.strays.open,
          } satisfies Command,
        ]
      : []),
    {
      id: "connect",
      kind: "command",
      group: "Commands",
      name: "Connect an agent",
      icon: Plug,
      more: "MCP copy feedback Markdown",
      run: feedback.connect,
    },
  ];
  const toggled = [
    ...agents,
    flag("compare", Columns2),
    flag("full", Fullscreen, "F"),
    {
      id: "fit",
      kind: "command",
      group: "Commands",
      name: "Fit to view",
      icon: Maximize,
      keys: "0",
      run: fitPreviews,
    } satisfies Command,
    flag("left", PanelLeft),
    flag("right", PanelRight),
    flag("dark", Moon),
    {
      id: "settings",
      kind: "command",
      group: "Commands",
      name: "Open settings",
      icon: Settings,
      more: "theme preview sizes breakpoints design-kit.json configuration",
      run: openSettings,
    } satisfies Command,
  ];
  const devices = DEVICE_IDS.map((id): Command => ({
    id: `device ${id}`,
    kind: "command",
    group: "Commands",
    name: `Show ${DEVICES[id].name.toLowerCase()}`,
    icon: DEVICE_ICONS[id],
    note: `${project.devices[id].width} px`,
    more: "screen device",
    canAdd: true,
    isOn: view.devices.includes(id),
    run: (event) => picks.device(id, event),
  }));
  const themes =
    project.colorSchemes.length > 1
      ? project.colorSchemes.map((id): Command => ({
          id: `theme ${id}`,
          kind: "command",
          group: "Commands",
          name: `Show ${id} theme`,
          icon: THEMES[id].icon,
          canAdd: true,
          isOn: view.themes.includes(id),
          run: (event) => picks.theme(id, event),
        }))
      : [];
  if (!item)
    return [
      ...items,
      ...pages,
      ...views,
      ...toggled,
      ...(shown ? [...devices, ...themes] : []),
    ];

  const versions = versionsOf(item);
  const stories = storiesOf(
    versions.filter(({ design }) => view.designs.includes(design)),
  ).map(({ slug, name }): Command => ({
    id: `story ${slug}`,
    kind: "story",
    group: item.name,
    name,
    icon: BookOpen,
    note: "Story",
    canAdd: true,
    isOn: !shown && view.stories.includes(slug),
    run: (event) => picks.story(slug, event),
  }));
  const steps = state
    ? REVIEW_STEPS.map((step): Command => ({
        id: `step ${step}`,
        kind: "step",
        group: "Review steps",
        name: STEP_NAMES[step],
        icon: ListChecks,
        note: item.name,
        more: "review step",
        run: go(links.review(item, step)),
      }))
    : [];
  const designs =
    !shown && item.versions.length > 0 && !showsOnlyBuilt(item, view.step)
      ? versions.map(({ design }): Command => ({
          id: `design ${design}`,
          kind: "command",
          group: "Commands",
          name: `Show ${nameOf(design)}`,
          icon: design === BUILT ? Hammer : null,
          design: design === BUILT ? undefined : design,
          more: "design",
          canAdd: true,
          isOn: view.designs.includes(design),
          run: (event) => picks.design(design, event),
        }))
      : [];
  return [
    ...items,
    ...stories,
    ...pages,
    ...steps,
    ...views,
    ...toggled,
    ...devices,
    ...themes,
    ...designs,
  ];
}
