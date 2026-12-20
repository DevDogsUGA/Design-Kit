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
 */
export function createAgentationDecorator(
  options: AgentationDecoratorOptions = {},
): (Story: ComponentType, context?: { viewMode?: string }) => ReactElement {
  const {
    isDev = isInteractiveDevMode(),
    loadAgentation = importAgentation,
    ...toolbarProps
  } = options;

  return (Story, context) =>
    isDev && context?.viewMode === "story" && !isInsidePrototypeCanvas() ? (
      <AgentationFrame load={loadAgentation} toolbarProps={toolbarProps}>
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

function AgentationFrame({
  load,
  toolbarProps,
  children,
}: {
  load: LoadAgentation;
  toolbarProps: Record<string, unknown>;
  children: ReactElement;
}): ReactElement {
  const [Agentation, setAgentation] = useState<AgentationComponent | null>(
    null,
  );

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

  // Agentation reports component names only when React rendered `#root`, `#app`,
  // `#__next`, or a child of the body. Storybook renders none of them.
  return (
    <div id="app">
      {children}
      {Agentation ? <Agentation {...toolbarProps} /> : null}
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
 * removes the import and keeps Agentation out of production bundles.
 */
function importAgentation(): ReturnType<LoadAgentation> {
  return (import.meta as { env?: { DEV?: boolean } }).env?.DEV === false
    ? Promise.resolve(null)
    : // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore The optional peer dependency may be missing.
      (import("agentation") as ReturnType<LoadAgentation>);
}
