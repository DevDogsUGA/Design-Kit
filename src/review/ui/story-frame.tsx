import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ColorScheme } from "../../theme/types";
import { crop, type Size } from "../arrange";
import {
  frameMessage,
  type FrameMessage,
  isLatePick,
  readMessage,
  storybookMessage,
  type StorybookRequest,
} from "../channel";
import type { CheckIssue } from "../contract";
import type {
  FrameReport,
  FrameRequest,
  ReviewRect,
  TrackedElement,
} from "../frame-messages";
import type { PropValue } from "../props";
import { useStudio } from "./context";
import { pressKey, turnWheel } from "./frame-input";
import { issuesOf } from "./reports";
import { cls } from "./ui";

/** Time for a loaded page to render its story before it is loaded again. */
const RETRY_MS = 8000;
const RETRIES = 4;
/** Time for the server to find an edit that the page has announced. */
const EDIT_MS = 2500;
const NO_ARGS = {};

/** Lets the reviewer point at the elements of a preview. */
export interface FrameTools {
  isInspecting: boolean;
  isPaused: boolean;
  tracked: readonly TrackedElement[];
  onReport: (
    report: FrameReport,
    frame: { ask: (request: FrameRequest) => void; focus: () => void },
  ) => void;
  /** Drawn above the page. `area` is the part of the page that shows. */
  layer: (area: ReviewRect) => ReactNode;
}

/** What a frame shows of a story with its original props. */
export interface Preview {
  storyId: string;
  /** The run of Storybook that the page came from. */
  run: number;
  /** `ItemReview.code` when the page opened. */
  code: string | null;
  /** False when Storybook shows an error, or nothing at all. */
  hasRendered: boolean;
  framePage?: number;
}

/** What Storybook found in a story with its original props. */
export interface StoryResult {
  storyId: string;
  /** The run of Storybook that the page came from. */
  run: number;
  /** `ItemReview.code` when the page opened. */
  code: string;
  issues: CheckIssue[];
  /** The Storybook has no accessibility addon. */
  isAxeMissing: boolean;
  framePage?: number;
}

/**
 * One iframe element. A page never gets new code for sure, because a hot update
 * can come late or not at all. So each code of the item has its own page, and
 * only that one says what the code shows.
 */
interface Page {
  number: number;
  src: string;
  code: string | null;
  /** The code changes with the size, so a page keeps the size it opened with. */
  device: Size;
}

/** A failed play function also shows as an error of the story. */
function addFailure(before: CheckIssue[], issue: CheckIssue): CheckIssue[] {
  const isKnown = before.some(
    ({ rule }) => rule === issue.rule || rule === "play",
  );
  return isKnown ? before : [...before, issue];
}

/**
 * One story in the Storybook that runs now. The pages of an older one leave the
 * studio, so nothing that they say counts, and they cannot load again.
 */
export function StoryFrame(
  props: Omit<ComponentProps<typeof StoryPages>, "run">,
) {
  const { run, isStarting } = useStudio().storybook;
  /** The box keeps its size, so the canvas does not move. */
  const [size, setSize] = useState<Size>(props.device);
  if (!isStarting)
    return (
      <StoryPages
        key={run}
        {...{ ...props, run }}
        onSize={(next) => {
          setSize(next);
          props.onSize?.(next);
        }}
      />
    );
  if (props.isHidden) return null;
  return (
    <div className="preview waiting" style={size}>
      <p>
        Storybook starts again, because this preview cannot show the last change
        without that. It then opens by itself.
      </p>
    </div>
  );
}

/**
 * One story in a page of the app's Storybook, at the real size of a device. The
 * address of an element is set once: a new `src` would add an entry to the
 * browser's history, so another story is sent as a message.
 */
