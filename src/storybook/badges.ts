import type { TagBadgeParameters } from "storybook-addon-tag-badges/manager-helpers";

/**
 * Badges for the three status tags. The addon shows one badge per sidebar entry
 * and picks the first match, so `open` hides a decided status.
 */
export const tagBadgeConfig: TagBadgeParameters = [
  {
    tags: "open",
    badge: {
      text: "Open",
      style: "purple",
      tooltip: "No decision yet. Do not assume a default.",
    },
  },
  {
    tags: "proposed",
    badge: {
      text: "Proposed",
      style: "yellow",
      tooltip: "Waiting for review.",
    },
  },
  {
    tags: "agreed",
    badge: {
      text: "Agreed",
      style: "green",
      tooltip: "Approved. Change it only through a code owner review.",
    },
  },
];

/**
 * Adds the status badges in front of the addon's default badges. Call it from
 * `.storybook/manager.ts`.
 *
 * The imports are dynamic because the addon reads `document` when it loads, and
 * Storybook also loads this module in Node. The addon reads its config again
 * each time it draws a badge, so a later `setConfig` call still applies.
 */
export function registerTagBadges(): void {
  Promise.all([
    import("storybook/manager-api"),
    import("storybook-addon-tag-badges/manager-helpers"),
  ])
    .then(([{ addons }, { defaultConfig }]) => {
      addons.setConfig({ tagBadges: [...tagBadgeConfig, ...defaultConfig] });
    })
    .catch((error: unknown) => {
      console.error("Design-Kit could not register the status badges.", error);
    });
}
