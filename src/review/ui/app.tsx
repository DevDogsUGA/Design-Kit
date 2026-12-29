import { X } from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  choose,
  formatAddress,
  formatSiteAddress,
  LIBRARY_PATH,
  readAddress,
  readSiteAddress,
  REVIEW_PATH,
  type SiteView,
  storiesOf,
  type Target,
  versionsOf,
  type View,
} from "../address";
import type { Frame } from "../arrange";
import type { ReviewState } from "../contract";
import {
  countFeedback,
  describeFeedback,
  type Feedback,
  sendingOf,
  unsentFeedback,
} from "../feedback";
import type { ReviewItem } from "../items";
import { type News, newsIn } from "../news";
import { isOnPage, threadsOf } from "../places";
import type { ReviewProject } from "../project";
import type { PropValue } from "../props";
import { pageAt } from "../site";
import { useAnnotations } from "./annotations";
import type { Approval, SeenApproval } from "./approve";
import { ViewBar } from "./bars";
import { type Reports, useChecks } from "./check-run";
import { listCommands, type Picks } from "./commands";
import {
  count,
  listNames,
  type Studio,
  StudioContext,
  type StudioLinks,
  useDesigns,
  useStudio,
} from "./context";
import { type Act, useProject, useReview, useStorybook } from "./data";
import { Details } from "./details";
import { type Side, useDrawer } from "./drawer";
import { ConnectDialog, type OnSent } from "./feedback";
import { Header } from "./header";
import { Library } from "./library";
import { useOpenPageComments } from "./page-comments";
import { Palette } from "./palette";
import type { PickEvent } from "./palette-search";
import { Resizer, usePanels } from "./panels";
import { usePreviews } from "./previews";
import { ReviewPanel } from "./review-panel";
import { SettingsDialog, useStudioTheme } from "./settings";
import { PageDetails, SitePreview } from "./site";
import { type Site, useSite } from "./site-data";
import { pageName } from "./site-pages";
import { useSiteActions } from "./site-view";
import { Stage } from "./stage";
import {
  findAfterMove,
  firstOpenStep,
  firstToReview,
  nothingOpenText,
} from "./status";
import { useHeldKeys } from "./shortcuts";
import { StrayComments, useStrayCount } from "./strays";
import { Tooltips } from "./tooltips";
import { cls, Icon, StudioLink, useSize } from "./ui";
import { currentAddress, navigate, useAddress } from "./use-address";
import { useVariationReview } from "./variation-review";
import { ReviewStrip } from "./variations";

/** Changed props by Storybook id. They last until a reload. */
export type Edits = Readonly<Record<string, Record<string, PropValue>>>;
/** What a preview frame reports about its story. */
export interface Prepared {
  initialArgs: unknown;
  argTypes: unknown;
}

const COMPACT_WIDTH = 900;
const TOAST_MS = 6000;
/** Longer, because it has a button. */
const NEWS_MS = 15_000;

interface Toast {
  text: string;
  /** Set when a button opens the thread or the change. */
  news?: News;
}

export function App() {
  const { storybook, run } = useStorybook();
  const review = useReview(run);
  const { project, error: projectError } = useProject(review.state);
  // A stopped server gives both the same error.
  const error = projectError ?? review.error;
  const address = useAddress();
  const { state, act } = review;
  const shown = useMemo(() => {
    const { pathname, search } = new URL(address, location.origin);
    return project && readSiteAddress({ pathname, search }, project);
  }, [address, project]);
  const site = useSite(shown !== null, state?.revision ?? null);
  const { pages } = site;
  const view = useMemo(() => {
    const { pathname, search } = new URL(address, location.origin);
    if (!project) return null;
    return shown
      ? behindSite(shown, project, pages)
      : readAddress({ pathname, search }, project);
  }, [address, project, shown, pages]);
  /** What the header's links lead back to. */
  const [last, setLast] = useState<{ item: string | null; site: string }>({
    ...{ item: null, site: "" },
  });
  if (shown && last.site !== address) setLast({ ...last, site: address });
  const visited = !shown && view?.item ? view.item.id : last.item;
  if (visited !== last.item) setLast({ ...last, item: visited });
  const studio = useMemo<Studio | null>(
    () =>
      project &&
      storybook &&
      view && {
        ...{ project, storybook, state, act, site },
        links: linksFrom(
          view,
          project,
          state,
          last.site || firstPage(site, project),
        ),
      },
    [project, storybook, view, state, act, site, last.site],
  );
  if (!studio || !view)
    return (
      <main className="message">
        {error ? <p role="alert">{error}</p> : <p>Loading the stories.</p>}
      </main>
    );
  return (
    <StudioContext value={studio}>
      <Workspace
        view={view}
        site={shown}
        returnTo={
          shown
            ? (studio.project.items.find(({ id }) => id === last.item) ?? null)
            : null
        }
        error={error}
      />
    </StudioContext>
  );
}

