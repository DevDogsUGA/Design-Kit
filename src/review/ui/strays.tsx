/** What the reviewer wrote about a comment or an item that is gone. */
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { unsentStrays } from "../feedback";
import { strayComments } from "../places";
import type { Annotations } from "./annotations";
import { List } from "./comments";
import { useStudio } from "./context";
import { Dialog } from "./dialog";
import {
  type Draft,
  type DraftKey,
  lostDrafts,
  lostPageDrafts,
  readDrafts,
  setDraft,
  watchDrafts,
} from "./drafts";
import { CopyButton, type OnSent, SendFeedback } from "./feedback";

/** Of the item's threads, or without an item of those that no item lists. */
export function useLostDrafts(item: string | null): [DraftKey, Draft][] {
  const drafts = useSyncExternalStore(watchDrafts, readDrafts, readDrafts);
  const { state } = useStudio();
  return state ? lostDrafts(drafts, state, item) : [];
}

/** Of the comments on every page of the site. */
export function useLostPageDrafts(): [DraftKey, Draft][] {
  const drafts = useSyncExternalStore(watchDrafts, readDrafts, readDrafts);
  const { state } = useStudio();
  return state ? lostPageDrafts(drafts, state) : [];
}

export function LostDrafts({ item }: { item: string | null }) {
  return <DraftList drafts={useLostDrafts(item)} />;
}

export function DraftList({
  drafts,
}: {
  drafts: readonly (readonly [DraftKey, Draft])[];
}) {
  return drafts.map(([key, draft]) => (
    <LostDraft key={key} name={key} draft={draft} />
  ));
}

function LostDraft({
  name,
  draft: { comment, text },
}: {
  name: DraftKey;
  draft: Draft;
}) {
  const kind = name.startsWith("edit") ? "edit of" : "reply to";
  const field = useRef<HTMLTextAreaElement>(null);
  // The editor had the focus and is gone. Without this, the next letters that
  // the reviewer types are shortcuts, and one of them approves.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) field.current?.focus();
  }, []);
  return (
    <div className="lostDraft">
      <p>
        Comment {comment.number} was deleted. This is your unfinished {kind} it.
      </p>
      <textarea
        ref={field}
        readOnly
        rows={3}
        aria-label={`Unfinished ${kind} comment ${comment.number}`}
        value={text}
      />
      <div className="row">
        <CopyButton text={() => text}>Copy text</CopyButton>
        <button type="button" onClick={() => setDraft(name, null)}>
          Discard
        </button>
      </div>
    </div>
  );
}

/** How much the dialog below lists. */
export function useStrayCount(): number {
  const { state } = useStudio();
  const lost = useLostDrafts(null).length;
  return state
    ? strayComments(state.project.items, state.comments).length + lost
    : 0;
}

export function StrayComments({
  tool,
  onSent,
  onClose,
}: {
  tool: Annotations;
  onSent: OnSent;
  onClose: () => void;
}) {
  const { state } = useStudio();
  const count = useStrayCount();
  if (!state) return null;
  return (
    <Dialog title="Comments on missing items" onClose={onClose}>
      {(close) => (
        <>
          <p>
            {count > 0
              ? "The app no longer has the items of these comments. Send all feedback leaves them out."
              : "No comments are left here."}
          </p>
          <div className="strayList">
            <LostDrafts item={null} />
            <List
              tool={tool}
              comments={strayComments(state.project.items, state.comments)}
            />
          </div>
          <footer>
            <SendFeedback {...{ state, onSent }} unsent={unsentStrays(state)} />
            <button type="button" onClick={close}>
              Done
            </button>
          </footer>
        </>
      )}
    </Dialog>
  );
}
