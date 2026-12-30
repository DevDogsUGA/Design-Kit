/**
 * The review script as one classic script without imports. Storybook serves it as
 * a plain file, so no builder touches it.
 */
import { EDITS_PATH, PAGE_ATTRIBUTE } from "../review/frame-messages";
import { OWN_ORIGIN } from "../storybook/review-settings";
import { type EditSource, startReviewFrame } from "../storybook/review-frame";
import { sendPageLoads } from "./page-loads";

/** Storybook has its channel only after its first module has run. */
const LOOK_MS = 20;

const script = document.currentScript;
const origin = script?.dataset.origin ?? "";
const page = script?.getAttribute(PAGE_ATTRIBUTE) ?? null;

// Only the pages of a dev server have a number.
if (page !== null)
  sendPageLoads(new URLSearchParams(location.search).get("id"));
startReviewFrame(
  origin === OWN_ORIGIN ? location.origin : origin,
  page === null ? undefined : followStorybook(Number(page)),
);

function followStorybook(number: number): EditSource {
  return {
    page: number,
    listen(event, listener, onOpen) {
      const wait = setInterval(() => {
        const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
        if (!channel) return;
        clearInterval(wait);
        channel.on(event, listener);
        if (onOpen) whenChannelOpen(channel, onOpen);
      }, LOOK_MS);
    },
    async missed() {
      const response = await fetch(`${EDITS_PATH}?since=${number}`);
      return response.ok ? response.json() : null;
    },
  };
}

/** Runs `onOpen` once the channel's server WebSocket is open, or right away if already open. */
function whenChannelOpen(channel: StorybookChannel, onOpen: () => void) {
  const socket = channel.transports?.find(
    (transport): transport is { socket: ChannelSocket; isReady?: boolean } =>
      typeof transport === "object" &&
      transport !== null &&
      "socket" in transport &&
      typeof transport.socket === "object" &&
      transport.socket !== null,
  );
  if (!socket || socket.isReady === true || socket.socket.readyState === 1) {
    onOpen();
    return;
  }
  if (typeof socket.socket.addEventListener === "function") {
    socket.socket.addEventListener("open", () => onOpen(), { once: true });
    return;
  }
  const poll = setInterval(() => {
    if (socket.isReady === true || socket.socket.readyState === 1) {
      clearInterval(poll);
      onOpen();
    } else if (socket.socket.readyState === 3) {
      clearInterval(poll);
    }
  }, LOOK_MS);
}

interface ChannelSocket {
  readyState?: number;
  addEventListener?: (
    type: string,
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
}

interface StorybookChannel {
  on: (event: string, listener: (data: unknown) => void) => void;
  transports?: readonly unknown[];
}

declare global {
  interface Window {
    __STORYBOOK_ADDONS_CHANNEL__?: StorybookChannel;
  }
}
