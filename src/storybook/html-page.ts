/**
 * Shows a page that a server sends as HTML inside a story. This file loads no
 * React. The markup is in the page of the preview and not in a frame, so
 * comments, Inspect and the accessibility checks work on it.
 */
export interface HtmlPageSource {
  /** Markup of the body. */
  html: string;
  css?: string;
  /** Text of a classic script. It runs after the markup is in the page. */
  script?: string;
  /** Names that the script finds before the global ones, such as `fetch`. */
  globals?: Record<string, unknown>;
}

interface MountedPage {
  /** False for a root that the story puts into the document later. */
  wasInDocument: boolean;
  unmount: () => void;
}
const mounted = new Map<HTMLElement, MountedPage>();

/**
 * Puts the page into `root` and runs its script. Returns a function that takes
 * everything back: the markup, the styles, the timers and the listeners. A second
 * call with the same root first takes the page of the first call back.
 *
 * No form is sent, and no link leaves the preview.
 */
export function mountHtmlPage(
  root: HTMLElement,
  { html, css, script, globals = {} }: HtmlPageSource,
): () => void {
  // Storybook can drop the root of a story without a call of `unmount`.
  for (const [other, { wasInDocument, unmount }] of mounted)
    if (other === root || (wasInDocument && !other.isConnected)) unmount();
  if (script !== undefined && !root.isConnected)
    throw new Error(
      "mountHtmlPage needs a root that is already in the document, because the script of the page looks for its elements there. Append the root first.",
    );

  const undo: (() => void)[] = [];
  const unmount = () => {
    if (mounted.get(root)?.unmount !== unmount) return;
    mounted.delete(root);
    for (const step of undo.reverse()) step();
    root.replaceChildren();
  };
  mounted.set(root, { wasInDocument: root.isConnected, unmount });

  try {
    if (css !== undefined) undo.push(addStyles(css));
    root.innerHTML = html;
    undo.push(keepForms(root), keepLinks(root));
    if (script !== undefined) {
      const timers = createTimers(() => {
        if (!root.isConnected) unmount();
        return root.isConnected;
      });
      undo.push(timers.stop);
      undo.push(runScript(script, { ...timers.functions, ...globals }));
    }
  } catch (error) {
    unmount();
    throw error;
  }
  return unmount;
}

function addStyles(css: string): () => void {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  return () => style.remove();
}

/** `form.submit()` fires no event, so its function has to change. */
const forms = new Set<HTMLElement>();
let restoreSubmit = () => {};

function keepForms(root: HTMLElement): () => void {
  const onSubmit = (event: SubmitEvent) => {
    const { target, submitter } = event;
    if (target instanceof HTMLFormElement && !isDialogForm(target, submitter))
      event.preventDefault();
  };
  // In the capture phase, no listener of the page can stop the event first.
  root.addEventListener("submit", onSubmit, true);

  if (forms.size === 0) {
    const { prototype } = HTMLFormElement;
    const { submit } = prototype;
    prototype.submit = function (this: HTMLFormElement) {
      const isKept = [...forms].some((one) => one.contains(this));
      if (!isKept || isDialogForm(this, null)) submit.call(this);
    };
    restoreSubmit = () => {
      prototype.submit = submit;
    };
  }
  forms.add(root);
  return () => {
    root.removeEventListener("submit", onSubmit, true);
    forms.delete(root);
    if (forms.size === 0) restoreSubmit();
  };
}

/** Such a form only closes its dialog. The browser sends nothing. */
function isDialogForm(
  form: HTMLFormElement,
  submitter: HTMLElement | null,
): boolean {
  const method =
    submitter?.getAttribute("formmethod") ?? form.getAttribute("method");
  return method?.trim().toLowerCase() === "dialog";
}

function keepLinks(root: HTMLElement): () => void {
  const onClick = (event: MouseEvent) => {
    const link = event
      .composedPath()
      .find(
        (node): node is Element =>
          node instanceof Element && node.matches("a, area"),
      );
    const address =
      link?.getAttribute("href") ?? link?.getAttribute("xlink:href");
    if (!link || address === null || address === undefined) return;
    const opensOther =
      event.type === "auxclick" ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey;
    // The preview of Storybook has `<base target="_parent">`, which would load
    // the preview in place of the studio, also for a place in the same page.
    if (address.trim().startsWith("#") && !opensOther)
      link.setAttribute("target", "_self");
    else event.preventDefault();
  };
  const { pathname, search, hash } = location;
  root.addEventListener("click", onClick, true);
  root.addEventListener("auxclick", onClick, true);
  return () => {
    root.removeEventListener("click", onClick, true);
    root.removeEventListener("auxclick", onClick, true);
    if (location.hash !== hash)
      history.replaceState(history.state, "", `${pathname}${search}${hash}`);
  };
}

