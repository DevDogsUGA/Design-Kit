/** Messages between the studio and a preview frame. */
import { REVIEW_CHANNEL, type ReviewRect } from "./frame-messages";
import type { PropValue } from "./props";

const STORYBOOK_CHANNEL = "storybook-channel";

export type FrameMessage =
  /** The frame's script runs, so it can take requests. */
  | { kind: "ready" }
  /** Storybook's client runs, so it can take a story. */
  | { kind: "started" }
  | {
      kind: "prepared";
      storyId: string;
      initialArgs: unknown;
      argTypes: unknown;
    }
  /** Also sent for an error, which Storybook shows inside the frame. */
  | { kind: "rendered"; storyId: string | null }
  | { kind: "content"; rect: ReviewRect }
  | {
      kind: "wheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      zoom: boolean;
      shift: boolean;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasNumbers<Key extends string>(
  value: Record<string, unknown>,
  keys: readonly Key[],
): value is Record<Key, number> {
  return keys.every((key) => Number.isFinite(value[key]));
}

/** Reads a message event's data. Returns null for a message of any other kind. */
export function readMessage(data: unknown): FrameMessage | null {
  if (isRecord(data) && data.channel === REVIEW_CHANNEL) return readFrame(data);
  let parsed: unknown = data;
  if (typeof data === "string") {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || parsed.key !== STORYBOOK_CHANNEL) return null;
  const { event } = parsed;
  if (!isRecord(event) || !Array.isArray(event.args)) return null;
  const first: unknown = event.args[0];
  switch (event.type) {
    case "previewInitialized":
      return { kind: "started" };
    case "storyPrepared":
      return isRecord(first) && typeof first.id === "string"
        ? {
            kind: "prepared",
            storyId: first.id,
            initialArgs: first.initialArgs,
            argTypes: first.argTypes,
          }
        : null;
    case "storyRenderPhaseChanged":
      // The story shows before its play function, which can take long.
      return isRecord(first) &&
        first.newPhase === "playing" &&
        typeof first.storyId === "string"
        ? { kind: "rendered", storyId: first.storyId }
        : null;
    case "storyRendered":
    case "docsRendered":
      return {
        kind: "rendered",
        storyId: typeof first === "string" ? first : null,
      };
    case "storyErrored":
    case "storyThrewException":
    case "storyMissing":
      return { kind: "rendered", storyId: null };
    default:
      return null;
  }
}

function readFrame(data: Record<string, unknown>): FrameMessage | null {
  switch (data.type) {
    case "ready":
      return { kind: "ready" };
    case "content": {
      const { rect } = data;
      if (!isRecord(rect)) return null;
      if (!hasNumbers(rect, ["x", "y", "width", "height"])) return null;
      return { kind: "content", rect };
    }
    case "wheel": {
      if (!hasNumbers(data, ["x", "y", "deltaX", "deltaY"])) return null;
      const { x, y, deltaX, deltaY } = data;
      return {
        kind: "wheel",
        ...{ x, y, deltaX, deltaY },
        zoom: Reflect.get(data, "zoom") === true,
        shift: Reflect.get(data, "shift") === true,
      };
    }
    default:
      return null;
  }
}

export type StorybookRequest =
  | {
      type: "setCurrentStory";
      storyId: string;
      viewMode: "story" | "docs";
    }
  | {
      type: "updateStoryArgs";
      storyId: string;
      updatedArgs: Record<string, PropValue>;
    }
  | { type: "resetStoryArgs"; storyId: string; argNames: string[] };

/** Storybook reads its messages as JSON text. */
export function storybookMessage({ type, ...arg }: StorybookRequest): string {
  return JSON.stringify({
    key: STORYBOOK_CHANNEL,
    event: { type, args: [arg], from: "design-kit-review" },
  });
}

export const watchContent = { channel: REVIEW_CHANNEL, type: "watch-content" };
