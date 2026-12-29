import { Check, SquareMousePointer, Undo2, X } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { ReviewBundle } from "../../bundle/bundle-file";
import type { ColorScheme } from "../../theme/types";
import { DEVICE_IDS, DEVICES, type Device } from "../project";
import { DEVICE_ICONS, Labelled, THEMES } from "../ui/bars";
import { listNames } from "../ui/context";
import { cls, Icon } from "../ui/ui";
import { BeforeAfter } from "./before-after";
import {
  commentOf,
  type Draft,
  type DraftStore,
  forgetElement,
  moveDraft,
  pickElement,
  placeElsewhere,
  writeDraft,
} from "./drafts";
import { imagesOf, type ImagesState } from "./images";
import type { BundleState, PageItem } from "./items";
import { imageFolderOf, storybookOf, type VersionCheck } from "./load";
import {
  addComment,
  describePin,
  LONGEST_COMMENT,
  type Mark,
  type Marks,
  removeComment,
  withdraw,
} from "./marks";
import { Preview } from "./preview";
import { placeLink } from "./place";
import { NOTHING_SEEN, type PreviewState, reasonToWait, see } from "./seen";
import { isLost, pinsOf, type PreviewVersion } from "./version";

/** One name for each state, in the list and next to the name of the item. */
const STATE_NAMES = {
  changed: "Changed",
  added: "New",
  unknown: "Cannot be checked",
  unchanged: "Not changed",
  removed: "Removed",
} as const satisfies Record<PageItem["gate"]["state"], string>;

const markName = (mark: Mark | undefined): string | null => {
  if (!mark) return null;
  return mark.verdict === "approved" ? "Approved" : "Needs a change";
};

const listFew = (names: readonly string[], most: number): string =>
  names.length > most
    ? `${names.slice(0, most).join(", ")} and ${names.length - most} more`
    : listNames(names);

// ---- The list

const GROUPS = ["review", "below", "removed", "other"] as const;
type Group = (typeof GROUPS)[number];
const GROUP_TITLES = {
  review: "Changed in this pull request",
  below: "Approved below in the stack",
  other: "All other components",
  removed: "Removed",
} as const satisfies Record<Group, string>;
const groupOf = ({ place, approvedBelow }: PageItem): Group =>
  approvedBelow.length > 0 ? "below" : place;

export function ItemList({
  items,
  marks,
  selected,
}: {
  items: readonly PageItem[];
  marks: Marks;
  selected: string | null;
}) {
  const [showsOthers, setShowsOthers] = useState(false);
  const others = items.filter(({ place }) => place === "other");
  const groups = GROUPS.filter(
    (group) =>
      items.some((item) => groupOf(item) === group) &&
      (group !== "other" || showsOthers),
  );
  const hasApps = new Set(items.map(({ app }) => app.id)).size > 1;
  return (
    <nav className="itemList" aria-label="Components">
      {groups.map((group) => {
        const own = items.filter((item) => groupOf(item) === group);
        const apps = [...new Set(own.map(({ app }) => app))];
        return (
          <section key={group} aria-label={GROUP_TITLES[group]}>
            <h2>{GROUP_TITLES[group]}</h2>
            {apps.map((app) => (
              <div key={app.id}>
                {hasApps && <h3>{app.folder === "." ? "Root" : app.folder}</h3>}
                <ul>
                  {own
                    .filter((item) => item.app === app)
                    .map((item) => (
                      <ItemLink
                        key={item.story}
                        item={item}
                        mark={marks.get(item.story)}
                        isSelected={item.story === selected}
                      />
                    ))}
                </ul>
              </div>
            ))}
          </section>
        );
      })}
      {others.length > 0 && (
        <label className="switch">
          <input
            type="checkbox"
            checked={showsOthers}
            onChange={({ target }) => setShowsOthers(target.checked)}
          />
          Show the other components ({others.length})
        </label>
      )}
    </nav>
  );
}

function ItemLink({
  item,
  mark,
  isSelected,
}: {
  item: PageItem;
  mark: Mark | undefined;
  isSelected: boolean;
}) {
  return (
    <li>
      <a
        href={placeLink("design", item.story)}
        aria-current={isSelected ? "true" : undefined}
      >
        <strong>{item.name}</strong>
        <small>
          {item.approvedBelow[0] ?? STATE_NAMES[item.gate.state]}
          {item.approvedBelow.length === 0 &&
            item.through.length > 0 &&
            ` through ${listFew(item.through, 2)}`}
          {mark && (
            <span
              className={mark.verdict === "approved" ? "done" : "noted"}
            >{`, ${markName(mark)?.toLowerCase()}`}</span>
          )}
          {item.requestedBelow[0] !== undefined &&
            `. ${item.requestedBelow[0]}`}
        </small>
      </a>
    </li>
  );
}