/**
 * The item of the site view: the outlined one, or the one that the page is. The
 * panels show it as the Library does.
 */
function behindSite(
  { item: outlined, pages: [path], devices, themes }: SiteView,
  project: ReviewProject,
  pages: Site["pages"],
): View {
  const id = outlined ?? pageAt(pages, path)?.item;
  const isKnown = project.items.some((item) => item.id === id);
  const pathname = LIBRARY_PATH + (id && isKnown ? encodeURIComponent(id) : "");
  return {
    ...readAddress({ pathname, search: "" }, project),
    ...{ devices, themes },
  };
}

function firstPage({ pages }: Site, project: ReviewProject): string {
  const paths = pages.flatMap(({ path }) => path ?? []);
  const path = paths.includes("/") ? "/" : (paths[0] ?? "/");
  return formatSiteAddress({ pages: [path] }, project);
}

/** Where the lists, the header and the steps lead from this view. */
function linksFrom(
  view: View,
  project: ReviewProject,
  state: ReviewState | null,
  siteStart: string,
): StudioLinks {
  function link(
    target: Pick<Target, "area" | "step"> & { item: ReviewItem },
  ): string {
    // The variations have their own selection, which no other view wants.
    const keepsScreens =
      view.step !== "variations" && target.step !== "variations";
    const keepsStories =
      view.namesStory &&
      target.item.id === view.item?.id &&
      target.step !== "variations";
    return formatAddress(
      {
        ...target,
        ...(keepsScreens
          ? { devices: view.devices, themes: view.themes }
          : undefined),
        ...(keepsStories ? { stories: view.stories } : undefined),
      },
      project,
    );
  }
  return {
    library: (item) => link({ area: "library", item }),
    review(item, step) {
      const review = state?.items[item.id];
      const first = step ?? (review ? firstOpenStep(review) : null);
      return link({ area: "review", item, step: first });
    },
    site: (path, outlined) =>
      formatSiteAddress(
        {
          ...{ pages: [path], item: outlined?.id },
          ...(view.step !== "variations" && {
            ...{ devices: view.devices, themes: view.themes },
          }),
        },
        project,
      ),
    siteStart,
  };
}

/** Completes an address that does not name an item, or a step in Review. */
function useRedirects(view: View, isOnSite: boolean) {
  const { project, state, links } = useStudio();
  useLayoutEffect(() => {
    if (isOnSite) return;
    const { area, step, item, requested } = view;
    if (item) {
      if (area === "review" && !step && state?.items[item.id])
        navigate(links.review(item), "replace");
      return;
    }
    if (requested !== null) return;
    const first =
      area === "library"
        ? project.items[0]
        : state && firstToReview(project.items, state);
    // Back must not stop at an address that only leads here.
    if (first) navigate(links[area](first), "replace");
  }, [view, project, state, links, isOnSite]);
}

/**
 * Runs an approval, which can take a minute, whatever the page shows. Another
 * studio in the same app can run one too, and the page follows it the same way.
 */
