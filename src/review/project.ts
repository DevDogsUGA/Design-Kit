import type { ColorScheme } from "../theme/types";
import type { ReviewItem } from "./items";

/** What `GET /_design-kit/project` returns. It never changes while the studio runs. */
export interface StudioProject {
  name: string;
  /** Origin of the Storybook that renders the previews. */
  storybook: string;
  /** Starts `design-kit mcp` with the package manager of the app. */
  mcpCommand: string;
}

/** What `GET /_design-kit/storybook` returns. */
export interface StorybookState {
  /** Counts the restarts. A preview of an older run can show old code. */
  run: number;
  /** True until the Storybook of this run answers. */
  isStarting: boolean;
  /** The last file to change for the item the studio asked about. */
  waitingFor?: { item: string; file: string };
}

/** The page sends the run of its previews with each action. */
export const RUN_HEADER = "x-design-kit-run";
export const PROOF_PAGE_HEADER = "x-design-kit-proof-page";

/**
 * What the previews show. It comes with the review, because a review of one
 * phone size must never meet a preview of another.
 */
export interface ShownProject {
  colorSchemes: ColorScheme[];
  /** Sizes of the preview frames, from `review.breakpoints` or `DEVICES`. */
  devices: Record<Device, DeviceSize>;
  items: ReviewItem[];
}

/** Both parts, as the page uses them. */
export type ReviewProject = StudioProject & ShownProject;

export interface DeviceSize {
  width: number;
  height: number;
}

export const DEVICES = {
  desktop: { name: "Desktop", width: 1280, height: 800 },
  tablet: { name: "Tablet", width: 768, height: 1024 },
  phone: { name: "Phone", width: 375, height: 812 },
} as const;
export type Device = keyof typeof DEVICES;
export const DEVICE_IDS = [
  "desktop",
  "tablet",
  "phone",
] as const satisfies readonly Device[];

export function isSameSize(a: DeviceSize, b: DeviceSize): boolean {
  return a.width === b.width && a.height === b.height;
}

/** The preview sizes, with the ones that design-kit.json sets. */
export function mergeDevices(
  sizes: Partial<Record<Device, DeviceSize>> = {},
): Record<Device, DeviceSize> {
  const size = (device: Device): DeviceSize => {
    const { width, height } = sizes[device] ?? DEVICES[device];
    return { width, height };
  };
  return {
    desktop: size("desktop"),
    tablet: size("tablet"),
    phone: size("phone"),
  };
}

/**
 * True when each preview and each story test gets a theme. An app with one color
 * scheme gets none, so a result for its "dark" says nothing after it has two.
 */
export const isThemed = ({
  colorSchemes,
}: {
  colorSchemes: readonly unknown[];
}) => colorSchemes.length > 1;
