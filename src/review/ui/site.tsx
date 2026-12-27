/** The site view: the app's own pages at the sizes of the devices. */
import { X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { SiteView } from "../address";
import { arrangePages, bestColumns, type PageFrame } from "../arrange";
import type { ReviewItem } from "../items";
import { isSamePlace, type SitePlace } from "../places";
import { DEVICES } from "../project";
import { pageAt, type SitePage } from "../site";
import {
  CanvasTools,
  type Compare,
  DisplayToggles,
  type Outlined,
  useFrameTools,
} from "./annotated-story";
import type { Annotations } from "./annotations";
import { Labelled, ScreenChoices } from "./bars";
import { Canvas } from "./canvas";
import { CommentBox } from "./comment-box";
import { List } from "./comments";
import { useStudio } from "./context";
import { CopyButton } from "./feedback";
import { SiteFrame } from "./site-frame";
import { PageSelect, pageName } from "./site-pages";
import { exampleLine } from "./site-tree";
import type { SiteActions } from "./site-view";
import { Icon, useSize } from "./ui";
import { cls, StudioLink } from "./ui";
import { useAddress } from "./use-address";

/** Time for a page to show a component after it opened. */
const LOOK_MS = 3000;

export function SitePreview({
  site,
  outlined,
  actions,
  tool,
  compare,
  full,
}: {
  site: SiteView;
  /** The item that the pages outline. */
  outlined: ReviewItem | null;
  actions: SiteActions;
  tool: Annotations;
  compare: Compare;
  full: { isOn: boolean; set: (full: boolean) => void };
}) {
  const { state, error, pages, start } = useStudio().site;
  const [missing, setMissing] = useState<SitePage | null>(null);
  const address = useAddress();
  useEffect(() => setMissing(null), [address]);
  // The example is in design-kit.json now.
  const page = missing && pages.find(({ route }) => route === missing.route);
  const isMissing = page?.path === null;

  function content() {
    if (state?.status === "failed")
      return <Failure text={state.error ?? ""} onRetry={start} />;
    if (state?.origin)
      return (
        <SiteStage
          {...{ site, outlined, actions, tool, compare, full }}
          origin={state.origin}
        />
      );
    return (
      <div className="message" role="status">
        <p>
          {error ??
            "Starting the app's own Vite server. The first start can take a minute."}
        </p>
      </div>
    );
  }
  return (
    <>
      {!full.isOn && (
        <div className="bar" role="toolbar" aria-label="Preview">
          <Labelled label="Page">
            <PageSelect
              selected={site.pages}
              isAdding={compare.isOn}
              onPick={actions.page}
              onMissing={setMissing}
            />
          </Labelled>
          <ScreenChoices
            view={site}
            onDevice={actions.device}
            onTheme={actions.theme}
          />
          {outlined && (
            <Labelled label="Outlined">
              <button
                type="button"
                className="outlinedItem"
                aria-label={`Stop outlining ${outlined.name}`}
                title="Take the outline away"
                onClick={actions.clear}
              >
                {outlined.name}
                <X />
              </button>
            </Labelled>
          )}
        </div>
      )}
      {page && isMissing && (
        <div className="siteNote row" role="status">
          <div>
            <p>
              {page.route} needs an example path. Add this line to
              &quot;review&quot;, &quot;pages&quot; in design-kit.json, with a
              path that the app has.
            </p>
            <code>{exampleLine(page)}</code>
          </div>
          <CopyButton text={() => exampleLine(page)}>Copy line</CopyButton>
          <Icon icon={X} title="Close" onClick={() => setMissing(null)} />
        </div>
      )}
      {content()}
    </>
  );
}

/** The first line says what happened, and the rest is the server's output. */
function Failure({ text, onRetry }: { text: string; onRetry: () => void }) {
  const [first = "", ...rest] = text.trim().split("\n");
  const output = rest.join("\n").trim();
  return (
    <div className="message siteFailure" role="alert">
      <p>{first || "The app's Vite server did not start."}</p>
      {output && <pre tabIndex={0}>{output}</pre>}
      <button type="button" className="primary" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

function SiteStage({
  site,
  origin,
  outlined,
  actions,
  tool,
  compare,
  full,
}: {
  site: SiteView;
  origin: string;
  outlined: ReviewItem | null;
  actions: SiteActions;
  tool: Annotations;
  compare: Compare;
  full: { isOn: boolean; set: (full: boolean) => void };
}) {
  const {
    project: { devices, colorSchemes },
    site: { pages },
  } = useStudio();
  const [host, area] = useSize();
  const layout = useMemo(() => arrangePages(site), [site]);
  const { frames, varying } = layout;
  const columns = bestColumns(layout, ({ device }) => devices[device], area);
  const fitKey = ["site", columns, ...frames.map(({ id }) => id)].join(" ");
  function labelOf({ page, device, theme }: PageFrame): string {
    const names = {
      device: DEVICES[device].name,
      theme: theme === "dark" ? "Dark" : "Light",
      page: pageName(pages, page),
    };
    return varying.map((key) => names[key]).join(", ") || names.device;
  }
  return (
    <div className="canvasHost" ref={host}>
      <Canvas
        label="Pages"
        fitKey={fitKey}
        full={full}
        tools={<CanvasTools {...{ tool, compare }} />}
        display={<DisplayToggles tool={tool} />}
      >
        <div
          className={cls("frames", columns === 1 && "oneColumn")}
          style={{ gridTemplateColumns: `repeat(${columns}, max-content)` }}
        >
          {frames.map((frame) => {
            const { id, at, page, device, theme } = frame;
            const { width, height } = devices[device];
            const label = labelOf(frame);
            return (
              <section
                className="frame"
                key={id}
                style={{
                  gridColumn: (at % columns) + 1,
                  gridRow: Math.floor(at / columns) + 1,
                }}
              >
                <div className="frameHead">
                  <div className="frameName">
                    {frames.length > 1 ? (
                      <button
                        type="button"
                        className="frameLabel"
                        title={`Show only ${label}`}
                        onClick={() => actions.isolate(frame)}
                      >
                        <span>{label}</span>
                      </button>
                    ) : (
                      <b className="frameLabel">
                        <span>{label}</span>
                      </b>
                    )}
                  </div>
                  <small className="frameSize">
                    {width} × {height}
                  </small>
                </div>
                <PreviewedPage
                  {...{ frame, origin, outlined, tool, actions }}
                  title={[
                    pageName(pages, page),
                    DEVICES[device].name,
                    colorSchemes.length > 1 && theme,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                />
              </section>
            );
          })}
        </div>
      </Canvas>
      {tool.picked && (
        <CommentBox tool={tool} picked={tool.picked} area="library" />
      )}
    </div>
  );
}

/** A page whose elements the reviewer can point at. */
function PreviewedPage({
  frame: { page, device, theme },
  origin,
  outlined,
  tool,
  actions,
  title,
}: {
  frame: PageFrame;
  origin: string;
  outlined: ReviewItem | null;
  tool: Annotations;
  actions: SiteActions;
  title: string;
}) {
  const { project, site } = useStudio();
  const [found, setFound] = useState<Outlined["elements"]>([]);
  const [path = page] = page.split("#", 1);
  const item = pageAt(site.pages, page)?.item ?? undefined;
  const place: SitePlace = {
    ...{ view: "site", item, path, device, theme },
  };
  const wanted = outlined?.file ?? null;
  const tools = useFrameTools({
    ...{ tool, place },
    outlined: outlined && { label: outlined.name, elements: found },
  });
  // The component can come later than the page, or be behind a click.
  const [isLate, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (wanted === null) return;
    const timer = setTimeout(() => setLate(true), LOOK_MS);
    return () => clearTimeout(timer);
  }, [wanted, page]);
  return (
    <>
      <SiteFrame
        {...{ origin, theme, device, title, wanted, tools }}
        path={page}
        size={project.devices[device]}
        onMove={(move) => actions.move(move, `${device} ${theme}`)}
        onOutside={actions.outside}
        onFound={setFound}
      />
      {outlined && isLate && found.length === 0 && (
        <p className="notFound" role="status">
          {outlined.name} is not on this page now.
        </p>
      )}
    </>
  );
}

/** The panel of a page that is no item of the library. */
export function PageDetails({
  site,
  tool,
}: {
  site: SiteView;
  tool: Annotations;
}) {
  const { state, site: known } = useStudio();
  const [path] = site.pages;
  const page = pageAt(known.pages, path);
  const here = (state?.comments ?? []).filter(
    ({ place }) =>
      place?.view === "site" &&
      isSamePlace(place, { ...place, view: "site", path }),
  );
  return (
    <div className="scroll">
      <section className="about">
        <strong>{pageName(known.pages, path)}</strong>
        {page ? <code>{page.file}</code> : <code>{path}</code>}
      </section>
      <section className="section open">
        <p>
          This page is not an item of the library. A comment on it belongs to a
          component that you choose with Inspect.
        </p>
        {here.length > 0 && (
          <List tool={tool} comments={here} title="Comments on this page" />
        )}
      </section>
    </div>
  );
}

/** The pages that show an item, in its details. */
export function PagesOfItem({
  item,
  pages,
}: {
  item: ReviewItem;
  pages: readonly SitePage[];
}): ReactNode {
  const { links } = useStudio();
  if (pages.length === 0) return <p>No page of the site imports it.</p>;
  return (
    <ul className="pageList">
      {pages.map((page) => (
        <li key={page.route}>
          {page.path === null ? (
            <span
              title={`Add ${exampleLine(page)} to "review", "pages" in design-kit.json.`}
            >
              {page.name}
              <small>{page.route}, needs an example path</small>
            </span>
          ) : (
            <StudioLink href={links.site(page.path, item)}>
              {page.name}
              <small>{page.route}</small>
            </StudioLink>
          )}
        </li>
      ))}
    </ul>
  );
}