function useApproval({
  act,
  flush,
  onDone,
}: {
  act: Act;
  flush: Reports["flush"];
  onDone: (item: ReviewItem, state: ReviewState, newId: string) => void;
}): {
  approval: Approval | null;
  approve: (item: ReviewItem, seen: SeenApproval) => void;
} {
  const { project, state, storybook } = useStudio();
  const [approval, setApproval] = useState<Approval | null>(null);
  const latestRun = useRef(storybook.run);
  useLayoutEffect(() => {
    latestRun.current = storybook.run;
  });
  const done = useRef(onDone);
  useLayoutEffect(() => {
    done.current = onDone;
  });
  async function approve(item: ReviewItem, seen: SeenApproval) {
    const atRun = latestRun.current;
    setApproval({ item: item.id, isRunning: true, failure: null });
    // The server refuses the item when one of these results is a failure.
    const unsaved = await flush();
    const restarted = latestRun.current !== atRun;
    const outcome = unsaved
      ? ({ ok: false, ...unsaved } as const)
      : restarted
        ? ({
            ok: false,
            error:
              "Storybook started again, so the preview can show old code. Look at the new preview, then try again.",
            isFromOldPreview: true,
          } as const)
        : await act({ type: "approve", item: item.id, ...seen });
    if (!outcome.ok) {
      setApproval({
        ...{ item: item.id, isRunning: false, failure: outcome },
        hasOtherPlan: "hasOtherPlan" in outcome && outcome.hasOtherPlan,
      });
      return;
    }
    setApproval(null);
    done.current(item, outcome.state, outcome.item ?? item.id);
  }
  const watched = useRef<{ item: ReviewItem; isOwn: boolean } | null>(null);
  useEffect(() => {
    if (!state) return;
    if (state.approving) {
      const { item: id } = state.approving;
      // The draft leaves the project when the approval ends.
      const item =
        watched.current?.item.id === id
          ? watched.current.item
          : project.items.find((other) => other.id === id);
      const isOwn = approval?.isRunning === true && approval.item === id;
      watched.current = item ? { item, isOwn } : null;
      return;
    }
    const ended = watched.current;
    watched.current = null;
    if (!ended || ended.isOwn) return;
    const now = findAfterMove(ended.item, state.project.items);
    if (now && state.items[now.id]?.status === "approved")
      done.current(ended.item, state, now.id);
  }, [state, project, approval]);
  return { approval, approve: (item, seen) => void approve(item, seen) };
}

/** Calls `onNews` when an agent did something since the last state. */
function useNews(
  state: ReviewState | null,
  onNews: (news: [News, ...News[]]) => void,
) {
  const last = useRef<ReviewState | null>(null);
  const call = useRef(onNews);
  useLayoutEffect(() => {
    call.current = onNews;
  });
  useEffect(() => {
    const before = last.current;
    last.current = state;
    if (!before || !state) return;
    const [first, ...rest] = newsIn(before, state);
    if (first) call.current([first, ...rest]);
  }, [state]);
}

