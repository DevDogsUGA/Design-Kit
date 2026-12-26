import type { ColorScheme } from "../theme/types";
import type { ReviewItem } from "./items";

/** What `GET /api/project` returns. */
export interface ReviewProject {
  name: string;
  /** Origin of the Storybook that renders the previews. */
  storybook: string;
  colorSchemes: ColorScheme[];
  /** Sizes of the preview frames, from `review.breakpoints` or `DEVICES`. */
  devices: Record<Device, DeviceSize>;
  items: ReviewItem[];
}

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