function StoryPages({
  storybook,
  run,
  storyId,
  viewMode,
  theme,
  hasThemes,
  device,
  title,
  args,
  code,
  isHidden = false,
  tools,
  onPrepared,
  onSize,
  onShow,
  onResult,
  onStale,
}: {
  storybook: string;
  /** Always the one of these pages, also after Storybook started again. */
  run: number;
  storyId: string;
  viewMode: "story" | "docs";
  theme: ColorScheme;
  /** The app has two color schemes, so Storybook has a theme switcher. */
  hasThemes: boolean;
  device: Size;
  title: string;
  /** Props that the user changed. Null always shows the original ones. */
  args: Record<string, PropValue> | null;
  /** `ItemReview.code` now. Null for a design, which nobody approves. */
  code: string | null;
  /** Keeps the keyboard out of a frame that nobody sees. */
  isHidden?: boolean;
  tools?: FrameTools;
  onPrepared?: (message: FrameMessage & { kind: "prepared" }) => void;
  onSize?: (size: Size) => void;
  /** Null while the frame shows nothing current. */
  onShow?: (preview: Preview | null) => void;
  onResult: (result: StoryResult) => void;
  /** An edit came. What the page showed just before can be the old code. */
  onStale: () => void;
}) {
  const props = args ?? NO_ARGS;
  const frame = useRef<HTMLIFrameElement>(null);
  function addressNow(): string {
    const url = new URL("/iframe.html", storybook);
    url.searchParams.set("viewMode", viewMode);
    url.searchParams.set("id", storyId);
    if (hasThemes) url.searchParams.set("globals", `theme:${theme}`);
    return url.href;
  }
  /** Each page is a new element, so it adds no entry to the history. */
  const pageNow = (number: number): Page => ({
    ...{ number, src: addressNow(), code, device },
  });
  const [page, setPage] = useState(() => pageNow(0));
  /**
   * The page before this one. Its picture stays until the new page has rendered,
   * and nothing that it says counts.
   */
  const [last, setLast] = useState<(Page & { storyId: string }) | null>(null);
  const [hasStarted, setStarted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useRef(0);
  /** The element whose page has loaded. */
  const loaded = useRef<HTMLIFrameElement | null>(null);
  /** The story whose content `rect` describes. */
  const [content, setContent] = useState<{
    storyId: string;
    rect: ReviewRect;
  } | null>(null);
  const [rendered, setRendered] = useState<string | null>(null);
  /** Set when a render ends, and null from the start of the next one. */
  const [preview, setPreview] = useState<Preview | null>(null);
  const proofPage = useRef<number | undefined>(undefined);
  const pendingResult = useRef<StoryResult | null>(null);
  const shown = useRef(storyId);
  /** Props that were sent for each story, to reset those that are gone. */
  const sent = useRef(new Map<string, Set<string>>());
  /** Stories whose page showed other props since it opened them. */
  const edited = useRef(new Set<string>());
  /** What went wrong since the story started to render. */
  const failures = useRef<CheckIssue[]>([]);
  const skipsAxe = useRef(false);
  /** Null until Storybook says it. */
  const addon = useRef<{ isInstalled: boolean; isOff: boolean } | null>(null);
  /** Set after an edit, until another page opens. */
  const replacing = useRef(0);

  const post = (message: string | ReturnType<typeof frameMessage>) =>
    frame.current?.contentWindow?.postMessage(message, storybook);
  const ask = (request: StorybookRequest) => post(storybookMessage(request));
  const askFrame = (request: FrameRequest) => post(frameMessage(request));

  function sendArgs() {
    const before = sent.current.get(storyId) ?? new Set();
    const gone = [...before].filter((name) => !Object.hasOwn(props, name));
    if (gone.length > 0)
      ask({ type: "resetStoryArgs", storyId, argNames: gone });
    const names = Object.keys(props);
    if (names.length > 0) {
      ask({ type: "updateStoryArgs", storyId, updatedArgs: props });
      edited.current.add(storyId);
    }
    sent.current.set(storyId, new Set(names));
  }
  function showStory() {
    shown.current = storyId;
    begin();
    // It opens with the props that it has now.
    edited.current.delete(storyId);
    ask({ type: "setCurrentStory", storyId, viewMode });
  }
  function begin() {
    failures.current = [];
    pendingResult.current = null;
    setPreview(null);
  }
  /** What the page shows says nothing about the code now. */
  const isStale = () => page.code !== code || replacing.current !== 0;
  const isEdited = () =>
    edited.current.has(storyId) || Object.keys(props).length > 0;
  /** Axe and the play function did not see the original props after an edit. */
  function finish(report: CheckIssue[] | null) {
    if (code === null || isEdited() || isStale()) return;
    const isAxeMissing = addon.current?.isInstalled === false;
    const issues = issuesOf({
      ...{ report, failures: failures.current, isDocs: viewMode === "docs" },
      isAxeOff: skipsAxe.current || addon.current?.isOff === true,
      isAxeInstalled: !isAxeMissing,
    });
    const result = { storyId, run, code, issues, isAxeMissing };
    if (proofPage.current === undefined) pendingResult.current = result;
    else onResult({ ...result, framePage: proofPage.current });
  }
  function markRendered() {
    clearTimeout(retry.current);
    setLast(null);
    setRendered(storyId);
    setAttempt(0);
    if (!isEdited() && !isStale())
      setPreview({
        ...{ storyId, run },
        code,
        framePage: proofPage.current,
        // A story whose play function failed is still on the page.
        hasRendered: failures.current.every(({ rule }) => rule !== "error"),
      });
    askFrame({ type: "watch-content" });
  }

  /** Each page needs them again. */
  function askTools() {
    if (!tools) return;
    askFrame({ type: "inspect", active: tools.isInspecting });
    askFrame({ type: "pause", active: tools.isPaused });
    askFrame({ type: "track", pins: tools.tracked });
  }

  function receive(event: MessageEvent) {
    const node = frame.current;
    if (!node || event.source !== node.contentWindow) return;
    if (event.origin !== storybook) return;
    const message = readMessage(event.data);
    switch (message?.kind) {
      case "started":
        setStarted(true);
        if (shown.current !== storyId) showStory();
        break;
      case "prepared":
        // The page works, so a slow story needs time and not another load.
        clearTimeout(retry.current);
        if (message.storyId !== storyId) break;
        skipsAxe.current = message.skipsAxe;
        onPrepared?.(message);
        sendArgs();
        break;
      case "axe":
        addon.current = message;
        break;
      case "loading":
        if (message.storyId === storyId) begin();
        break;
      case "rendered":
        if (message.storyId !== null && message.storyId !== storyId) break;
        markRendered();
        // A docs page runs no play function and no axe.
        if (viewMode === "docs") finish(null);
        break;
      case "failed":
        // Storybook does not say which story, and only one is on the page.
        failures.current = addFailure(failures.current, message.issue);
        markRendered();
        if (message.isLast || viewMode === "docs") finish(null);
        break;
      case "aborted":
        if (message.storyId === storyId) ask({ type: "forceRemount", storyId });
        break;
      case "updated":
        if (code === null || isStale()) break;
        onStale();
        setPreview(null);
        // A new code opens a new page before that.
        replacing.current = window.setTimeout(() => again.current(), EDIT_MS);
        break;
      case "finished":
        if (viewMode === "story" && message.storyId === storyId)
          finish(message.issues);
        break;
      case "proof-page":
        proofPage.current = message.page;
        setPreview(
          (before) => before && { ...before, framePage: message.page },
        );
        if (pendingResult.current && !isEdited() && !isStale()) {
          onResult({ ...pendingResult.current, framePage: message.page });
          pendingResult.current = null;
        }
        break;
      case "ready":
        askTools();
        if (rendered === storyId) askFrame({ type: "watch-content" });
        break;
      case "report":
        if (isLatePick(message.report, { wanted: storyId, rendered })) break;
        tools?.onReport(message.report, {
          ask: askFrame,
          focus: () => node.focus(),
        });
        break;
      case "content":
        if (rendered === storyId) setContent({ storyId, rect: message.rect });
        break;
      case "key":
        pressKey(message.key);
        break;
      case "wheel":
        turnWheel(node, message);
        break;
    }
  }
  const latest = useRef(receive);
  useLayoutEffect(() => {
    latest.current = receive;
  });
  useEffect(() => {
    const listen = (event: MessageEvent) => latest.current(event);
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  function openAgain() {
    clearTimeout(retry.current);
    clearTimeout(replacing.current);
    replacing.current = 0;
    sent.current.clear();
    edited.current.clear();
    proofPage.current = undefined;
    begin();
    // Storybook reloads its page when another story interrupts a render. A page
    // that opened at the first story again would be interrupted again.
    shown.current = storyId;
    setStarted(false);
    setRendered(null);
    // Nobody looks at a hidden frame.
    if (rendered !== null && !isHidden) setLast({ ...page, storyId: rendered });
    setPage(pageNow(page.number + 1));
  }
  const again = useRef(openAgain);
  useLayoutEffect(() => {
    again.current = openAgain;
  });
  function handleLoad() {
    clearTimeout(retry.current);
    // Vite reloads a page after an edit to Storybook's config, and a story can
    // open another page. The new page has another referrer, so neither its
    // script nor Storybook would find the studio.
    if (loaded.current === frame.current) {
      openAgain();
      return;
    }
    loaded.current = frame.current;
    // On a first start Vite can replace its files while the page loads them. The
    // page then stays empty, and Storybook sends no message about it.
    if (rendered !== null || attempt >= RETRIES) return;
    retry.current = window.setTimeout(() => {
      setAttempt(attempt + 1);
      openAgain();
    }, RETRY_MS);
  }
  useEffect(
    () => () => {
      clearTimeout(retry.current);
      clearTimeout(replacing.current);
    },
    [],
  );

  useEffect(() => {
    if (page.code === code) return;
    setAttempt(0);
    openAgain();
  });
  useEffect(() => {
    if (hasStarted && shown.current !== storyId) showStory();
  });
  const isOriginal = args === null;
  useEffect(() => {
    // A reset leaves what the story did with the other props.
    if (isOriginal && edited.current.size > 0) openAgain();
  }, [isOriginal]);
  const values = JSON.stringify(props);
  const firstValues = useRef(values);
  useEffect(() => {
    // Before the story renders, "prepared" sends them.
    if (rendered !== storyId || values === firstValues.current) return;
    firstValues.current = values;
    sendArgs();
  });

  const wanted = JSON.stringify([
    ...[tools?.isInspecting, tools?.isPaused, tools?.tracked],
  ]);
  const toolsNow = useRef(askTools);
  useLayoutEffect(() => {
    toolsNow.current = askTools;
  });
  // Before the page is ready, "ready" sends them.
  useEffect(() => toolsNow.current(), [wanted]);

  const isOn = rendered === storyId;
  const hasGivenUp = !isOn && attempt >= RETRIES;
  const old = last?.storyId === storyId && !hasGivenUp ? last : null;
  // Hot updates are enough for a design, so its page also takes a new size.
  const sizeOf = (one: Page) => (code === null ? device : one.device);
  const area = crop(content?.rect ?? null, sizeOf(old ?? page));
  const { width, height } = area;
  useLayoutEffect(() => onSize?.({ width, height }), [width, height]);
  useLayoutEffect(() => {
    if (preview?.storyId === storyId && preview.code === code)
      onShow?.(preview);
    else if (hasGivenUp && page.code === code)
      onShow?.({ storyId, run, code, hasRendered: false });
    return () => onShow?.(null);
  }, [preview, storyId, page, code, hasGivenUp]);
  const shownPage = (
    <div
      className="preview"
      style={{ width, height }}
      data-loading={isOn || hasGivenUp ? undefined : ""}
    >
      {/* The old one comes first, so React never moves an element. A page would
          load again. */}
      {[...(old ? [old] : []), page].map((one) => (
        <iframe
          key={one.number}
          ref={one === page ? frame : undefined}
          onLoad={one === page ? handleLoad : undefined}
          src={one.src}
          title={title}
          className={cls(one !== page && "old", one.number > 0 && "again")}
          inert={one !== page}
          aria-hidden={one !== page || undefined}
          tabIndex={isHidden ? -1 : undefined}
          // Without "allow-top-navigation", no link in a story replaces the studio.
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          allow="clipboard-read; clipboard-write; fullscreen"
          // Storybook sends its messages to the origin of the referrer.
          referrerPolicy="origin"
          style={{
            ...sizeOf(one),
            transform: `translate(${-area.x}px, ${-area.y}px)`,
            // `prefers-color-scheme` in the story follows this. Without it, the
            // story would follow the theme of the studio.
            colorScheme: theme,
          }}
        />
      ))}
    </div>
  );
  if (!tools) return shownPage;
  return (
    <div className="previewBox">
      {shownPage}
      {isOn && tools.layer(area)}
    </div>
  );
}
