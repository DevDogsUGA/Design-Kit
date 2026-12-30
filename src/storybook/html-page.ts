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
  show: () => void;
  hide: () => void;
  unmount: () => void;
}

const mounted = new WeakMap<HTMLElement, MountedPage>();
const documents = new WeakMap<Document, Set<HTMLElement>>();

/**
 * Puts the page into the preview document. Returns a function that removes its
 * markup, styles, and the listeners and timers recorded while its script or a
 * registered callback runs. A second mount in the same root removes the first.
 *
 * No form is sent, and no link leaves the preview.
 */
export function mountHtmlPage(
  root: HTMLElement,
  { html, css, script, globals = {} }: HtmlPageSource,
): () => void {
  mounted.get(root)?.unmount();
  if (script !== undefined && !root.isConnected)
    throw new Error(
      "mountHtmlPage needs a root that is already in the document, because the script of the page looks for its elements there. Append the root first.",
    );

  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const active = documents.get(doc) ?? new Set<HTMLElement>();
  documents.set(doc, active);

  let undo: (() => void)[] | undefined;
  const hide = () => {
    if (!undo) return;
    const steps = undo;
    undo = undefined;
    active.delete(root);
    for (const step of steps.reverse()) step();
    root.replaceChildren();
  };
  const show = () => {
    if (undo) return;
    undo = [];
    if (active.size === 1)
      view?.console.warn(
        "Two HTML pages share the styles of this preview. Set docs.story.inline to false in Storybook to give each story its own frame.",
      );
    active.add(root);
    if (css !== undefined) {
      const style = doc.createElement("style");
      style.textContent = css;
      doc.head.append(style);
      undo.push(() => style.remove());
    }
    root.innerHTML = html;
    undo.push(keepForms(root), keepLinks(root));
    if (script !== undefined && view) {
      const scope = trackScript(view);
      undo.push(scope.stop);
      scope.run(() => runScript(script, globals, view));
    }
  };
  const observer = observeRoot(root);
  const unmount = () => {
    if (mounted.get(root)?.unmount !== unmount) return;
    mounted.delete(root);
    observer.disconnect();
    hide();
  };
  mounted.set(root, { show, hide, unmount });

  try {
    show();
  } catch (error) {
    unmount();
    throw error;
  }
  return unmount;
}

/** A story can use its root again after Storybook detaches it. */
function observeRoot(root: HTMLElement): MutationObserver {
  const ref = new WeakRef(root);
  let wasConnected = root.isConnected;
  const observer = new MutationObserver((records) => {
    const node = ref.deref();
    if (!node) {
      observer.disconnect();
      return;
    }
    const page = mounted.get(node);
    if (node.isConnected) {
      wasConnected = true;
      try {
        page?.show();
      } catch (error) {
        page?.unmount();
        throw error;
      }
    } else if (
      wasConnected ||
      records.some(({ addedNodes }) =>
        [...addedNodes].some((added) => added === node || added.contains(node)),
      )
    ) {
      wasConnected = false;
      page?.hide();
    }
  });
  observer.observe(root.ownerDocument, { childList: true, subtree: true });
  const tree = root.getRootNode();
  if (tree instanceof ShadowRoot)
    observer.observe(tree, { childList: true, subtree: true });
  return observer;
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

interface FragmentChange {
  root: HTMLElement;
  before: string;
  after: string;
}

const fragmentOwners = new WeakMap<Window, FragmentChange[]>();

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
    const changes = fragmentOwners.get(view) ?? [];
    changes.push({ root, before: from, after: to });
    fragmentOwners.set(view, changes);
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
    const changes = fragmentOwners.get(view);
    if (!changes) return;
    for (let index = changes.length - 1; index >= 0; index -= 1) {
      const change = changes[index];
      if (change?.root !== root) continue;
      const next = changes[index + 1];
      changes.splice(index, 1);
      if (next?.before === change.after) next.before = change.before;
      if (!next && view.location.href === change.after)
        view.history.replaceState(view.history.state, "", change.before);
    }
    if (changes.length === 0) fragmentOwners.delete(view);
  };
}

type PageWindow = Window & typeof globalThis;
type Listener = EventListenerOrEventListenerObject;

interface Registration {
  target: EventTarget;
  type: string;
  listener: Listener;
  capture: boolean;
  signal: AbortSignal | undefined;
  callback: EventListener;
}

const LOAD_EVENTS = new Set(["DOMContentLoaded", "load"]);

function captureOf(options: boolean | EventListenerOptions | undefined) {
  return typeof options === "boolean" ? options : (options?.capture ?? false);
}

