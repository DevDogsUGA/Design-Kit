/** What the reviewer wrote about a comment or an item that is gone. */
import { useSyncExternalStore } from "react";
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
  readDrafts,
  setDraft,
  watchDrafts,
} from "./drafts";
import { CopyButton, type OnSent, SendFeedback } from "./feedback";

/** Of the item's threads, or without an item of those that no item lists. */
export function useLostDrafts(item: string | null): [DraftKey, Draft][] {
  const drafts = useSyncExternalStore(watchDrafts, readDrafts);
  const { state } = useStudio();
  return state ? lostDrafts(drafts, state, item) : [];
}

export function LostDrafts({ item }: { item: string | null }) {
  return useLostDrafts(item).map(([key, { comment, text }]) => {
    const kind = key.startsWith("edit") ? "edit of" : "reply to";
    return (
      <div key={key} className="lostDraft">
        <p>
          Comment {comment.number} was deleted. This is your unfinished {kind}{" "}
          it.
        </p>
        <textarea
          readOnly
          rows={3}
          aria-label={`Unfinished ${kind} comment ${comment.number}`}
          value={text}
        />
        <div className="row">
          <CopyButton text={() => text}>Copy text</CopyButton>
          <button type="button" onClick={() => setDraft(key, null)}>
            Discard
          </button>
        </div>
      </div>
    );
  });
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
