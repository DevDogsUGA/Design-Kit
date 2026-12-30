import postcss from "postcss";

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

const mounted = new WeakMap<HTMLElement, () => void>();
let nextScope = 0;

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
  mounted.get(root)?.();
  if (script !== undefined && !root.isConnected)
    throw new Error(
      "mountHtmlPage needs a root that is already in the document, because the script of the page looks for its elements there. Append the root first.",
    );

  const undo: (() => void)[] = [];
  const unmount = () => {
    if (mounted.get(root) !== unmount) return;
    mounted.delete(root);
    for (const step of undo.reverse()) step();
    root.replaceChildren();
  };
  mounted.set(root, unmount);

  try {
    undo.push(observeRemoval(root, unmount));
    if (css !== undefined) undo.push(addStyles(root, css));
    root.innerHTML = html;
    undo.push(keepForms(root), keepLinks(root));
    if (script !== undefined) {
      const listeners = trackScriptListeners(root);
      const timers = createTimers(listeners.run);
      undo.push(listeners.remove, timers.stop);
      const pageWindow = windowWithTimers(window, timers.functions);
      runScript(
        listeners.run,
        script,
        {
          ...timers.functions,
          window: pageWindow,
          self: pageWindow,
          globalThis: pageWindow,
          ...globals,
        },
        pageWindow,
      );
    }
  } catch (error) {
    unmount();
    throw error;
  }
  return unmount;
}

function observeRemoval(root: HTMLElement, unmount: () => void): () => void {
  let wasConnected = root.isConnected;
  const observer = new MutationObserver((records) => {
    if (root.isConnected) wasConnected = true;
    else if (
      wasConnected ||
      records.some(({ addedNodes }) =>
        [...addedNodes].some((node) => node === root || node.contains(root)),
      )
    )
      unmount();
  });
  observer.observe(root.ownerDocument, { childList: true, subtree: true });
  const tree = root.getRootNode();
  if (tree instanceof ShadowRoot)
    observer.observe(tree, { childList: true, subtree: true });
  return () => observer.disconnect();
}

const PAGE_SCOPE = "data-design-kit-page";
const PAGE_GLOBAL_RULE =
  /^(?:font-face|(?:-webkit-)?keyframes|import|namespace|charset)$/i;
const ROOT_SELECTOR =
  /^(?:html|body|:root)(?=$|[\s.#:[>+~])(?:(?:\s*>\s*|\s+)(?:html|body)(?=$|[\s.#:[>+~]))?/i;

function addStyles(root: HTMLElement, css: string): () => void {
  const { ownerDocument } = root;
  const style = ownerDocument.createElement("style");
  const before = root.getAttribute(PAGE_SCOPE);
  const scope = String(++nextScope);
  style.textContent = scopeStyles(css, `[${PAGE_SCOPE}="${scope}"]`);
  root.setAttribute(PAGE_SCOPE, scope);
  ownerDocument.head.append(style);
  return () => {
    style.remove();
    if (before === null) root.removeAttribute(PAGE_SCOPE);
    else root.setAttribute(PAGE_SCOPE, before);
  };
}

function scopeStyles(css: string, scope: string): string {
  let sheet: postcss.Root;
  try {
    sheet = postcss.parse(css);
  } catch {
    return `@scope (${scope}) {\n${css}\n}`;
  }
  // These at-rules define names or load sheets at document level.
  const global = sheet.nodes
    .filter(
      (node) => node.type === "atrule" && PAGE_GLOBAL_RULE.test(node.name),
    )
    .map((node) => {
      node.remove();
      return (
        node.toString() +
        (node.type === "atrule" && node.nodes === undefined ? ";" : "")
      );
    });
  sheet.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/i.test(rule.parent.name))
      return;
    rule.selector = postcss.list
      .comma(rule.selector)
      .map((text) => text.replace(ROOT_SELECTOR, ":scope"))
      .join(", ");
  });
  return `${global.join("\n")}\n@scope (${scope}) {\n${sheet.toString()}\n}`;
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
  if (
    (submitter instanceof HTMLButtonElement ||
      submitter instanceof HTMLInputElement) &&
    submitter.hasAttribute("formmethod")
  )
    return submitter.formMethod === "dialog";
  return form.method === "dialog";
}

interface FragmentClick {
  before: string;
  after: string;
  event: MouseEvent;
}

const fragmentOwners = new WeakMap<
  Window,
  { root: HTMLElement; before: string; after: string }
>();

