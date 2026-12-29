/**
 * The review page of a pull request. It is a static page without a server. It
 * shares its origin with the previews, so it never holds a token, reads no
 * cookie, and keeps only the marks and the drafts, in the storage of the tab.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { GateFile } from "../../gate/gate-file";
import { count } from "../ui/context";
import { Tooltips } from "../ui/tooltips";
import { Code } from "./code";
import { ItemList, ItemPanel } from "./design";
import { type DraftStore, formatDrafts, readDrafts } from "./drafts";
import { AuthorNote, changeName, Finish } from "./finish";
import {
  type BundleState,
  closeApprovals,
  listPageItems,
  type PageItem,
  pathText,
  shortCommit,
} from "./items";
import {
  checkVersion,
  type Loading,
  loadPage,
  type PageData,
  type VersionCheck,
} from "./load";
import {
  approve,
  listOpen,
  type Marks,
  readMarks,
  storageKey,
  writeMarks,
} from "./marks";
import { placeLink, type Step, STEPS, usePlace } from "./place";
import { OUTDATED_VERSION, versionOf } from "./version";

const darkQuery = () => matchMedia("(prefers-color-scheme: dark)");
function watchScheme(listener: () => void): () => void {
  const query = darkQuery();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

/** Asks the server each time, because each publish writes the same names again. */
const get = (address: string, signal?: AbortSignal) =>
  fetch(address, { cache: "no-cache", ...(signal && { signal }) });

export function ReviewPage() {
  const isDark = useSyncExternalStore(watchScheme, () => darkQuery().matches);
  const [loading, setLoading] = useState<Loading | null>(null);
  useEffect(() => {
    void loadPage(document.baseURI, get).then(setLoading);
  }, []);
  return (
    <div className="reviewPage" data-ui={isDark ? "dark" : "light"}>
      {loading?.kind === "read" ? (
        <Review data={loading.data} />
      ) : (
        <main className="message">
          <h1>Design review</h1>
          {loading ? (
            <p role="alert">{loading.error}</p>
          ) : (
            <p role="status">Loading the review.</p>
          )}
        </main>
      )}
      <Tooltips />
    </div>
  );
}

const reload = () => location.reload();

/** A browser can keep nothing. Marks and drafts then last until a reload. */
function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, text: string): void {
  try {
    sessionStorage.setItem(key, text);
  } catch {
    // As above.
  }
}

function useMarks({ gate }: PageData, items: readonly PageItem[]) {
  const key = storageKey(gate, "marks");
  const [marks, setMarks] = useState<Marks>(() =>
    readMarks(readStored(key), items),
  );
  // An approval waits for the server, and the person can comment meanwhile.
  const latest = useRef(marks);
  function change(next: Marks) {
    latest.current = next;
    setMarks(next);
    writeStored(key, writeMarks(next));
  }
  return [marks, change, latest] as const;
}

function openDrafts({ gate }: PageData): DraftStore {
  const key = storageKey(gate, "drafts");
  const drafts = new Map(readDrafts(readStored(key)));
  return {
    get: (story) => drafts.get(story) ?? null,
    set(story, draft) {
      if (draft) drafts.set(story, draft);
      else drafts.delete(story);
      writeStored(key, formatDrafts(drafts));
    },
  };
}

const STEP_NAMES = {
  design: "Design",
  code: "Code",
  finish: "Finish",
} as const satisfies Record<Step, string>;

const OUTDATED =
  "There is a newer version of this review, so you cannot approve anything here. Load the page again.";