interface Timers {
  functions: Record<string, unknown>;
  stop: () => void;
}

/** Timers that run only while `isShown` returns true, and that `stop` ends. */
function createTimers(isShown: () => boolean): Timers {
  const timeouts = new Set<number>();
  const intervals = new Set<number>();
  const frames = new Set<number>();
  let isStopped = false;

  /** Text is code that the browser runs itself. */
  const guard = (handler: TimerHandler, onRun: () => void): TimerHandler =>
    typeof handler === "function"
      ? (...args: unknown[]) => {
          onRun();
          if (isShown()) handler.apply(window, args);
        }
      : handler;

  return {
    functions: {
      setTimeout(handler: TimerHandler, delay?: number, ...args: unknown[]) {
        // An answer that arrives late can still ask for a timer.
        if (isStopped) return 0;
        const id = window.setTimeout(
          guard(handler, () => timeouts.delete(id)),
          delay,
          ...args,
        );
        timeouts.add(id);
        return id;
      },
      setInterval(handler: TimerHandler, delay?: number, ...args: unknown[]) {
        if (isStopped) return 0;
        const id = window.setInterval(
          guard(handler, () => {}),
          delay,
          ...args,
        );
        intervals.add(id);
        return id;
      },
      requestAnimationFrame(run: FrameRequestCallback) {
        if (isStopped) return 0;
        const id = window.requestAnimationFrame((time) => {
          frames.delete(id);
          if (isShown()) run(time);
        });
        frames.add(id);
        return id;
      },
    },
    stop() {
      isStopped = true;
      timeouts.forEach((id) => window.clearTimeout(id));
      intervals.forEach((id) => window.clearInterval(id));
      frames.forEach((id) => window.cancelAnimationFrame(id));
    },
  };
}

/**
 * Runs the script in a function, so its names are gone after it and a second
 * run declares them again. The inner function lets the script declare a name
 * that is also in `globals`. Returns what removes the listeners that the script
 * added to the window and the document while it ran.
 */
function runScript(
  script: string,
  globals: Record<string, unknown>,
): () => void {
  const run: unknown = new Function(
    ...Object.keys(globals),
    `return function () {\n${script}\n};\n//# sourceURL=design-kit-html-page.js`,
  )(...Object.values(globals));
  if (typeof run !== "function") return () => {};

  const remove = () => {
    for (const { removeAll } of recorded) removeAll();
  };
  const late: (() => void)[] = [];
  const recorded = [window, document].map((target) =>
    recordListeners(target, late),
  );
  try {
    try {
      run.call(window);
    } finally {
      for (const { restore } of recorded) restore();
    }
    // The preview finished loading long ago, so these events do not come again.
    for (const listener of late) listener();
  } catch (error) {
    remove();
    throw error;
  }
  return remove;
}

const LOAD_EVENTS = new Set(["DOMContentLoaded", "load"]);

/** Notes each listener until `restore`, and removes all of them with `removeAll`. */
function recordListeners(target: Window | Document, late: (() => void)[]) {
  const own = Object.getOwnPropertyDescriptor(target, "addEventListener");
  const add = target.addEventListener.bind(target);
  const removals: (() => void)[] = [];
  Object.defineProperty(target, "addEventListener", {
    configurable: true,
    writable: true,
    value: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (listener === null) return;
      if (LOAD_EVENTS.has(type)) {
        late.push(() => {
          const event = new Event(type);
          if (typeof listener === "function") listener.call(target, event);
          else listener.handleEvent(event);
        });
        return;
      }
      add(type, listener, options);
      removals.push(() => target.removeEventListener(type, listener, options));
    },
  });
  return {
    restore() {
      if (own) Object.defineProperty(target, "addEventListener", own);
      else Reflect.deleteProperty(target, "addEventListener");
    },
    removeAll() {
      for (const removal of removals) removal();
    },
  };
}
