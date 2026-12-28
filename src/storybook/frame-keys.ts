/** Sends the studio its keys while the focus is in a preview. */
import { type FrameKey, STUDIO_KEYS } from "../review/frame-messages";

/** Places where a letter is text, or finds an entry of a list. */
const TAKES_TEXT =
  "input, textarea, select, [role=textbox], [role=combobox], [role=listbox], [role=menu], [role=tree], [role=grid]";

export function sendKeys(send: (key: FrameKey) => void): void {
  function press(event: KeyboardEvent) {
    const { type, key, ctrlKey, metaKey, altKey, repeat } = event;
    // A play function presses keys for the app and not for the studio.
    if (!event.isTrusted || !STUDIO_KEYS.includes(key.toLowerCase())) return;
    if (type === "keydown" && isForApp(event)) return;
    send({
      type: "key",
      event: type === "keydown" ? "keydown" : "keyup",
      ...{ key, ctrlKey, metaKey, altKey, repeat },
    });
  }
  window.addEventListener("keydown", press);
  // Without this one, the key stays down for the studio.
  window.addEventListener("keyup", press, true);
  window.addEventListener("blur", () => send({ type: "key", event: "blur" }));
}

function isForApp(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  const [target] = event.composedPath();
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest(TAKES_TEXT) !== null)
  );
}
