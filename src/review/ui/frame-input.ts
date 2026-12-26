/** Keys and wheel movements that a page in a frame hands to the studio. */
import type { FrameMessage } from "../channel";
import type { FrameKey } from "../frame-messages";
import { checkFocus } from "./shortcuts";

/** The studio handles it as if it had the focus. */
export function pressKey(key: FrameKey): void {
  if (key.event === "blur") checkFocus();
  else
    window.dispatchEvent(
      new KeyboardEvent(key.event, { ...key, cancelable: true }),
    );
}

/** The canvas handles it as if the pointer were over the canvas. */
export function turnWheel(
  frame: HTMLElement,
  message: FrameMessage & { kind: "wheel" },
): void {
  const box = frame.getBoundingClientRect();
  const zoom = box.width / frame.offsetWidth;
  frame.dispatchEvent(
    new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: box.left + message.x * zoom,
      clientY: box.top + message.y * zoom,
      deltaX: message.deltaX,
      deltaY: message.deltaY,
      ctrlKey: message.zoom,
      shiftKey: message.shift,
    }),
  );
}
