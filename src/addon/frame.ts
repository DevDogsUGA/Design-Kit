/**
 * The review script as one classic script without imports. Storybook serves it as
 * a plain file, so no builder touches it.
 */
import { EDITS_PATH, PAGE_ATTRIBUTE } from "../review/frame-messages";
import { OWN_ORIGIN } from "../storybook/review-settings";
import { type EditSource, startReviewFrame } from "../storybook/review-frame";

/** Storybook has its channel only after its first module has run. */
const LOOK_MS = 20;

const script = document.currentScript;
const origin = script?.dataset.origin ?? "";
const page = script?.getAttribute(PAGE_ATTRIBUTE) ?? null;

startReviewFrame(
  origin === OWN_ORIGIN ? location.origin : origin,
  page === null ? undefined : followStorybook(Number(page)),
);

function followStorybook(number: number): EditSource {
  return {
    page: number,
    listen(event, listener) {
      const wait = setInterval(() => {
        const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
        if (!channel) return;
        clearInterval(wait);
        channel.on(event, listener);
      }, LOOK_MS);
    },
    async missed() {
      const response = await fetch(`${EDITS_PATH}?since=${number}`);
      return response.ok ? response.json() : null;
    },
  };
}

declare global {
  interface Window {
    __STORYBOOK_ADDONS_CHANNEL__?: {
      on: (event: string, listener: (data: unknown) => void) => void;
    };
  }
}