function replaceMethod(
  target: object,
  key: string,
  value: unknown,
): () => void {
  const before = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
  return () => {
    if (before) Object.defineProperty(target, key, before);
    else Reflect.deleteProperty(target, key);
  };
}

function browserFunctions(view: PageWindow) {
  const { addEventListener, removeEventListener } = view.EventTarget.prototype;
  return {
    addEventListener,
    removeEventListener,
    setTimeout: view.setTimeout.bind(view),
    setInterval: view.setInterval.bind(view),
    clearTimeout: view.clearTimeout.bind(view),
    clearInterval: view.clearInterval.bind(view),
    requestAnimationFrame: view.requestAnimationFrame.bind(view),
    cancelAnimationFrame: view.cancelAnimationFrame.bind(view),
  };
}

/** Tells the pages of one window apart. */
interface PageScope {
  /** Forgets a listener of the page, and returns what the browser has for it. */
  forget: (
    target: EventTarget,
    type: string,
    listener: Listener,
    capture: boolean,
  ) => EventListener | undefined;
  handlers: Handler[];
}

/** A property such as `window.onresize` that the page set. */
interface Handler {
  owner: object;
  key: string;
  before: unknown;
  value: unknown;
}

interface Browser {
  native: ReturnType<typeof browserFunctions>;
  scopes: Set<PageScope>;
  restoreRemove: () => void;
}

const browsers = new WeakMap<PageWindow, Browser>();

/**
 * Code can remove a listener of the page at any time, such as after an `await`.
 * The browser has another function for that listener, so `removeEventListener`
 * has to change while a page is there.
 */
function addScope(view: PageWindow, scope: PageScope) {
  const browser = browsers.get(view) ?? {
    ...{ native: browserFunctions(view), scopes: new Set<PageScope>() },
    restoreRemove: () => {},
  };
  browsers.set(view, browser);
  const { native, scopes } = browser;
  if (scopes.size === 0)
    browser.restoreRemove = replaceMethod(
      view.EventTarget.prototype,
      "removeEventListener",
      function (
        this: EventTarget | undefined,
        type: string,
        listener: Listener | null,
        options?: boolean | EventListenerOptions,
      ) {
        const target = this ?? view;
        const capture = captureOf(options);
        if (listener !== null)
          for (const { forget } of scopes) {
            const callback = forget(target, type, listener, capture);
            if (callback)
              native.removeEventListener.call(target, type, callback, capture);
          }
        native.removeEventListener.call(target, type, listener, capture);
      },
    );
  scopes.add(scope);
  return {
    ...{ native, scopes },
    remove() {
      scopes.delete(scope);
      if (scopes.size === 0) browser.restoreRemove();
    },
  };
}

/** Every property for an event, such as `onresize`, and its value. */
function readHandlers(view: PageWindow): Handler[] {
  const { document: doc } = view;
  return [view, doc, doc.documentElement, doc.body].flatMap((owner) =>
    handlerKeys(owner).map((key) => {
      const value: unknown = Reflect.get(owner, key);
      return { owner, key, before: value, value };
    }),
  );
}

const keysOf = new WeakMap<object, string[]>();

function handlerKeys(owner: object): string[] {
  let keys = keysOf.get(owner);
  if (!keys) {
    keys = [];
    for (const key in owner) if (key.startsWith("on")) keys.push(key);
    keysOf.set(owner, keys);
  }
  return keys;
}

