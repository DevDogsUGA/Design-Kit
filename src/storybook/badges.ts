interface StatusBadge {
  tags: string;
  badge: {
    text: string;
    style: "purple" | "yellow" | "green";
    tooltip: string;
  };
}

/**
 * Badges for the three status tags. The addon shows one badge per sidebar entry
 * and picks the first match, so `open` hides a decided status.
 */
export const tagBadgeConfig: StatusBadge[] = [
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

const releaseLabels = new Map([
  ["alpha", { text: "Alpha", shortText: "α" }],
  ["beta", { text: "Beta", shortText: "β" }],
  ["rc", { text: "Release candidate", shortText: "rc" }],
  ["experimental", { text: "Experimental", shortText: "exp" }],
]);

/** The default badges of storybook-addon-tag-badges 4.1.2. */
const defaultBadges = [
  { tags: "new", badge: { text: "New", style: "green" } },
  {
    tags: [...releaseLabels.keys()],
    badge: ({ tag }: { tag: string }) => ({
      ...releaseLabels.get(tag),
      style: "purple",
    }),
  },
  {
    tags: "deprecated",
    badge: { text: "Deprecated", shortText: "depr", style: "yellow" },
  },
  {
    tags: "outdated",
    badge: { text: "Outdated", shortText: "old", style: "orange" },
  },
  { tags: "danger", badge: { text: "Danger", shortText: "⚠︎", style: "red" } },
  {
    tags: ["code-only"],
    badge: { text: "Code Only", shortText: "code", style: "grey" },
  },
  {
    tags: [{ prefix: "v" }, { prefix: "version" }],
    badge: ({ tag }: { tag: string }) => {
      const version = tag.slice(tag.indexOf(":") + 1);
      return {
        text: version,
        style: version.startsWith("0") ? "turquoise" : "blue",
      };
    },
  },
];

/** Adds status badges before the default badges in `.storybook/manager.ts`. */
export function registerTagBadges(): void {
  void import("storybook/manager-api")
    .then(({ addons }) => {
      addons.setConfig({ tagBadges: [...tagBadgeConfig, ...defaultBadges] });
    })
    .catch((error: unknown) => {
      console.error("Design-Kit could not register the status badges.", error);
    });
}