// ---- One item

interface Shown {
  story: string;
  device: Device;
  theme: ColorScheme;
}

export function ItemPanel({
  item,
  bundle,
  images,
  shownDigest,
  version,
  base,
  marks,
  drafts,
  next,
  onChange,
  onRendered,
  onApprove,
}: {
  item: PageItem;
  bundle: BundleState | null;
  /** Of the whole app. */
  images: ImagesState;
  /** Of the whole app. Null when nobody can tell which files it shows. */
  shownDigest: string | null;
  /** Of the previews of this item. */
  version: PreviewVersion;
  /** The address of the page. */
  base: string;
  marks: Marks;
  drafts: DraftStore;
  /** The next item without a mark. */
  next: PageItem | null;
  onChange: (marks: Marks) => void;
  /** Looks for a newer version of the review. */
  onRendered: () => Promise<VersionCheck>;
  /** The same, and marks the item when there is none. */
  onApprove: () => Promise<VersionCheck>;
}) {
  const { story, approval, gate } = item;
  const mark = marks.get(story);
  const field = useRef<HTMLTextAreaElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  // The link of the list keeps the focus otherwise, which a phone hides.
  useEffect(() => title.current?.focus(), []);
  const [seen, setSeen] = useState(NOTHING_SEEN);
  const [problem, setProblem] = useState<string | null>(null);
  const [isAsking, setAsking] = useState(false);
  /** Only the answer to the newest question counts. */
  const questions = useRef(0);
  async function ask(question: () => Promise<VersionCheck>) {
    const own = (questions.current += 1);
    const found = await question();
    if (own === questions.current)
      setProblem(found.kind === "failed" ? found.error : null);
    return found;
  }
  /** Counts the previews, so that a late answer never counts for the next one. */
  const previews = useRef(0);
  const [isConfirmed, setConfirmed] = useState(false);
  async function confirmPreview() {
    const own = previews.current;
    const { kind } = await ask(onRendered);
    if (own === previews.current) setConfirmed(kind === "same");
  }
  async function pressApprove() {
    if (isAsking) return;
    setAsking(true);
    await ask(onApprove);
    setAsking(false);
  }
  const isApproved = mark?.verdict === "approved";
  /** While this has a text, nobody can press the button. */
  const wait =
    approval.kind === "closed"
      ? approval.reason
      : mark?.verdict === "changes"
        ? "You asked for a change. Remove your comments to approve the component."
        : isApproved
          ? null
          : reasonToWait(seen);
  const failed =
    wait === null && !isApproved && problem !== null
      ? `${problem} Press Approve to try again.`
      : null;
  const why = wait ?? failed;
  return (
    <article className="itemPanel" aria-labelledby="item-name">
      {/* It never scrolls and holds nothing of a preview, so no preview can move
          the button under the pointer. */}
      <header className="itemHead">
        <a className="back" href={placeLink("design")}>
          All components
        </a>
        <div className="itemTitle">
          <h2 id="item-name" ref={title} tabIndex={-1}>
            {item.name}
          </h2>
          <small className="path">{item.path}</small>
          <small>
            {STATE_NAMES[gate.state]}
            {mark && (
              <b
                role="status"
                className={isApproved ? "done" : "noted"}
              >{`. ${markName(mark)}.`}</b>
            )}
          </small>
        </div>
        <div className="row itemActions">
          {gate.state !== "removed" && (
            <button
              type="button"
              disabled={!item.canRequest}
              onClick={() => field.current?.focus()}
            >
              Needs a change
            </button>
          )}
          {isApproved ? (
            <button
              type="button"
              onClick={() => onChange(withdraw(marks, story))}
            >
              <Undo2 />
              Undo the approval
            </button>
          ) : (
            approval.kind === "open" && (
              <button
                type="button"
                className="primary"
                disabled={wait !== null}
                aria-busy={isAsking}
                aria-describedby={why !== null ? "why-closed" : undefined}
                onClick={() => void pressApprove()}
              >
                <Check />
                Approve
              </button>
            )
          )}
          {mark && (
            <a
              className="button"
              href={
                next ? placeLink("design", next.story) : placeLink("finish")
              }
            >
              {next ? `Next: ${next.name}` : "Finish"}
            </a>
          )}
        </div>
      </header>
      <div className="scrollArea" tabIndex={-1}>
        {why !== null && (
          <p
            key={failed === null ? "wait" : "failed"}
            className="notice"
            id="why-closed"
            role={failed === null ? undefined : "alert"}
          >
            {why}
          </p>
        )}
        {item.requestedBelow.length > 0 && (
          <p className="notice">
            {item.requestedBelow.join(" ")} Read that review first. An approval
            here counts in this pull request and does not answer the request.
          </p>
        )}
        {item.approvedBelow.length > 0 && (
          <p>
            {item.approvedBelow.join(" ")} The content is the same here, so
            nobody had to review it again when the check wrote this page.
          </p>
        )}
        {item.through.includes(".storybook") ? (
          <p>
            Only files in .storybook changed. They count for every component.
          </p>
        ) : (
          item.because.length > 0 && (
            <p>
              It uses {listFew(item.because, 10)}, which changed too.
              {item.through.some((name) => item.because.includes(name)) &&
                " None of its own files changed."}
            </p>
          )
        )}
        {gate.files.length > 0 && (
          <a href={placeLink("code", story)}>Show the code</a>
        )}
        <Variations
          {...{ item, marks, drafts, onChange, field, images }}
          {...{ version, isConfirmed }}
          onPreview={(state) => {
            setSeen((before) => see(before, state));
            if (state === "loading") {
              previews.current += 1;
              setConfirmed(false);
            }
            if (state === "rendered") void confirmPreview();
          }}
          onQuiet={() => void ask(onRendered)}
          bundle={!bundle || bundle.kind === "none" ? null : bundle.bundle}
          storybook={storybookOf(item.app, base, shownDigest)}
          imageFolder={imageFolderOf(item.app, base)}
        />
      </div>
    </article>
  );
}