function Workspace({
  view,
  site,
  returnTo,
  error,
}: {
  view: View;
  /** Set while the pages of the site are on screen. */
  site: SiteView | null;
  returnTo: ReviewItem | null;
  error: string | null;
}) {
  const studio = useStudio();
  const isOnSite = site !== null;
  const { project, storybook, state, act, links } = studio;
  const { area, item, step } = view;
  const review = item ? state?.items[item.id] : undefined;
  const { nameOf } = useDesigns();

  const theme = useStudioTheme();
  const { isDark } = theme;
  const [hasSettings, setSettings] = useState(false);
  const [isComparing, setComparing] = useState(false);
  const compare = { isOn: isComparing, set: setComparing };
  useHeldKeys();
  const [isFull, setFull] = useState(false);
  const [isSearching, setSearching] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const say = (text: string) => setToast({ text });
  /** Open while it is set. `sent` is null without a send before it. */
  const [connect, setConnect] = useState<{ sent: Feedback | null } | null>(
    null,
  );
  const [hasStrays, setStrays] = useState(false);
  const strays = { count: useStrayCount(), open: () => setStrays(true) };
  const onPages = { count: useOpenPageComments(), open: openPageComments };
  const onSent: OnSent = (sent, { hasAgent }) => {
    if (hasAgent) say(`Agents now see ${describeFeedback(sent)} from you.`);
    else setConnect({ sent });
  };
  const [edits, setEdits] = useState<Edits>({});
  const [prepared, setPrepared] = useState<Readonly<Record<string, Prepared>>>(
    {},
  );
  const [shell, { width }] = useSize();
  const isCompact = width > 0 && width < COMPACT_WIDTH;
  const [areaPanels, setAreaPanels] = useState({ left: true, right: true });
  /** The pages need the room, so both panels are closed at first. */
  const [sitePanels, setSitePanels] = useState({ left: false, right: false });
  const [wide, setWide] = isOnSite
    ? [sitePanels, setSitePanels]
    : [areaPanels, setAreaPanels];
  /** A narrow window shows one panel at a time, above the workspace. */
  const [drawer, setDrawer] = useState<Side | null>(null);
  const open = isCompact
    ? { left: drawer === "left", right: drawer === "right" }
    : wide;
  const panels = usePanels(width, open);
  const toggle = (side: Side) => () => {
    if (isCompact) setDrawer(drawer === side ? null : side);
    else setWide({ ...wide, [side]: !wide[side] });
  };
  /** The panel that covers the workspace now. */
  const cover =
    isCompact && !isFull && (drawer !== "right" || item || isOnSite)
      ? drawer
      : null;
  const drawerProps = useDrawer(cover, () => setDrawer(null));
  const isCovered = cover !== null;

  useRedirects(view, isOnSite);
  const { previews, show: showPreview } = usePreviews();
  const { current, takeBackMarks } = useVariationReview(view, state, previews, {
    isOn: isCovered,
    close: () => setDrawer(null),
  });
  const {
    reports,
    checks,
    frames: checkFrames,
  } = useChecks(project, act, state, storybook);
  const run = useRef(storybook.run);
  useEffect(() => {
    if (run.current === storybook.run) return;
    run.current = storybook.run;
    reports.takeBackAll();
    void takeBackMarks("restart").then((taken) => {
      const names = taken.map(
        (id) => project.items.find((other) => other.id === id)?.name ?? id,
      );
      if (names.length > 0)
        say(
          `Storybook started again just after you approved a variation of ${listNames(names)}. Approve it again.`,
        );
    });
  });
  const { approval, approve } = useApproval({
    act,
    flush: reports.flush,
    onDone(approved, next, newId) {
      const { standing = "proposed" } = next.items[newId]?.approval ?? {};
      say(`${approved.name} is ${standing}.`);
      // The list can lose the draft's old id before this answer comes.
      if ((view.item?.id ?? view.requested) !== approved.id) return;
      if (isOnSite) return;
      if (area === "review" && step === "approve") {
        const following = firstToReview(next.project.items, next);
        const its = following && next.items[following.id];
        navigate(
          following && its
            ? links.review(following, firstOpenStep(its))
            : REVIEW_PATH,
          "push",
        );
      } else if (newId !== approved.id)
        navigate(
          currentAddress().replace(
            `/${encodeURIComponent(approved.id)}`,
            `/${encodeURIComponent(newId)}`,
          ),
          "replace",
        );
    },
  });
  /** The address of a comment's preview, which the drawer must not cover. */
  const shownAt = useRef<string | null>(null);
  /** Site preview opens next, with its panel. */
  const opensSitePanel = useRef(false);
  const tool = useAnnotations({
    ...{ view, site },
    onAdded: (about) => say(`Comment added to ${about}.`),
    openPanel(isAsked) {
      if (!isAsked && (isCompact || isFull)) return;
      setFull(false);
      if (isCompact) setDrawer("right");
      else {
        const set = opensSitePanel.current ? setSitePanels : setWide;
        set((before) => ({ ...before, right: true }));
      }
    },
    onShow({ address, story }) {
      if (story) setEdits((before) => ({ ...before, [story.id]: story.props }));
      setDrawer(null);
      shownAt.current = address;
    },
  });
  useEffect(() => {
    if (!toast) return;
    const time = toast.news ? NEWS_MS : TOAST_MS;
    const timer = setTimeout(() => setToast(null), time);
    return () => clearTimeout(timer);
  }, [toast]);
  const title = site
    ? pageName(studio.site.pages, site.pages[0])
    : (item?.name ?? "");
  useEffect(() => {
    document.title = [title, `${project.name} review`]
      .filter(Boolean)
      .join(" · ");
  }, [title, project.name]);
  useEffect(() => {
    // In a narrow window, the reviewer needs the panel for every other step.
    const needsPanel = area === "review" && step && step !== "variations";
    const isPreview = shownAt.current === currentAddress();
    shownAt.current = null;
    const isAsked = opensSitePanel.current;
    opensSitePanel.current = false;
    setDrawer(isAsked || (needsPanel && !isPreview) ? "right" : null);
  }, [item?.id, area, step, isOnSite]);
  useEffect(() => {
    function press(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey)
        return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (!document.querySelector("dialog[open]")) setSearching(true);
    }
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);

  /** Another way to look at the same item, so it replaces the history entry. */
  function show(
    change: Partial<
      Record<"stories" | "designs", readonly string[]> &
        Pick<Target, "devices" | "themes">
    >,
  ) {
    if (!item) return;
    // A default story belongs to its design, so another design has its own.
    const stories = view.namesStory || !change.designs ? view.stories : [];
    navigate(
      formatAddress({ ...view, stories, ...change, item }, project),
      "replace",
    );
  }
  const adds = (event?: PickEvent) =>
    isComparing || event?.ctrlKey === true || event?.metaKey === true;
  const siteActions = useSiteActions({ ...{ site, adds, say } });
  const picks: Picks = {
    story(slug, event) {
      const stories = choose(view.stories, slug, adds(event) && !isOnSite);
      if (!isOnSite) show({ stories });
      // A page has no stories, so this one opens in the Library.
      else if (item)
        navigate(formatAddress({ ...view, item, stories }, project), "push");
    },
    design: (id, event) =>
      show({ designs: choose(view.designs, id, adds(event)) }),
    device: (id, event) =>
      siteActions
        ? siteActions.device(id, event)
        : show({ devices: choose(view.devices, id, adds(event)) }),
    theme: (id, event) =>
      siteActions
        ? siteActions.theme(id, event)
        : show({ themes: choose(view.themes, id, adds(event)) }),
    page: siteActions?.page ?? null,
  };
  function isolate({ design, story, device, theme }: Frame) {
    show({
      designs: [design],
      stories: [story.slug],
      devices: [device],
      themes: [theme],
    });
  }

  async function sendAll() {
    if (!state) return;
    const unsent = unsentFeedback(state, null);
    const outcome = await act(sendingOf(unsent, state));
    if (outcome.ok) onSent(unsent, outcome.state);
    else say(outcome.error);
  }
  useNews(state, ([first, ...others]) =>
    setToast({
      text:
        others.length > 0
          ? `${first.text} ${count(others.length, "more answer")}.`
          : first.text,
      news: first,
    }),
  );
  /** The panel of Site preview lists all of them, whatever page it shows. */
  function openPageComments() {
    if (!isOnSite) {
      opensSitePanel.current = true;
      navigate(links.siteStart, "push");
    }
    setFull(false);
    if (isCompact) setDrawer("right");
    else setSitePanels((before) => ({ ...before, right: true }));
  }
  function openNews({ item: about, comment }: News) {
    setToast(null);
    const thread = state?.comments.find(({ id }) => id === comment);
    if (thread && isOnPage(thread)) {
      if (!isOnSite) {
        opensSitePanel.current = true;
        tool.show(thread);
      }
      tool.open(thread.id);
      return;
    }
    const target = project.items.find(({ id }) => id === about);
    if (!target && comment !== null) setStrays(true);
    if (!target || !state) return;
    if (comment === null) {
      navigate(links.review(target, "changes"), "push");
      return;
    }
    const isListed =
      item &&
      threadsOf(item.id, state.comments).some(({ id }) => id === comment);
    if (!isListed) navigate(links.review(target, "comments"), "push");
    tool.open(comment);
  }

  const versions = item
    ? versionsOf(item).filter(({ design }) => view.designs.includes(design))
    : [];
  const stories = storiesOf(versions);
  // With no such story in the design on screen, its first story shows.
  const story =
    stories.findLast(({ slug }) => slug === view.stories.at(-1)) ?? stories[0];
  const bars = !isFull;
  const rightTitle = area === "review" ? "Review panel" : "Details";
  const closeDrawer = isCompact ? () => setDrawer(null) : undefined;

  /** Inside a modal panel, so that Tab reaches its button and stays there. */
  const message = (
    <div role="status" className={cls("toast", !toast && "empty")}>
      {toast?.text}
      {toast?.news && (
        <button
          type="button"
          onClick={() => toast.news && openNews(toast.news)}
        >
          {toast.news.comment === null ? "Open change" : "Open comment"}
        </button>
      )}
    </div>
  );

  function rightPanel(): ReactNode {
    if (site && !item) return <PageDetails {...{ site, tool, onSent }} />;
    if (!item || !story) return null;
    if (area === "library")
      return (
        <Details
          item={item}
          stories={stories}
          selected={view.stories}
          story={story}
          prepared={prepared[story.id]}
          args={edits[story.id] ?? {}}
          checks={checks}
          reports={reports}
          tool={tool}
          shown={site}
          onSent={onSent}
          onStory={(slug: string, event: MouseEvent) =>
            picks.story(slug, event)
          }
          onArgs={(args) => setEdits({ ...edits, [story.id]: args })}
        />
      );
    if (!state || !review)
      return (
        <div className="message">
          <p>Loading the review.</p>
        </div>
      );
    return (
      <ReviewPanel
        {...{ item, step, review, state, checks, reports, approval, tool }}
        variations={current}
        onSent={onSent}
        onApprove={(seen) => approve(item, seen)}
      />
    );
  }

  return (
    <div
      className={cls("studioApp", isCompact && "compact")}
      data-ui={isDark ? "dark" : "light"}
    >
      {bars && (
        <Header
          inert={isCovered}
          area={isOnSite ? "site" : area}
          item={item}
          returnTo={returnTo}
          onSearch={() => setSearching(true)}
          onSettings={() => setSettings(true)}
          panels={{
            left: { open: open.left, toggle: toggle("left") },
            right: { open: open.right, toggle: toggle("right") },
          }}
        />
      )}
      {error && (
        <p className="banner" role="alert">
          {error}
        </p>
      )}
      <Problems list={state?.problems ?? []} inert={isCovered} />
      <div
        className="shell"
        ref={shell}
        style={{
          ["--left" as string]: `${panels.widths.left}px`,
          ["--right" as string]: `${panels.widths.right}px`,
        }}
      >
        {bars && open.left && (
          <div className="panelHost" {...drawerProps("Items")}>
            <Library
              {...{ area, strays, onPages }}
              current={item}
              onClose={closeDrawer}
            />
            {cover === "left" && message}
          </div>
        )}
        <main className="middle" inert={isCovered}>
          {bars && open.left && !isCompact && (
            <Resizer
              panels={panels}
              side="left"
              label="Width of the item list"
            />
          )}
          <div className="workspace">
            {site && siteActions && (
              <SitePreview
                {...{ site, tool, compare }}
                outlined={site.item === item?.id ? item : null}
                actions={siteActions}
                full={{ isOn: isFull, set: setFull }}
              />
            )}
            {item && bars && !site && (
              <ViewBar
                view={view}
                item={item}
                variations={current && (review?.variations ?? null)}
                onDesign={picks.design}
                onStory={picks.story}
                onDevice={picks.device}
                onTheme={picks.theme}
              />
            )}
            {site ? null : item ? (
              <Stage
                {...{ view, item, review, current, edits, tool, compare }}
                report={reports.report}
                onStale={(changed) => {
                  reports.takeBack(changed);
                  void takeBackMarks({ edit: changed.id }).then((taken) => {
                    if (taken.length > 0)
                      say(
                        `${changed.name} changed just after you approved a variation. Approve it again.`,
                      );
                  });
                }}
                show={showPreview}
                full={{ isOn: isFull, set: setFull }}
                onIsolate={isolate}
                onPrepared={(id, next) =>
                  setPrepared((before) => ({ ...before, [id]: next }))
                }
              />
            ) : (
              <NoItem view={view} />
            )}
            {item && review && current && (
              <ReviewStrip
                item={item}
                total={review.variations.length}
                current={current}
              />
            )}
          </div>
          {bars && (item || isOnSite) && open.right && !isCompact && (
            <Resizer
              panels={panels}
              side="right"
              label={`Width of the ${rightTitle.toLowerCase()}`}
            />
          )}
        </main>
        {bars && (item || isOnSite) && open.right && (
          <div className="panelHost" {...drawerProps(rightTitle)}>
            <aside className="details" aria-label={rightTitle}>
              {closeDrawer && (
                <div className="panelTitle row">
                  <b>{rightTitle}</b>
                  <Icon
                    icon={X}
                    title={`Close ${rightTitle.toLowerCase()}`}
                    onClick={closeDrawer}
                  />
                </div>
              )}
              {rightPanel()}
            </aside>
            {cover === "right" && message}
          </div>
        )}
      </div>
      {!isCovered && message}
      {checkFrames}
      {isSearching && (
        <Palette
          commands={listCommands({
            ...{ studio, view, picks },
            shown: site,
            nameOf,
            openSettings: () => setSettings(true),
            feedback: {
              unsent: state ? countFeedback(unsentFeedback(state, null)) : 0,
              send: () => void sendAll(),
              connect: () => setConnect({ sent: null }),
              strays,
              onPages,
            },
            toggles: {
              compare: { name: "Compare", ...compare },
              full: { name: "Full screen", isOn: isFull, set: setFull },
              left: {
                name: "Item list",
                isOn: bars && open.left,
                set: () => (isFull ? setFull(false) : toggle("left")()),
              },
              right: {
                name: rightTitle,
                isOn: bars && open.right,
                set: () => (isFull ? setFull(false) : toggle("right")()),
              },
              dark: {
                name: "Dark studio",
                isOn: isDark,
                set: (isOn) => theme.choose(isOn ? "dark" : "light"),
              },
            },
          })}
          onClose={() => setSearching(false)}
        />
      )}
      {hasSettings && (
        <SettingsDialog theme={theme} onClose={() => setSettings(false)} />
      )}
      {hasStrays && (
        <StrayComments {...{ tool, onSent }} onClose={() => setStrays(false)} />
      )}
      {connect && (
        <ConnectDialog sent={connect.sent} onClose={() => setConnect(null)} />
      )}
      <Tooltips />
    </div>
  );
}

function NoItem({ view: { area, requested } }: { view: View }) {
  const { project, state, links } = useStudio();
  const [first] = project.items;
  function text() {
    if (requested !== null)
      return `This project has no item named "${requested}". Its story file may have a new title.`;
    if (!first) return "Storybook has no stories yet.";
    if (area === "review")
      return state ? nothingOpenText(state) : "Loading the review.";
    return "";
  }
  return (
    <div className="message">
      <p>{text()}</p>
      {first && (requested !== null || state) && (
        <StudioLink href={links.library(first)}>Open {first.name}</StudioLink>
      )}
    </div>
  );
}

/** Problems with files that people edit. New ones show again after a close. */
function Problems({
  list,
  inert,
}: {
  list: readonly string[];
  inert: boolean;
}) {
  const [closed, setClosed] = useState("");
  const text = list.join("\n");
  const close = useCallback(() => setClosed(text), [text]);
  if (list.length === 0 || text === closed) return null;
  return (
    <div className="banner row" role="alert" inert={inert}>
      <ul>
        {list.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
      <Icon icon={X} title="Close problems" onClick={close} />
    </div>
  );
}
