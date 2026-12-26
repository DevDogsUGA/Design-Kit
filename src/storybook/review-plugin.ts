import type { Plugin } from "vite";

/** `design-kit review` sets this variable when it starts Storybook. */
export const REVIEW_ORIGIN_VARIABLE = "DESIGN_KIT_REVIEW_ORIGIN";

const ENTRY = "@devdogsuga/design-kit/storybook/review-frame";
const MODULE = "virtual:design-kit-review";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

/**
 * Adds the review script to every preview page of a dev server. It never runs in
 * a build. The studio's origin comes from the server's environment, because a
 * page that embeds the preview could put any origin in its URL.
 */
export function reviewFramePlugin(origin: string): Plugin {
  if (!LOOPBACK.test(origin))
    throw new Error(
      `${REVIEW_ORIGIN_VARIABLE} must be a loopback origin, such as http://127.0.0.1:4173. It is "${origin}".`,
    );
  return {
    name: "design-kit:review-frame",
    apply: "serve",
    // The app's own Storybook can run at the same time. The two have different
    // dependencies, and in one cache folder each would delete the other's files.
    config: () => ({
      cacheDir: "node_modules/.cache/design-kit-review",
      optimizeDeps: { include: [ENTRY] },
    }),
    resolveId: (id) => (id === MODULE ? `\0${MODULE}` : undefined),
    load: (id) =>
      id === `\0${MODULE}`
        ? `import { startReviewFrame } from ${JSON.stringify(ENTRY)};\nstartReviewFrame(${JSON.stringify(origin)});`
        : undefined,
    transformIndexHtml: () => [
      {
        tag: "script",
        attrs: { type: "module", src: `/@id/${MODULE}` },
        injectTo: "head",
      },
    ],
  };
}