/** Records work registered synchronously by the script or one of its callbacks. */
function trackScript(view: PageWindow) {
  const handlers: Handler[] = [];
  const scope: PageScope = {
    handlers,
    forget(target, type, listener, capture) {
      const entry = lookup(target, type, listener, capture);
      if (entry) registered.delete(entry);
      return entry?.callback;
    },
  };
  const { native, scopes, remove: removeScope } = addScope(view, scope);
  const registered = new Set<Registration>();
  const timeouts = new Set<number>();
  const intervals = new Set<number>();
  const frames = new Set<number>();
  const late: (() => void)[] = [];
  let recording = false;
  let stopped = false;

  function lookup(
    target: EventTarget,
    type: string,
    listener: Listener,
    capture: boolean,
  ) {
    for (const entry of registered) {
      if (entry.signal?.aborted) registered.delete(entry);
      else if (
        entry.target === target &&
        entry.type === type &&
        entry.listener === listener &&
        entry.capture === capture
      )
        return entry;
    }
    return undefined;
  }

  function call(listener: Listener, target: EventTarget, event: Event) {
    if (typeof listener === "function") listener.call(target, event);
    else listener.handleEvent(event);
  }

  function addEventListener(
    // A call without an object, as in `addEventListener("load", run)`.
    this: EventTarget | undefined,
    type: string,
    listener: Listener | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (listener === null) return;
    const capture = captureOf(options);
    const { signal, once } =
      typeof options === "object" && options !== null ? options : {};
    const target = this ?? view;
    if (stopped || signal?.aborted || lookup(target, type, listener, capture))
      return;
    const isLate =
      (target === view || target === view.document) && LOAD_EVENTS.has(type);
    const entry: Registration = {
      target,
      type,
      listener,
      capture,
      signal,
      callback(event) {
        if (once || isLate) registered.delete(entry);
        run(() => call(listener, target, event));
      },
    };
    if (isLate) {
      // The preview loaded before it mounted the story.
      late.push(() => {
        if (registered.has(entry) && !signal?.aborted)
          entry.callback(new view.Event(type));
      });
    } else {
      native.addEventListener.call(target, type, entry.callback, options);
    }
    registered.add(entry);
  }

  const timers = {
    setTimeout(handler: TimerHandler, delay?: number, ...args: unknown[]) {
      const id = native.setTimeout(() => {
        timeouts.delete(id);
        run(() => invoke(handler, args));
      }, delay);
      timeouts.add(id);
      return id;
    },
    clearTimeout(id?: number) {
      if (id !== undefined) {
        timeouts.delete(id);
        intervals.delete(id);
      }
      native.clearTimeout(id);
    },
    setInterval(handler: TimerHandler, delay?: number, ...args: unknown[]) {
      const id = native.setInterval(
        () => run(() => invoke(handler, args)),
        delay,
      );
      intervals.add(id);
      return id;
    },
    clearInterval(id?: number) {
      if (id !== undefined) {
        timeouts.delete(id);
        intervals.delete(id);
      }
      native.clearInterval(id);
    },
    requestAnimationFrame(callback: FrameRequestCallback) {
      const id = native.requestAnimationFrame((time) => {
        frames.delete(id);
        run(() => callback.call(view, time));
      });
      frames.add(id);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
      native.cancelAnimationFrame(id);
    },
  };

  function invoke(handler: TimerHandler, args: unknown[]) {
    if (typeof handler === "function") handler.apply(view, args);
    else view.eval(handler);
  }

  /** Notes the handlers that differ from the ones before the callback. */
  function noteHandlers(before: readonly Handler[]) {
    for (const { owner, key, value } of before) {
      const now: unknown = Reflect.get(owner, key);
      if (now === value) continue;
      const known = handlers.find(
        (entry) => entry.owner === owner && entry.key === key,
      );
      if (known) known.value = now;
      else handlers.push({ owner, key, before: value, value: now });
    }
  }

  /** A handler that other code set in the meantime stays. */
  function restoreHandlers() {
    for (const { owner, key, before, value } of handlers) {
      if (Reflect.get(owner, key) === value) Reflect.set(owner, key, before);
      // A later page must not bring back the handler of this one.
      for (const other of scopes)
        for (const entry of other.handlers)
          if (
            entry.owner === owner &&
            entry.key === key &&
            entry.before === value
          )
            entry.before = before;
    }
  }

  function run(callback: () => void) {
    if (stopped) return;
    if (recording) {
      callback();
      return;
    }
    recording = true;
    const before = readHandlers(view);
    const { onload } = view;
    const restore = [
      replaceMethod(
        view.EventTarget.prototype,
        "addEventListener",
        addEventListener,
      ),
      ...Object.entries(timers).map(([key, method]) =>
        replaceMethod(view, key, method),
      ),
    ];
    try {
      callback();
      for (const event of late) event();
      // The preview loaded before it mounted the story.
      if (view.onload !== onload) view.onload?.(new view.Event("load"));
    } finally {
      noteHandlers(before);
      late.length = 0;
      for (const undo of restore.reverse()) undo();
      recording = false;
    }
  }

  return {
    run,
    stop() {
      stopped = true;
      removeScope();
      restoreHandlers();
      for (const { target, type, callback, capture } of registered)
        native.removeEventListener.call(target, type, callback, capture);
      registered.clear();
      timeouts.forEach((id) => native.clearTimeout(id));
      intervals.forEach((id) => native.clearInterval(id));
      frames.forEach((id) => native.cancelAnimationFrame(id));
    },
  };
}

/** The inner function lets a script declare a name also present in `globals`. */
function runScript(
  script: string,
  globals: Record<string, unknown>,
  view: PageWindow,
) {
  const run: unknown = new view.Function(
    ...Object.keys(globals),
    `return function () {\n${script}\n};\n//# sourceURL=design-kit-html-page.js`,
  )(...Object.values(globals));
  if (typeof run === "function") run.call(view);
}