/** The previews of an item, and the comments on them. */
function Variations({
  item,
  bundle,
  images,
  imageFolder,
  storybook,
  version,
  isConfirmed,
  marks,
  drafts,
  field,
  onChange,
  onPreview,
  onQuiet,
}: {
  item: PageItem;
  bundle: ReviewBundle | null;
  images: ImagesState;
  version: PreviewVersion;
  /** As in `pinsOf`. */
  isConfirmed: boolean;
  imageFolder: string;
  storybook: string;
  marks: Marks;
  drafts: DraftStore;
  field: RefObject<HTMLTextAreaElement | null>;
  onChange: (marks: Marks) => void;
  onPreview: (state: PreviewState) => void;
  onQuiet: () => void;
}) {
  const schemes = bundle?.colorSchemes ?? [];
  const stories = item.shown?.stories ?? [];
  const [shown, setShown] = useState<Shown>({
    story: stories[0]?.slug ?? "",
    device: "desktop",
    theme: schemes[0] ?? "light",
  });
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  const [isInspecting, setInspecting] = useState(false);
  const [draft, setDraft] = useState(() => drafts.get(item.story));
  function changeDraft(next: Draft | null) {
    setDraft(next);
    drafts.set(item.story, next);
  }
  const story = stories.find(({ slug }) => slug === shown.story);
  const variation = story
    ? `${story.slug}/${shown.device}/${shown.theme}`
    : null;
  const beforeAfter = story && imagesOf(images, item, story.slug, shown.theme);
  const mark = marks.get(item.story);
  const comments = mark?.verdict === "changes" ? mark.comments : [];
  function show(change: Partial<Shown>) {
    const next = { ...shown, ...change };
    setShown(next);
    setInspecting(false);
    // The same variation keeps its preview, and that one says nothing again.
    if (JSON.stringify(next) !== JSON.stringify(shown)) onPreview("loading");
  }
  return (
    <>
      {bundle && story && (
        <>
          <div className="bar" role="toolbar" aria-label="Preview">
            <Labelled label="Device">
              <div className="seg" role="group" aria-label="Device">
                {DEVICE_IDS.map((id) => (
                  <Icon
                    key={id}
                    icon={DEVICE_ICONS[id]}
                    title={DEVICES[id].name}
                    hint={`${bundle.devices[id].width} by ${bundle.devices[id].height} pixels.`}
                    active={shown.device === id}
                    onClick={() => show({ device: id })}
                  />
                ))}
              </div>
            </Labelled>
            {schemes.length > 1 && (
              <Labelled label="Theme">
                <div className="seg" role="group" aria-label="Theme">
                  {schemes.map((id) => (
                    <Icon
                      key={id}
                      icon={THEMES[id].icon}
                      title={THEMES[id].title}
                      hint={THEMES[id].hint}
                      active={shown.theme === id}
                      onClick={() => show({ theme: id })}
                    />
                  ))}
                </div>
              </Labelled>
            )}
            <button
              type="button"
              aria-pressed={isInspecting}
              className={cls("inspect", isInspecting && "active")}
              onClick={() => setInspecting(!isInspecting)}
            >
              <SquareMousePointer />
              Pick an element
            </button>
          </div>
          {stories.length > 1 && (
            <div className="stories" role="group" aria-label="Story">
              {stories.map(({ slug, name }) => (
                <button
                  key={slug}
                  type="button"
                  aria-pressed={slug === shown.story}
                  className={cls(slug === shown.story && "active")}
                  onClick={() => show({ story: slug })}
                >
                  {name}
                  {seen.has(slug) && (
                    <span className="hiddenText">, opened</span>
                  )}
                  {seen.has(slug) && <Check aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}
          {isInspecting && (
            <p role="status">
              Click an element in the preview, or move to one with Tab and press
              Enter.
            </p>
          )}
          <Preview
            key={variation}
            storybook={storybook}
            storyId={story.id}
            viewMode={item.shown?.kind === "docs" ? "docs" : "story"}
            theme={schemes.length > 1 ? shown.theme : null}
            device={bundle.devices[shown.device]}
            title={`${item.name}, ${story.name}, ${DEVICES[shown.device].name}, ${shown.theme}`}
            isInspecting={isInspecting}
            pins={pinsOf({
              ...{ comments, draft, variation, version, isConfirmed },
            })}
            onPick={(element) => {
              changeDraft(pickElement(draft, element, variation, version));
              setInspecting(false);
              field.current?.focus();
            }}
            onStop={() => setInspecting(false)}
            onQuiet={onQuiet}
            onState={(state) => {
              onPreview(state);
              if (state === "rendered")
                setSeen((before) => new Set(before).add(story.slug));
            }}
          />
          {beforeAfter && (
            <BeforeAfter
              shown={beforeAfter}
              folder={imageFolder}
              version={bundle.digests.images}
              title={`${item.name}, ${story.name}, ${shown.theme}`}
            />
          )}
        </>
      )}
      {item.canRequest && item.gate.state !== "removed" && (
        <Comments
          {...{ item, marks, onChange, field, draft, variation, version }}
          onDraft={changeDraft}
        />
      )}
    </>
  );
}

function Comments({
  item,
  marks,
  draft,
  variation,
  version,
  field,
  onDraft,
  onChange,
}: {
  item: PageItem;
  marks: Marks;
  draft: Draft | null;
  /** What the preview shows, such as "outline/phone/dark". */
  variation: string | null;
  version: PreviewVersion;
  field: RefObject<HTMLTextAreaElement | null>;
  onDraft: (draft: Draft | null) => void;
  onChange: (marks: Marks) => void;
}) {
  const mark = marks.get(item.story);
  const comments = mark?.verdict === "changes" ? mark.comments : [];
  const comment = draft && commentOf(draft, version);
  const elsewhere = placeElsewhere(draft, variation);
  /** Nobody can add the draft until the person says what it is about. */
  const waits = draft !== null && isLost(draft, version);
  function add() {
    if (!comment) return;
    onChange(addComment(marks, item, comment));
    onDraft(null);
  }
  return (
    <section className="comments" aria-label="What needs a change">
      <h3>What needs a change</h3>
      {comments.length > 0 && (
        <ol>
          {comments.map((comment, index) => (
            <li key={index}>
              <p className="said">{comment.text}</p>
              <small>{comment.variation}</small>
              <Icon
                icon={X}
                title={`Remove comment ${index + 1}`}
                onClick={() =>
                  onChange(removeComment(marks, item.story, index))
                }
              />
            </li>
          ))}
        </ol>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        {draft && elsewhere !== null && (
          <p className="row">
            <span>
              This comment is about {elsewhere}, which is not on the screen.
            </span>
            {variation !== null && (
              <button
                type="button"
                className="link"
                onClick={() => onDraft(moveDraft(draft, variation, version))}
              >
                Use the one on the screen
              </button>
            )}
          </p>
        )}
        {draft?.element && (
          <p className="row">
            <span>
              {describePin(draft.element)}
              {waits && ", in another version of the previews"}.
            </span>
            <button
              type="button"
              className="link"
              onClick={() => onDraft(forgetElement(draft))}
            >
              {waits ? "Not about an element" : "Not about this element"}
            </button>
          </p>
        )}
        <textarea
          ref={field}
          aria-label="Comment"
          placeholder="What should change?"
          rows={3}
          maxLength={LONGEST_COMMENT}
          value={draft?.text ?? ""}
          onChange={({ target }) =>
            onDraft(writeDraft(draft, target.value, variation))
          }
        />
        <div className="row">
          <button
            type="submit"
            disabled={!comment}
            aria-describedby={waits ? "why-comment-waits" : undefined}
          >
            Ask for this change
          </button>
          {waits && (
            <small id="why-comment-waits">
              You cannot add this comment yet. Pick the element again, or press
              "Not about an element".
            </small>
          )}
          {mark?.verdict === "approved" && (
            <small>This takes your approval back.</small>
          )}
        </div>
        {item.gate.state === "unchanged" && (
          <small>
            The pull request does not change this component, so a comment here
            holds nothing back.
          </small>
        )}
      </form>
    </section>
  );
}
