/** Sends the studio the wheel moves that a page does not use. */
interface WheelMessage {
  type: "wheel";
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  zoom: boolean;
  shift: boolean;
}

/** The studio's canvas zooms, and it moves when the page cannot scroll. */
export function sendWheel(send: (message: WheelMessage) => void): void {
  function wheel(event: WheelEvent) {
    const zoom = event.ctrlKey || event.metaKey;
    if (!zoom && canScroll(event)) return;
    event.preventDefault();
    const { clientX: x, clientY: y, deltaX, deltaY, deltaMode } = event;
    const scale = deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 16;
    send({
      type: "wheel",
      ...{ x, y, zoom, shift: event.shiftKey },
      deltaX: deltaX * scale,
      deltaY: deltaY * scale,
    });
  }
  window.addEventListener("wheel", wheel, { passive: false });
}

function canScroll({ target, deltaX, deltaY }: WheelEvent): boolean {
  const vertical = Math.abs(deltaY) >= Math.abs(deltaX);
  for (
    let node = target instanceof Element ? target : null;
    node;
    node = node.parentElement
  ) {
    const root = node === document.documentElement;
    const overflow =
      getComputedStyle(node)[vertical ? "overflowY" : "overflowX"];
    if (!root && !/auto|scroll/.test(overflow)) continue;
    const [position, visible, full, delta] = vertical
      ? [node.scrollTop, node.clientHeight, node.scrollHeight, deltaY]
      : [node.scrollLeft, node.clientWidth, node.scrollWidth, deltaX];
    if (delta < 0 ? position > 0 : position + visible < full - 1) return true;
  }
  return false;
}
