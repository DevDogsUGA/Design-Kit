/**
 * The review page of a pull request. It is a static page without a server. It
 * shares its origin with the previews, so it never holds a token, reads no
 * cookie, and keeps only the marks, in the storage of the tab.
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
import { AuthorNote, changeName, Finish } from "./finish";
import {
  type BundleState,
  listPageItems,
  type PageItem,
  pathText,
  shortCommit,
} from "./items";
import { type Loading, loadPage, type PageData } from "./load";
import { type Marks, readMarks, storageKey, writeMarks } from "./marks";
import { placeLink, type Step, STEPS, usePlace } from "./place";

const darkQuery = () => matchMedia("(prefers-color-scheme: dark)");
function watchScheme(listener: () => void): () => void {
  const query = darkQuery();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export function ReviewPage() {
  const isDark = useSyncExternalStore(watchScheme, () => darkQuery().matches);
  const [loading, setLoading] = useState<Loading | null>(null);
  useEffect(() => {
    // Each publish writes the same names again.
    const get = (address: string) => fetch(address, { cache: "no-cache" });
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

function useMarks(gate: GateFile, items: readonly PageItem[]) {
  const key = storageKey(gate);
  const [marks, setMarks] = useState<Marks>(() => {
    try {
      return readMarks(sessionStorage.getItem(key), items);
    } catch {
      // The browser keeps nothing. The marks then last until a reload.
      return new Map();
    }
  });
  function change(next: Marks) {
    setMarks(next);
    try {
      sessionStorage.setItem(key, writeMarks(next));
    } catch {
      // As above.
    }
  }
  return [marks, change] as const;
}

const STEP_NAMES = {
  design: "Design",
  code: "Code",
  finish: "Finish",
} as const satisfies Record<Step, string>;

function Review({ data: { gate, bundles, images } }: { data: PageData }) {
  const items = useMemo(() => listPageItems(gate, bundles), [gate, bundles]);
  const [marks, change] = useMarks(gate, items);
  const drafts = useRef(new Map<string, string>());
  const { step, story } = usePlace();
  const item = items.find((one) => one.story === story) ?? null;
  const open = items.filter(
    (one) => one.place === "review" && !marks.has(one.story),
  );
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
      <main className="pageBody">
        {step === "finish" ? (
          <Finish
            {...{ gate, items, marks }}
            drafts={drafts.current}
            onChange={change}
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
                {...{ item, marks }}
                drafts={drafts.current}
                bundle={bundles.get(item.app.id) ?? null}
                images={images.get(item.app.id) ?? { kind: "none" }}
                base={document.baseURI}
                next={open.find((one) => one !== item) ?? null}
                onChange={change}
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
  const first = review.find(({ story }) => !marks.has(story));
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
          : `${count(review.length, "component")} to review`}
      </h2>
      {review.length === 0 ? (
        <p>This change needs no design review.</p>
      ) : (
        <p>
          Look at each component, then approve it or ask for a change. At the
          end you copy your review and post it as a comment.
        </p>
      )}
      <AuthorNote gate={gate} />
      {problems.map((problem) => (
        <p className="notice" key={problem}>
          {problem}
        </p>
      ))}
      {review.length > 0 && (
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
        <section aria-label="Changes that no approval covers">
          <h3>Changes that no approval covers</h3>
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
