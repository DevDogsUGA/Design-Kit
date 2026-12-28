/** Interface settings in this browser. A damaged value counts as missing. */
const PREFIX = "design-kit.review.";

export function readSaved(name: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(PREFIX + name) ?? "null");
  } catch {
    return null;
  }
}

export function save(name: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(value));
  } catch {
    // Storage can be full or off. The setting then lasts until a reload.
  }
}
