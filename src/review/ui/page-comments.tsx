/** The comments on the pages of the site, in the panel of Site preview. */
import type { SiteView } from "../address";
import { unsentAmong } from "../feedback";
import {
  commentsInPages,
  countOpenThreads,
  isOnPage,
  sortPageComments,
} from "../places";
import type { Annotations } from "./annotations";
import { List } from "./comments";
import { useStudio } from "./context";
import { type OnSent, SendFeedback } from "./feedback";
import { DraftList, useLostPageDrafts } from "./strays";
import { Section } from "./ui";

/** How many of them are open, or have an unfinished text that lost its thread. */
export function useOpenPageComments(): number {
  const comments = useStudio().state?.comments ?? [];
  const lost = useLostPageDrafts().length;
  return countOpenThreads(comments.filter(isOnPage)) + lost;
}

export function PageComments({
  site,
  tool,
  hasItem,
  onSent,
}: {
  site: SiteView;
  tool: Annotations;
  /** The panel is about an item, and lists the comments of components itself. */
  hasItem: boolean;
  onSent: OnSent;
}) {
  const { state, site: known } = useStudio();
  const drafts = useLostPageDrafts();
  if (!state) return null;
  const shown = {
    pages: known.state && known.pages,
    shown: site.pages,
  };
  const { here, elsewhere, unlisted } = sortPageComments(state.comments, shown);
  const inside = hasItem ? [] : commentsInPages(state.comments, shown);
  const all = [...here, ...elsewhere, ...unlisted, ...inside];
  if (hasItem && all.length + drafts.length === 0) return null;
  const open = countOpenThreads(all);
  const isAsked = all.some(({ id }) => id === tool.focused);
  const these = site.pages.length > 1 ? "these pages" : "this page";
  return (
    <Section
      id="details.pages"
      title="Comments on pages"
      opener={isAsked ? tool.opened : 0}
      meta={<small>{open > 0 ? `${open} open` : "None open"}</small>}
    >
      <DraftList drafts={drafts} />
      <List
        tool={tool}
        comments={here}
        title={`On ${these}`}
        empty="Choose Inspect and click an element to leave a comment."
      />
      {inside.length > 0 && (
        <List
          tool={tool}
          comments={inside}
          title={`On components of ${these}`}
        />
      )}
      {elsewhere.length > 0 && (
        <List tool={tool} comments={elsewhere} title="On other pages" />
      )}
      {unlisted.length > 0 && (
        <List
          tool={tool}
          comments={unlisted}
          title="On paths outside the page list"
          about="The page selector does not have these paths. The page may be gone, or it never had a route file."
        />
      )}
      <SendFeedback {...{ state, onSent }} unsent={unsentAmong(all)} />
    </Section>
  );
}
