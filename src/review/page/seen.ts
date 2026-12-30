/**
 * What the previews of one component have said. A person can approve only what
 * they could see, so Approve waits for a first render. A preview runs the code of
 * the pull request and can say anything. The worst that it can do here is to open
 * the button of its own component early, and only the person can press it.
 */
export type PreviewState =
  | "loading"
  /** It said nothing for a while. It can still render later. */
  | "silent"
  | "failed"
  /** Its code opened another story than the page asked for. */
  | "other"
  | "rendered";

/** A render counts only when Storybook names the story that the page wants. */
export const renderOf = (
  reported: string | null,
  wanted: string,
): "rendered" | "other" => (reported === wanted ? "rendered" : "other");

export interface Seen {
  /** At least one story of the component has rendered. */
  hasRendered: boolean;
  /** The preview on the screen. */
  current: PreviewState;
}

export const NOTHING_SEEN: Seen = { hasRendered: false, current: "loading" };

export const see = (before: Seen, current: PreviewState): Seen => ({
  hasRendered: before.hasRendered || current === "rendered",
  current,
});

/** Why nobody can approve the component yet, as whole sentences, or null. */
export function reasonToWait({ hasRendered, current }: Seen): string | null {
  if (hasRendered) return null;
  switch (current) {
    case "loading":
      return "The preview is loading. You can approve the component when you see it.";
    case "silent":
      return "The preview did not start, so you cannot approve the component.";
    case "failed":
      return "The story reported an error, so you cannot approve the component. Look at another story, or ask for a change.";
    case "other":
      return "The preview shows another story than the one that you opened, so you cannot approve the component. Look at another story, or ask for a change.";
    case "rendered":
      return null;
  }
}
