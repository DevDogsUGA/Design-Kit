import type * as CoreServer from "storybook/internal/core-server";
import type { Plugin } from "vite";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";

/** `design-kit review` sets this variable when it starts Storybook. */
export const REVIEW_ORIGIN_VARIABLE = "DESIGN_KIT_REVIEW_ORIGIN";
/** The process id of `design-kit review`. */
export const REVIEW_PROCESS_VARIABLE = "DESIGN_KIT_REVIEW_PROCESS";
const PROCESS_CHECK_MS = 2000;

/**
 * `GET <path>?id=<component id>` returns the prop types that Storybook reads
 * from the component's source. A preview frame cannot ask for them, because
 * Storybook answers only its own page.
 */
export const REVIEW_PROPS_PATH = "/__design-kit/props";

const ENTRY = "@devdogsuga/design-kit/storybook/review-frame";
/**
 * Vite finds these only when a story asks for them. It then replaces its files,
 * and a preview that is loading fails.
 */
const LATE_ENTRIES = [
  "@devdogsuga/design-kit/storybook",
  "@devdogsuga/design-kit/storybook/next-link",
  "@devdogsuga/design-kit/storybook/next-navigation",
];
/**
 * The studio writes these files at every action. With Tailwind, a change to any
 * file in the app updates the styles, and Storybook then stops a story whose
 * play function still runs.
 */
const REVIEW_FILES = [
  "**/.design-kit/**",
  `**/${APPROVALS_FOLDER}/**`,
  `**/${DESIGN_FILE_NAME}`,
];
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
      optimizeDeps: { include: [ENTRY, ...LATE_ENTRIES] },
      server: { watch: { ignored: REVIEW_FILES } },
    }),
    configureServer: ({ middlewares }) => {
      stopWithReview();
      middlewares.use(REVIEW_PROPS_PATH, (request, response) => {
        const { searchParams } = new URL(request.url ?? "", "http://localhost");
        void readProps(searchParams.get("id") ?? "").then(
          (argTypes) => sendJson(response, 200, { argTypes }),
          (error: unknown) =>
            sendJson(response, 500, {
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      });
    },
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

/** The command cannot stop Storybook when something kills the command itself. */
function stopWithReview() {
  const review = Number(process.env[REVIEW_PROCESS_VARIABLE]);
  if (!Number.isInteger(review) || review <= 0) return;
  setInterval(() => {
    try {
      // Signal 0 only asks whether the process exists.
      process.kill(review, 0);
    } catch {
      process.kill(process.pid, "SIGTERM");
    }
  }, PROCESS_CHECK_MS).unref();
}

/**
 * Storybook's preview page also loads this file. A literal import would put
 * Storybook's server into the browser bundle.
 */
const load = (specifier: string): Promise<typeof CoreServer> =>
  import(/* @vite-ignore */ specifier);

async function readProps(id: string): Promise<unknown> {
  const { getService } = await load("storybook/internal/core-server");
  // Storybook may change an internal service in any release. The studio then
  // shows the error and edits only the props that the story sets.
  const service = getService("core/docgen", { internal: true });
  const docgen = await service.commands.extractDocgen({ id });
  return docgen?.argTypes ?? {};
}

/** The part of Node's response that this file uses. It cannot import `node:`. */
interface JsonResponse {
  statusCode: number;
  setHeader: (name: string, value: string) => unknown;
  end: (body: string) => unknown;
}

function sendJson(response: JsonResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
