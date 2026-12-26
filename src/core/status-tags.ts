/** Tags that give the review status of a story file. Safe in a browser. */
export const STATUS_TAGS = ["open", "proposed", "agreed"] as const;
export type StatusTag = (typeof STATUS_TAGS)[number];
