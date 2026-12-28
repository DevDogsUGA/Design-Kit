/**
 * Adds the Agentation feedback toolbar to stories while Storybook runs in dev
 * mode. `agentation` is an optional peer, so this file loads it at run time and
 * never names its types.
 */
import {
  type ComponentType,
  type ReactElement,
  useEffect,
  useState,
} from "react";

type AgentationComponent = ComponentType<Record<string, unknown>>;

type LoadAgentation = () => Promise<{
  Agentation?: AgentationComponent;
} | null>;

export interface AgentationDecoratorOptions {
  /** URL of the Agentation server. Without it, notes stay in localStorage. */
  endpoint?: string;
  /** Format of the Copy button, such as "markdown", "source", or "classes". */
  copyFormat?: string;
  /** Agentation's default: true. False stops Copy from using the clipboard. */
  copyToClipboard?: boolean;
  /** Receives the Markdown and the notes when a person sends them. */
  onSubmit?: (output: string, annotations: unknown[]) => void;
  /** Default: Vite's `import.meta.env.DEV`. False renders only the story. */
  isDev?: boolean;
  /** Replaces `import("agentation")`, for tests. */
  loadAgentation?: LoadAgentation;
}

/**
 * Returns a decorator that renders the toolbar next to the story. It renders
 * the story alone on a docs page, in a production build, and when `agentation`
 * is not installed.
 *
 * @deprecated Use the review studio, which `design-kit review` starts. This
 * decorator works in 0.5.x.
 */
export function createAgentationDecorator(
  options: AgentationDecoratorOptions = {},
): (
  Story: ComponentType,
  context?: { viewMode?: string; id?: string },
) => ReactElement {
  const {
    isDev = isInteractiveDevMode(),
    loadAgentation = importAgentation,
    ...toolbarProps
  } = options;

  return (Story, context) =>
    isDev &&
    context?.viewMode === "story" &&
    !isInsidePrototypeCanvas() &&
    !isInsideReviewStudio() ? (
      <AgentationFrame
        load={loadAgentation}
        storyId={context.id ?? storyIdFromUrl()}
        toolbarProps={toolbarProps}
      >
        <Story />
      </AgentationFrame>
    ) : (
      <Story />
    );
}

function isInteractiveDevMode(): boolean {
  const env = (import.meta as { env?: { DEV?: boolean; MODE?: string } }).env;
  return (
    Boolean(env?.DEV) &&
    env?.MODE !== "test" &&
    !("__vitest_browser__" in globalThis) &&
    !("__vitest_worker__" in globalThis)
  );
}

/** Avoids mounting a second toolbar when a story renders inside PrototypeCanvas. */
function isInsidePrototypeCanvas(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.parent !== window &&
      window.parent.document.querySelector("[data-dk-prototype-canvas]") !==
        null
    );
  } catch {
    return false;
  }
}

/** review-frame.ts sets this in a preview of `design-kit review`. */
function isInsideReviewStudio(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement?.dataset?.designKitReview !== undefined
  );
}

function storyIdFromUrl(): string {
  return typeof window === "undefined"
    ? ""
    : (new URLSearchParams(window.location.search).get("id") ?? "");
}

/**
 * The localStorage keys in which `agentation@3.1.2` keeps the state of a page,
 * without the pathname that ends each one. The second item names the copy that
 * belongs to one story. The session counts, because Agentation adds the pins of
 * a stored server session to the page.
 */
const PAGE_KEYS = [
  ["feedback-annotations-", ""],
  ["agentation-design-", ":design"],
  ["agentation-rearrange-", ":rearrange"],
  ["agentation-wireframe-", ":wireframe"],
  ["agentation-session-", ":session"],
] as const;

const activeStoryKey = (pathname: string) =>
  `design-kit:agentation-active:${pathname}`;

/** Copies one item, or removes the target if the source has no value. */
function copyItem(from: string, to: string): void {
  try {
    const value = localStorage.getItem(from);
    if (value === null) localStorage.removeItem(to);
    else localStorage.setItem(to, value);
  } catch {
    // The browser blocks storage or has no space left.
  }
}

function readActiveStory(pathname: string): string | null {
  try {
    return localStorage.getItem(activeStoryKey(pathname));
  } catch {
    return null;
  }
}

function copyPageState(
  pathname: string,
  storyId: string,
  direction: "save" | "load",
): void {
  for (const [prefix, suffix] of PAGE_KEYS) {
    const page = `${prefix}${pathname}`;
    const story = `design-kit:agentation-story:${pathname}:${storyId}${suffix}`;
    if (direction === "save") copyItem(page, story);
    else copyItem(story, page);
  }
}

/**
 * Agentation stores pins by pathname, and Storybook serves every story from
 * `/iframe.html`. This gives the page's keys to one story and returns a function
 * that saves them when the story unmounts.
 */
function activateStoryStorage(storyId: string): () => void {
  const { pathname } = window.location;
  // A page load skips the cleanup of the last story, so save its state here.
  // After a reload of the same story, this keeps the pins added since the save.
  const previousId = readActiveStory(pathname);
  if (previousId !== null) copyPageState(pathname, previousId, "save");
  copyPageState(pathname, storyId, "load");
  try {
    localStorage.setItem(activeStoryKey(pathname), storyId);
  } catch {
    // The browser blocks storage or has no space left.
  }
  return () => {
    // The next story may own the keys by now.
    if (readActiveStory(pathname) === storyId) {
      copyPageState(pathname, storyId, "save");
    }
  };
}

function AgentationFrame({
  load,
  storyId,
  toolbarProps,
  children,
}: {
  load: LoadAgentation;
  storyId: string;
  toolbarProps: Record<string, unknown>;
  children: ReactElement;
}): ReactElement {
  const [Agentation, setAgentation] = useState<AgentationComponent | null>(
    null,
  );
  const [readyStoryId, setReadyStoryId] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    void loadComponent(load).then((component) => {
      // React calls a function that it gets as state, so wrap the component.
      if (isMounted && component) setAgentation(() => component);
    });
    return () => {
      isMounted = false;
    };
  }, [load]);

  // Agentation reads its keys when it mounts, so it waits for this effect.
  useEffect(() => {
    if (!Agentation) return;
    const deactivate = activateStoryStorage(storyId);
    setReadyStoryId(storyId);
    return deactivate;
  }, [Agentation, storyId]);

  // Agentation reports component names only when React rendered `#root`, `#app`,
  // `#__next`, or a child of the body. Storybook renders none of them.
  return (
    <div id="app">
      {children}
      {Agentation && readyStoryId === storyId ? (
        <Agentation key={storyId} {...toolbarProps} />
      ) : null}
    </div>
  );
}

/** Returns null when the package is missing or has no `Agentation` export. */
async function loadComponent(
  load: LoadAgentation,
): Promise<AgentationComponent | null> {
  try {
    return (await load())?.Agentation ?? null;
  } catch {
    return null;
  }
}

/**
 * Vite replaces `import.meta.env.DEV` with `false` in production builds, which
 * removes the import and keeps Agentation out of production bundles. Chaining
 * `.catch(() => null)` directly on `import()` tells esbuild (which Storybook
 * uses to bundle `.storybook/main.ts`) that the optional peer may be absent.
 */
function importAgentation(): ReturnType<LoadAgentation> {
  return (import.meta as { env?: { DEV?: boolean } }).env?.DEV === false
    ? Promise.resolve(null)
    : // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore The optional peer dependency may be missing.
      (import("agentation").catch(() => null) as ReturnType<LoadAgentation>);
}