function keepLinks(root: HTMLElement): () => void {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  if (!view) return () => {};
  let click: FragmentClick | undefined;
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
    const current = new URL(view.location.href);
    const target = address.trim().startsWith("#")
      ? new URL(address, doc.baseURI)
      : null;
    if (
      opensOther ||
      !target ||
      target.origin !== current.origin ||
      target.pathname !== current.pathname ||
      target.search !== current.search
    ) {
      event.preventDefault();
      return;
    }
    // The preview of Storybook has a base target of _parent.
    link.setAttribute("target", "_self");
    if (current.href !== target.href)
      click = { before: current.href, after: target.href, event };
  };
  const claim = (from: string, to: string) => {
    if (
      click?.before !== from ||
      click.after !== to ||
      click.event.defaultPrevented
    )
      return;
    const last = fragmentOwners.get(view);
    const before =
      last?.root === root && last.after === from ? last.before : from;
    fragmentOwners.set(view, { root, before, after: to });
    click = undefined;
  };
  const changed = ({ oldURL, newURL }: HashChangeEvent) =>
    claim(oldURL, newURL);
  root.addEventListener("click", onClick, true);
  root.addEventListener("auxclick", onClick, true);
  view.addEventListener("hashchange", changed);
  return () => {
    root.removeEventListener("click", onClick, true);
    root.removeEventListener("auxclick", onClick, true);
    view.removeEventListener("hashchange", changed);
    if (click) claim(click.before, view.location.href);
    const change = fragmentOwners.get(view);
    if (change?.root === root) {
      fragmentOwners.delete(view);
      if (view.location.href === change.after)
        view.history.replaceState(view.history.state, "", change.before);
    }
  };
}

interface Timers {
  functions: Record<string, unknown>;
  stop: () => void;
}

/** Timers that stop with their page. */
function createTimers(run: (callback: () => void) => void): Timers {
  const timeouts = new Set<number>();
  const intervals = new Set<number>();
  const frames = new Set<number>();
  let isStopped = false;

  /** Text is code that the browser runs itself. */
  const guard = (handler: TimerHandler, onRun: () => void): TimerHandler =>
    typeof handler === "function"
      ? (...args: unknown[]) => {
          onRun();
          if (!isStopped) run(() => handler.apply(window, args));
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
      requestAnimationFrame(callback: FrameRequestCallback) {
        if (isStopped) return 0;
        const id = window.requestAnimationFrame((time) => {
          frames.delete(id);
          if (!isStopped) run(() => callback(time));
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

/** Window methods keep their normal receiver when called through the page. */
function windowWithTimers(
  view: Window,
  timers: Record<string, unknown>,
): Window {
  const methods = new Map<unknown, unknown>();
  const proxy: Window = new Proxy(view, {
    get(target, key) {
      if (typeof key === "string" && Object.hasOwn(timers, key))
        return timers[key];
      const value: unknown = Reflect.get(target, key, target);
      if (value === target) return proxy;
      if (typeof value !== "function" || Object.hasOwn(value, "prototype"))
        return value;
      if (!methods.has(value)) methods.set(value, value.bind(target));
      return methods.get(value);
    },
  });
  return proxy;
}

/** The inner function lets a script declare a name also present in `globals`. */
function runScript(
  execute: (callback: () => void) => void,
  script: string,
  globals: Record<string, unknown>,
  pageWindow: Window,
): void {
  const run: unknown = new Function(
    ...Object.keys(globals),
    `return function () {\n${script}\n};\n//# sourceURL=design-kit-html-page.js`,
  )(...Object.values(globals));
  if (typeof run === "function") execute(() => run.call(pageWindow));
}

function trackScriptListeners(root: HTMLElement) {
  const removals: (() => void)[] = [];
  const targets = [root, document, window];
  let stopped = false;
  return {
    run(callback: () => void) {
      if (stopped) return;
      const late: (() => void)[] = [];
      const restore = targets.map((target) =>
        recordListeners(target, late, removals),
      );
      try {
        callback();
        // The preview finished loading long ago.
        for (const listener of late) listener();
      } finally {
        for (const undo of restore.reverse()) undo();
      }
    },
    remove() {
      stopped = true;
      for (const removal of removals) removal();
      removals.length = 0;
    },
  };
}

const LOAD_EVENTS = new Set(["DOMContentLoaded", "load"]);

/** Records listeners added during one call into the page's script. */
function recordListeners(
  target: HTMLElement | Window | Document,
  late: (() => void)[],
  removals: (() => void)[],
): () => void {
  const own = Object.getOwnPropertyDescriptor(target, "addEventListener");
  const add = target.addEventListener.bind(target);
  Object.defineProperty(target, "addEventListener", {
    configurable: true,
    writable: true,
    value: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (listener === null) return;
      if (!(target instanceof HTMLElement) && LOAD_EVENTS.has(type)) {
        late.push(() => {
          const event = new Event(type);
          if (typeof listener === "function") listener.call(target, event);
          else listener.handleEvent(event);
        });
        return;
      }
      add(type, listener, options);
      const capture = typeof options === "boolean" ? options : options?.capture;
      removals.push(() => target.removeEventListener(type, listener, capture));
    },
  });
  return () => {
    if (own) Object.defineProperty(target, "addEventListener", own);
    else Reflect.deleteProperty(target, "addEventListener");
  };
}
