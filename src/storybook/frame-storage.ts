/**
 * A script for the preview page of a bundle. The review page shows a preview in
 * a frame without access to its origin, and there a browser throws at every use
 * of the storage and of the cookies. A component that reads its theme from them
 * would show an error in place of itself. So the preview gets a storage that
 * lasts until it closes, and an empty cookie. It is a text, because it has to run
 * before every module. Where the browser allows the real ones, nothing changes.
 */
export const STORAGE_SCRIPT = `{
  for (const name of ["localStorage", "sessionStorage"])
    try {
      window[name];
    } catch {
      const items = new Map();
      const own = {
        getItem: (key) => items.get(String(key)) ?? null,
        setItem: (key, text) => void items.set(String(key), String(text)),
        removeItem: (key) => void items.delete(String(key)),
        clear: () => items.clear(),
        key: (index) => [...items.keys()][index >>> 0] ?? null,
        get length() {
          return items.size;
        },
      };
      // A page can also write localStorage.theme = "dark". A method wins over an
      // entry with its name, and hides it.
      const isShown = (key) => items.has(key) && !(key in own);
      const value = new Proxy(Object.create(own), {
        get: (target, key) => (key in target ? target[key] : items.get(key)),
        set: (_, key, text) => {
          items.set(String(key), String(text));
          return true;
        },
        has: (target, key) => key in target || items.has(key),
        deleteProperty: (_, key) => {
          if (isShown(key)) items.delete(key);
          return true;
        },
        ownKeys: () => [...items.keys()].filter(isShown),
        getOwnPropertyDescriptor: (_, key) =>
          isShown(key)
            ? {
                value: items.get(key),
                writable: true,
                enumerable: true,
                configurable: true,
              }
            : undefined,
      });
      Object.defineProperty(window, name, { value, configurable: true });
    }
  try {
    document.cookie;
  } catch {
    Object.defineProperty(document, "cookie", {
      get: () => "",
      set() {},
      configurable: true,
    });
  }
}`;