function Review({ data }: { data: PageData }) {
  const { gate, bundles, images, shown } = data;
  const [isOutdated, setOutdated] = useState(false);
  const items = useMemo(() => {
    const all = listPageItems(gate, bundles);
    return isOutdated ? closeApprovals(all, OUTDATED) : all;
  }, [gate, bundles, isOutdated]);
  const [marks, change, latestMarks] = useMarks(data, items);
  const [drafts] = useState(() => openDrafts(data));
  // An older answer of the server can come after the one that says "newer".
  const wasOutdated = useRef(false);
  async function look(item: PageItem): Promise<VersionCheck> {
    const found = await checkVersion(data, item, document.baseURI, get);
    if (found.kind === "newer") {
      wasOutdated.current = true;
      setOutdated(true);
    }
    return wasOutdated.current ? { kind: "newer" } : found;
  }
  async function approveNow(item: PageItem): Promise<VersionCheck> {
    const found = await look(item);
    if (found.kind === "same") change(approve(latestMarks.current, item));
    return found;
  }
  const { step, story } = usePlace();
  const item = items.find((one) => one.story === story) ?? null;
  const open = listOpen(items, marks);
  return (
    <>
      <header className="pageHead">
        <div>
          <h1>Design review of {pathText(changeName(gate))}</h1>
          <small>
            {gate.repository}
            {gate.change.head && ` at ${shortCommit(gate.change.head)}`}
          </small>
        </div>
        <nav aria-label="Steps">
          <div className="seg">
            {STEPS.map((one) => (
              <a
                key={one}
                href={placeLink(one)}
                className={one === step ? "active" : undefined}
                aria-current={one === step ? "step" : undefined}
              >
                {STEP_NAMES[one]}
                {one === "design" && open.length > 0 && (
                  <span className="count">
                    {open.length}
                    <span className="hiddenText"> without a mark</span>
                  </span>
                )}
              </a>
            ))}
          </div>
        </nav>
      </header>
      {isOutdated && step !== "finish" && (
        <div className="notice row outdated" role="alert">
          <span>
            There is a newer version of this review. Your comments, and your
            approvals of components that did not change again, stay when you
            load it.
          </span>
          <button type="button" onClick={reload}>
            Load the page again
          </button>
        </div>
      )}
      <main className="pageBody">
        {step === "finish" ? (
          <Finish
            {...{ gate, items, marks, drafts, isOutdated }}
            onChange={change}
            onReload={reload}
          />
        ) : step === "code" ? (
          <Code {...{ gate, items, story }} />
        ) : (
          <div className="design" data-open={item ? "" : undefined}>
            <div className="listArea">
              <ItemList {...{ items, marks }} selected={item?.story ?? null} />
            </div>
            {item ? (
              <ItemPanel
                key={item.story}
                {...{ item, marks, drafts }}
                bundle={bundles.get(item.app.id) ?? null}
                images={images.get(item.app.id) ?? { kind: "none" }}
                shownDigest={shown.get(item.app.id) ?? null}
                version={
                  isOutdated
                    ? OUTDATED_VERSION
                    : versionOf(
                        item,
                        bundles.get(item.app.id),
                        shown.get(item.app.id),
                      )
                }
                base={document.baseURI}
                next={open.find((one) => one !== item) ?? null}
                onChange={change}
                onRendered={() => look(item)}
                onApprove={() => approveNow(item)}
              />
            ) : (
              <Overview {...{ gate, bundles, items, marks }} />
            )}
          </div>
        )}
      </main>
    </>
  );
}

/** What the person sees before they open a component. */
function Overview({
  gate,
  bundles,
  items,
  marks,
}: {
  gate: GateFile;
  bundles: ReadonlyMap<string, BundleState>;
  items: readonly PageItem[];
  marks: Marks;
}) {
  const review = items.filter(({ place }) => place === "review");
  const waiting = review.filter((item) => item.approvedBelow.length === 0);
  const below = review.length - waiting.length;
  const [first] = listOpen(items, marks);
  const problems = gate.apps.flatMap((app) => {
    const state = bundles.get(app.id);
    if (!state || state.kind === "current") return [];
    const where =
      gate.apps.length > 1
        ? `${app.folder === "." ? "Root" : app.folder}: `
        : "";
    return [`${where}${state.reason}`];
  });
  return (
    <div className="overview scrollArea">
      <h2>
        {review.length === 0
          ? "No component changed"
          : waiting.length === 0
            ? "No component waits for a review"
            : `${count(waiting.length, "component")} to review`}
      </h2>
      {review.length === 0 && <p>This change needs no design review.</p>}
      {waiting.length > 0 && (
        <p>
          Look at each component, then approve it or ask for a change. At the
          end you copy your review and post it as a comment.
        </p>
      )}
      {below > 0 && (
        <p>
          {count(below, waiting.length > 0 ? "more component" : "component")}{" "}
          had an approval below in the stack when the check wrote this, so
          nobody has to review {below === 1 ? "it" : "them"} again. A later
          review there can change that, and the status "Design review" has the
          newest result.
        </p>
      )}
      <AuthorNote gate={gate} />
      {problems.map((problem) => (
        <p className="notice" key={problem}>
          {problem}
        </p>
      ))}
      {(first || marks.size > 0) && (
        <p>
          <a
            className="button primary"
            href={
              first ? placeLink("design", first.story) : placeLink("finish")
            }
          >
            {first ? `Start with ${first.name}` : "Finish the review"}
          </a>
        </p>
      )}
      {gate.notes.length > 0 && (
        <section aria-label="Notes of the check">
          <h3>Notes of the check</h3>
          <ul className="notes">
            {gate.notes.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        </section>
      )}
      <small>
        The check wrote this on{" "}
        {new Date(gate.createdAt).toLocaleString("en", {
          dateStyle: "medium",
          timeStyle: "short",
        })}
        .
      </small>
    </div>
  );
}
