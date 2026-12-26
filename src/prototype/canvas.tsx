import {
  type ComponentType,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import {
  assertUniqueIds,
  countPins,
  createPrototypeBatch,
  frameIdFor,
} from "./batch";
import {
  type AgentationModule,
  DEFAULT_PROTOTYPE_VIEWPORTS,
  DEFAULT_PROTOTYPE_ZOOMS,
  type PrototypeAnnotation,
  type PrototypeBatchReport,
  type PrototypeCanvasProps,
  type PrototypeVariant,
  type PrototypeViewport,
} from "./types";

type AgentationComponent = ComponentType<Record<string, unknown>>;

const DEFAULT_FRAME_HEIGHT = 800;

function isInteractiveDevMode(): boolean {
  const env = (import.meta as { env?: { DEV?: boolean; MODE?: string } }).env;
  return (
    Boolean(env?.DEV) &&
    env?.MODE !== "test" &&
    !("__vitest_browser__" in globalThis) &&
    !("__vitest_worker__" in globalThis)
  );
}

/**
 * Vite replaces `import.meta.env.DEV` with `false` in a production build, which
 * removes the import and keeps Agentation out of the output. The specifier must
 * stay a literal, because a bundler cannot resolve a variable. Chaining
 * `.catch(() => null)` tells esbuild that the optional peer may be absent.
 */
const importAgentation = (): Promise<unknown> =>
  (import.meta as { env?: { DEV?: boolean } }).env?.DEV === false
    ? Promise.resolve(null)
    : // `@ts-expect-error` would fail wherever the optional peer is installed.
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore The optional peer dependency may be missing.
      import("agentation").catch(() => null);

/** Resolves to null if the package is missing or has no `Agentation` export. */
export async function resolveAgentation(
  load: () => Promise<unknown> = importAgentation,
): Promise<AgentationComponent | null> {
  try {
    const module = (await load()) as AgentationModule | null;
    return module?.Agentation ?? null;
  } catch {
    return null;
  }
}

/** Resolves to false if the browser has no clipboard or denies access to it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a batch to `onBatchSubmit`, then copies it. Rejects if the callback
 * fails, or if the copy fails without a callback, so Agentation keeps the pins.
 */
async function deliverBatch(
  report: PrototypeBatchReport,
  markdown: string,
  {
    onBatchSubmit,
    copyBatchToClipboard,
    setStatus,
  }: Pick<PrototypeCanvasProps, "onBatchSubmit" | "copyBatchToClipboard"> & {
    setStatus: (status: string) => void;
  },
): Promise<void> {
  const batch = `batch of ${countPins(report.totalAnnotations)}`;
  if (onBatchSubmit) {
    try {
      await onBatchSubmit(report, markdown);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Could not send batch: ${message}`);
      throw error;
    }
  }
  if (!copyBatchToClipboard) {
    // Without a callback, only the webhook in Agentation's settings can send it.
    setStatus(onBatchSubmit ? `Sent a ${batch}` : `Created a ${batch}`);
  } else if (await copyText(markdown)) {
    setStatus(
      onBatchSubmit ? `Sent and copied a ${batch}` : `Copied a ${batch}`,
    );
  } else if (onBatchSubmit) {
    setStatus(`Sent a ${batch}, but could not copy it`);
  } else {
    const message = `Could not copy ${batch} to clipboard`;
    setStatus(message);
    throw new Error(message);
  }
}

const isValidZoom = (zoom: number) => Number.isFinite(zoom) && zoom > 0;

/**
 * Shows prototype variants side by side, each in its own `<iframe>`. In
 * development it mounts one Agentation toolbar that can annotate every frame,
 * and it turns each sent batch into a report grouped by variant and viewport.
 *
 * @deprecated Use the review studio, which `design-kit review` starts. Write one
 * story for each variant and list the designs in design-review.json. This
 * component works in 0.5.x.
 */
export function PrototypeCanvas({
  variants,
  viewports = DEFAULT_PROTOTYPE_VIEWPORTS,
  initialViewportIds,
  initialVariantIds,
  zoomLevels = DEFAULT_PROTOTYPE_ZOOMS,
  initialZoom = 1,
  title = "Prototype comparison",
  annotations = true,
  isDev = isInteractiveDevMode(),
  onBatchSubmit,
  copyBatchToClipboard = true,
  loadAgentation,
}: PrototypeCanvasProps): ReactElement {
  assertUniqueIds("variant", variants);
  assertUniqueIds("viewport", viewports);
  // Hidden ids, so a variant that hot reload adds later is shown.
  const [hiddenVariants, setHiddenVariants] = useState(() =>
    idsExcept(variants, initialVariantIds),
  );
  const [hiddenViewports, setHiddenViewports] = useState(() =>
    idsExcept(viewports, initialViewportIds),
  );
  const firstZoom = isValidZoom(initialZoom) ? initialZoom : 1;
  const [zoom, setZoom] = useState(firstZoom);
  // Undefined while the package loads, null when it did not load.
  const [loaded, setLoaded] = useState<{
    Agentation: AgentationComponent | null;
  }>();
  const [lastMarkdown, setLastMarkdown] = useState<string>();
  const [status, setStatus] = useState("");

  const canAnnotate = annotations && isDev;
  useEffect(() => {
    if (!canAnnotate) return;
    let active = true;
    void resolveAgentation(loadAgentation).then((Agentation) => {
      if (active) setLoaded({ Agentation });
    });
    return () => {
      active = false;
    };
    // `loadAgentation` is left out. A new inline function on each render must
    // not reload the package and drop the toolbar's unsent pins.
  }, [canAnnotate]);

  // Agentation moves its pins on scroll, and not when a frame changes place.
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.dispatchEvent(new Event("scroll"));
  }, [zoom, hiddenVariants, hiddenViewports]);

  const shownVariants = variants.filter(
    ({ id }) => !hiddenVariants.includes(id),
  );
  const shownViewports = viewports.filter(
    ({ id }) => !hiddenViewports.includes(id),
  );

  const validZooms = zoomLevels.filter(isValidZoom);
  // Hot reload can drop the current level from the props, so add it too.
  const shownZooms = [
    ...new Set([
      ...(validZooms.length > 0 ? validZooms : DEFAULT_PROTOTYPE_ZOOMS),
      firstZoom,
      zoom,
    ]),
  ].sort((a, b) => a - b);

  const submitBatch = async (
    output: string,
    submitted: PrototypeAnnotation[],
  ) => {
    // Every variant and viewport, because a pinned frame may be hidden now.
    const { report, markdown } = createPrototypeBatch({
      output,
      annotations: submitted,
      variants,
      viewports,
    });
    setLastMarkdown(markdown);
    // Remove the status of the last batch while this one is on its way.
    setStatus("");
    await deliverBatch(report, markdown, {
      onBatchSubmit,
      copyBatchToClipboard,
      setStatus,
    });
  };

  const Agentation = canAnnotate ? loaded?.Agentation : undefined;

  return (
    // Agentation looks for React on `#root` and `#app` before it reports
    // component names. Those elements must come from React, and the mount node of
    // the app does not.
    <div id="app" data-dk-prototype-canvas="" style={styles.workspace}>
      {/* Agentation ignores clicks inside this attribute, so the controls keep
          working while it is active. */}
      <header data-feedback-toolbar="" style={styles.toolbar}>
        <h1 style={styles.title}>{title}</h1>
        <ChipGroup label="Variants">
          {variants.map(({ id, label }) => (
            <Chip
              key={id}
              pressed={!hiddenVariants.includes(id)}
              onClick={() => setHiddenVariants((ids) => toggle(ids, id))}
            >
              {label}
            </Chip>
          ))}
        </ChipGroup>
        <ChipGroup label="Viewports">
          {viewports.map(({ id, label, width }) => (
            <Chip
              key={id}
              pressed={!hiddenViewports.includes(id)}
              onClick={() => setHiddenViewports((ids) => toggle(ids, id))}
            >
              {`${label} ${width}`}
            </Chip>
          ))}
        </ChipGroup>
        <ChipGroup label="Zoom">
          {shownZooms.map((level) => (
            <Chip
              key={level}
              pressed={level === zoom}
              onClick={() => setZoom(level)}
            >
              {`${Math.round(level * 100)}%`}
            </Chip>
          ))}
        </ChipGroup>
        {lastMarkdown !== undefined && (
          <Chip
            onClick={async () =>
              setStatus(
                (await copyText(lastMarkdown))
                  ? "Copied the last batch"
                  : "Could not copy the last batch",
              )
            }
          >
            Copy last batch
          </Chip>
        )}
        <span role="status" style={styles.note}>
          {status}
        </span>
        {canAnnotate && loaded?.Agentation === null && (
          <span style={styles.note}>
            Annotations are off because the <code>agentation</code> package did
            not load.
          </span>
        )}
      </header>

      {shownVariants.length === 0 || shownViewports.length === 0 ? (
        <p style={styles.empty}>
          {variants.length === 0
            ? "This canvas has no variants."
            : "Select at least one variant and one viewport."}
        </p>
      ) : (
        // The strip scrolls here and not in the window. Agentation misplaces
        // pins after the window scrolls sideways.
        <div style={styles.scroller}>
          <div style={styles.strip}>
            {shownVariants.flatMap((variant) =>
              shownViewports.map((viewport) => {
                const frameId = frameIdFor(variant.id, viewport.id);
                return (
                  <Frame
                    // A new `src` gets a new element, so its history and its
                    // scroll position start over.
                    key={`${frameId}:${variant.src}`}
                    frameId={frameId}
                    variant={variant}
                    viewport={viewport}
                    zoom={zoom}
                  />
                );
              }),
            )}
          </div>
        </div>
      )}

      {Agentation && <Agentation onSubmit={submitBatch} />}
    </div>
  );
}

function Frame({
  frameId,
  variant,
  viewport,
  zoom,
}: {
  frameId: string;
  variant: PrototypeVariant;
  viewport: PrototypeViewport;
  zoom: number;
}): ReactElement {
  const { width, height = DEFAULT_FRAME_HEIGHT } = viewport;
  return (
    <section style={{ ...styles.frame, width: width * zoom }}>
      <header style={styles.frameHeader}>
        <h2 style={styles.frameTitle}>
          {`${variant.label} · ${viewport.label} ${width}px`}
        </h2>
        {variant.summary && <p style={styles.summary}>{variant.summary}</p>}
        {variant.axes && (
          <ul style={styles.axes}>
            {Object.entries(variant.axes).map(([axis, value]) => (
              <li key={axis} style={styles.axis}>
                {`${axis}: ${value}`}
              </li>
            ))}
          </ul>
        )}
      </header>
      {/* A transform does not change layout size, so this box reserves it. */}
      <div
        style={{
          ...styles.frameBox,
          width: width * zoom,
          height: height * zoom,
        }}
      >
        <div
          style={{
            width,
            height,
            transform: `scale(${zoom})`,
            transformOrigin: "top left",
          }}
        >
          <iframe
            id={frameId}
            key={`${frameId}:${variant.src}`}
            title={`${variant.label} (${viewport.label})`}
            src={variant.src}
            width={width}
            height={height}
            style={styles.iframe}
          />
        </div>
      </div>
    </section>
  );
}

function ChipGroup({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): ReactElement {
  return (
    <div role="group" aria-label={label} style={styles.chipGroup}>
      <span aria-hidden="true" style={styles.chipLabel}>
        {label}
      </span>
      {children}
    </div>
  );
}

function Chip({
  pressed,
  onClick,
  children,
}: {
  /** Leave out for a button that has no on and off state. */
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}): ReactElement {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      style={pressed ? styles.chipPressed : styles.chip}
    >
      {children}
    </button>
  );
}

/** The ids that `shown` leaves out. Without `shown`, none. */
function idsExcept(
  items: readonly { id: string }[],
  shown: readonly string[] | undefined,
): string[] {
  if (!shown) return [];
  return items.map(({ id }) => id).filter((id) => !shown.includes(id));
}

function toggle(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}

const MONOSPACE = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const BORDER = "1px solid #2e2e33";
const MUTED = "#a1a1aa";

const chip: CSSProperties = {
  margin: 0,
  padding: "4px 10px",
  border: BORDER,
  borderRadius: 6,
  background: "transparent",
  color: MUTED,
  font: `12px/1.4 ${MONOSPACE}`,
  cursor: "pointer",
};

const styles = {
  workspace: {
    boxSizing: "border-box",
    minHeight: "100vh",
    background: "#141416",
    color: "#f4f4f5",
    colorScheme: "dark",
    font: "14px/1.5 system-ui, sans-serif",
  },
  toolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "10px 20px",
    padding: "12px 20px",
    borderBottom: BORDER,
  },
  title: {
    margin: 0,
    color: "inherit",
    font: "600 14px/1.5 system-ui, sans-serif",
  },
  chipGroup: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  chipLabel: { marginRight: 2, color: MUTED, fontSize: 12 },
  chip,
  chipPressed: {
    ...chip,
    border: "1px solid #71717a",
    background: "#2e2e33",
    color: "#f4f4f5",
  },
  note: { color: MUTED, fontSize: 12 },
  empty: { margin: 0, padding: "48px 20px", color: MUTED },
  scroller: { width: "100%", overflowX: "auto", overflowY: "visible" },
  strip: {
    boxSizing: "border-box",
    display: "grid",
    gridAutoFlow: "column",
    gridTemplateRows: "auto auto",
    columnGap: 24,
    width: "max-content",
    padding: 20,
  },
  // Shared rows line up the tops of the frames when the headers differ in height.
  frame: {
    display: "grid",
    gridRow: "span 2",
    gridTemplateRows: "subgrid",
  },
  frameHeader: { marginBottom: 10 },
  frameTitle: {
    margin: 0,
    color: "inherit",
    font: `600 12px/1.5 ${MONOSPACE}`,
  },
  summary: { margin: "2px 0 0", color: MUTED, fontSize: 12 },
  axes: {
    display: "flex",
    flexWrap: "wrap",
    gap: 4,
    margin: "6px 0 0",
    padding: 0,
    listStyle: "none",
  },
  axis: {
    padding: "1px 6px",
    border: BORDER,
    borderRadius: 4,
    color: MUTED,
    font: `11px/1.5 ${MONOSPACE}`,
  },
  frameBox: { overflow: "hidden", boxShadow: "0 0 0 1px #2e2e33" },
  // Without `colorScheme`, the dark workspace would make a page that sets no
  // background look dark.
  iframe: {
    display: "block",
    border: 0,
    background: "#fff",
    colorScheme: "light",
  },
} satisfies Record<string, CSSProperties>;
