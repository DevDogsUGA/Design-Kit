import { Check, SquareMousePointer, Undo2, X } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { ReviewBundle } from "../../bundle/bundle-file";
import type { ColorScheme } from "../../theme/types";
import { DEVICE_IDS, DEVICES, type Device } from "../project";
import { DEVICE_ICONS, Labelled, THEMES } from "../ui/bars";
import { listNames } from "../ui/context";
import { cls, Icon } from "../ui/ui";
import { BeforeAfter } from "./before-after";
import { imagesOf, type ImagesState } from "./images";
import type { BundleState, PageItem } from "./items";
import { imageFolderOf, storybookOf } from "./load";
import {
  addComment,
  approve,
  describePin,
  LONGEST_COMMENT,
  type Mark,
  type Marks,
  removeComment,
  withdraw,
} from "./marks";
import { type PickedElement, Preview } from "./preview";
import { placeLink } from "./place";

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

// ---- The list

const PLACE_TITLES = {
  review: "Changed in this pull request",
  user: "Use a changed component",
  other: "All other components",
  removed: "Removed",
} as const satisfies Record<PageItem["place"], string>;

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
  const places = (["review", "user", "removed", "other"] as const).filter(
    (place) =>
      items.some((item) => item.place === place) &&
      (place !== "other" || showsOthers),
  );
  const hasApps = new Set(items.map(({ app }) => app.id)).size > 1;
  return (
    <nav className="itemList" aria-label="Components">
      {places.map((place) => {
        const own = items.filter((item) => item.place === place);
        const apps = [...new Set(own.map(({ app }) => app))];
        return (
          <section key={place}>
            <h2>{PLACE_TITLES[place]}</h2>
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
          {STATE_NAMES[item.gate.state]}
          {mark && (
            <span
              className={mark.verdict === "approved" ? "done" : "noted"}
            >{`, ${markName(mark)?.toLowerCase()}`}</span>
          )}
        </small>
      </a>
    </li>
  );
}

// ---- One item

/** Comments that the person writes, by the key of the item. They outlive it. */
type Drafts = Map<string, string>;

interface Shown {
  story: string;
  device: Device;
  theme: ColorScheme;
}

export function ItemPanel({
  item,
  bundle,
  images,
  base,
  marks,
  drafts,
  next,
  onChange,
}: {
  item: PageItem;
  bundle: BundleState | null;
  /** Of the whole app. */
  images: ImagesState;
  /** The address of the page. */
  base: string;
  marks: Marks;
  drafts: Drafts;
  /** The next item without a mark. */
  next: PageItem | null;
  onChange: (marks: Marks) => void;
}) {
  const { story, approval, gate } = item;
  const mark = marks.get(story);
  const field = useRef<HTMLTextAreaElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  // The link of the list keeps the focus otherwise, which a phone hides.
  useEffect(() => title.current?.focus(), []);
  const isApproved = mark?.verdict === "approved";
  const isBlocked = approval.kind === "closed" || mark?.verdict === "changes";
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
                disabled={isBlocked}
                aria-describedby={isBlocked ? "why-closed" : undefined}
                onClick={() => onChange(approve(marks, item))}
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
        {approval.kind === "closed" && (
          <p className="notice" id="why-closed">
            {approval.reason}
          </p>
        )}
        {approval.kind === "open" && mark?.verdict === "changes" && (
          <p className="notice" id="why-closed">
            You asked for a change. Remove your comments to approve the
            component.
          </p>
        )}
        {item.because.length > 0 && (
          <p>
            It uses {listNames(item.because.slice(0, 10))}
            {item.because.length > 10 ? " and more" : ""}
            {item.place === "user"
              ? ". Look whether it still fits. It needs no approval."
              : ", which changed too."}
          </p>
        )}
        {gate.files.length > 0 && (
          <a href={placeLink("code", story)}>Show the code</a>
        )}
        <Variations
          {...{ item, marks, drafts, onChange, field, images }}
          bundle={!bundle || bundle.kind === "none" ? null : bundle.bundle}
          storybook={storybookOf(item.app, base)}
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
  marks,
  drafts,
  field,
  onChange,
}: {
  item: PageItem;
  bundle: ReviewBundle | null;
  images: ImagesState;
  imageFolder: string;
  storybook: string;
  marks: Marks;
  drafts: Drafts;
  field: RefObject<HTMLTextAreaElement | null>;
  onChange: (marks: Marks) => void;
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
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const story = stories.find(({ slug }) => slug === shown.story);
  const variation = story && `${story.slug}/${shown.device}/${shown.theme}`;
  const beforeAfter = story && imagesOf(images, item, story.slug, shown.theme);
  const mark = marks.get(item.story);
  const comments = mark?.verdict === "changes" ? mark.comments : [];
  function show(change: Partial<Shown>) {
    setShown({ ...shown, ...change });
    // The element of another preview would be a wrong place for the comment.
    setPicked(null);
    setInspecting(false);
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
            pins={[
              ...comments.flatMap(({ pin, variation: of }, index) =>
                pin && of === variation
                  ? [{ id: String(index), label: String(index + 1), ...pin }]
                  : [],
              ),
              ...(picked
                ? [
                    {
                      ...{ id: "picked", label: "New comment" },
                      ...{ path: picked.path, name: picked.name },
                    },
                  ]
                : []),
            ]}
            onPick={(element) => {
              setPicked(element);
              setInspecting(false);
              field.current?.focus();
            }}
            onStop={() => setInspecting(false)}
            onShown={() => setSeen((before) => new Set(before).add(story.slug))}
          />
          {beforeAfter && (
            <BeforeAfter
              shown={beforeAfter}
              folder={imageFolder}
              title={`${item.name}, ${story.name}, ${shown.theme}`}
            />
          )}
        </>
      )}
      {item.canRequest && item.gate.state !== "removed" && (
        <Comments
          {...{ item, marks, drafts, onChange, field, picked }}
          variation={variation}
          onForget={() => setPicked(null)}
        />
      )}
    </>
  );
}

function Comments({
  item,
  marks,
  drafts,
  variation,
  picked,
  field,
  onForget,
  onChange,
}: {
  item: PageItem;
  marks: Marks;
  drafts: Drafts;
  /** What the preview shows, such as "outline/phone/dark". */
  variation: string | undefined;
  picked: PickedElement | null;
  field: RefObject<HTMLTextAreaElement | null>;
  onForget: () => void;
  onChange: (marks: Marks) => void;
}) {
  const [text, write] = useState(() => drafts.get(item.story) ?? "");
  function setText(next: string) {
    write(next);
    drafts.set(item.story, next);
  }
  const mark = marks.get(item.story);
  const comments = mark?.verdict === "changes" ? mark.comments : [];
  const place = picked && describePin(picked);
  function add() {
    const words = text.trim();
    if (!words) return;
    onChange(
      addComment(marks, item, {
        text: place ? `${place}: ${words}` : words,
        ...(variation !== undefined && { variation }),
        ...(picked && { pin: { path: picked.path, name: picked.name } }),
      }),
    );
    setText("");
    onForget();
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
        {place && (
          <p className="row">
            <span>{place}.</span>
            <button type="button" className="link" onClick={onForget}>
              Not about this element
            </button>
          </p>
        )}
        <textarea
          ref={field}
          aria-label="Comment"
          placeholder="What should change?"
          rows={3}
          maxLength={LONGEST_COMMENT}
          value={text}
          onChange={({ target }) => setText(target.value)}
        />
        <div className="row">
          <button type="submit" disabled={!text.trim()}>
            Ask for this change
          </button>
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
