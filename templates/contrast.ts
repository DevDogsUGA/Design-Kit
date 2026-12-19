import type {
  ContrastPair,
  DisallowedPair,
} from "@devdogsuga/design-kit/vitest";

/** Color pairs that the site uses. Text needs 4.5. Large text, icons, and control borders need 3. */
export const contrastPairs: ContrastPair[] = [
  { foreground: "foreground", background: "background", use: "Page text" },
  { foreground: "card-foreground", background: "card", use: "Card text" },
  {
    foreground: "popover-foreground",
    background: "popover",
    use: "Menu and popover text",
  },
  {
    foreground: "primary-foreground",
    background: "primary",
    use: "Primary button text",
  },
  {
    foreground: "secondary-foreground",
    background: "secondary",
    use: "Secondary button text",
  },
  {
    foreground: "accent-foreground",
    background: "accent",
    use: "Highlighted menu item text",
  },
  {
    foreground: "muted-foreground",
    background: "background",
    use: "Secondary text on the page",
  },
  {
    foreground: "muted-foreground",
    background: "muted",
    use: "Secondary text on a muted area",
  },
  {
    foreground: "destructive",
    background: "background",
    use: "Error text",
  },
  {
    foreground: "input",
    background: "background",
    use: "Form control border",
    minimum: 3,
  },
  {
    foreground: "ring",
    background: "background",
    use: "Focus ring",
    minimum: 3,
  },
];

/** Color pairs that nobody should use. */
export const disallowedPairs: DisallowedPair[] = [
  {
    foreground: "border",
    background: "background",
    reason: "The border color is for dividers. It is too faint for text.",
  },
];
