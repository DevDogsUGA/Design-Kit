import { createContext, useContext, useRef, useState } from "react";
import { BUILT } from "../address";
import type { ReviewState, ReviewStep, StudioAction } from "../contract";
import type { ReviewItem } from "../items";
import type { ReviewProject, StorybookState } from "../project";
import type { Act, Failure } from "./data";
import type { Site } from "./site-data";

export const BUILT_NAME = "Built version";

export interface StudioLinks {
  library: (item: ReviewItem) => string;
  /** Without a step, the first one that is not done. */
  review: (item: ReviewItem, step?: ReviewStep) => string;
  /** A page of the site, with an outline around an item. */
  site: (path: string, outlined?: ReviewItem) => string;
  /** The site as the reviewer left it, or its first page. */
  siteStart: string;
}

export interface Studio {
  project: ReviewProject;
  storybook: StorybookState;
  /** Null until the server's first answer. */
  state: ReviewState | null;
  act: Act;
  links: StudioLinks;
  site: Site;
}

const Context = createContext<Studio | null>(null);
export const StudioContext = Context.Provider;

export function useStudio(): Studio {
  const studio = useContext(Context);
  if (!studio) throw new Error("This component needs the StudioContext.");
  return studio;
}

/** Runs actions, and keeps the error for the place where the user acted. */
export function useAction(): {
  /** The second value is the run of the preview that the action is about. */
  run: Act;
  isRunning: boolean;
  failure: Failure | null;
} {
  const { act } = useStudio();
  const [isRunning, setRunning] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const open = useRef(0);
  async function run(
    action: StudioAction,
    previewRun?: number,
    framePage?: number,
  ) {
    open.current += 1;
    setRunning(true);
    setFailure(null);
    const outcome = await act(action, previewRun, framePage);
    open.current -= 1;
    setRunning(open.current > 0);
    if (!outcome.ok) setFailure(outcome);
    return outcome;
  }
  return { run, isRunning, failure };
}

export function FailureNote({ failure }: { failure: Failure | null }) {
  return (
    failure && (
      <div role="alert" className="failure">
        <p>{failure.error}</p>
        {failure.details && <pre tabIndex={0}>{failure.details}</pre>}
      </div>
    )
  );
}

/** A design has no color of its own, so its place in the list gives one. */
const COLORS = [
  "#c2183c",
  "#177e68",
  "#2f4bff",
  "#b7791f",
  "#8f5bd6",
  "#2aa3b8",
  "#c0569b",
  "#6b7a3a",
];

export function useDesigns(): {
  nameOf: (design: string) => string;
  aboutOf: (design: string) => string | undefined;
  colorOf: (design: string) => string | undefined;
} {
  const designs = useStudio().state?.designs ?? [];
  const find = (id: string) => designs.find((design) => design.id === id);
  return {
    nameOf: (id) => (id === BUILT ? BUILT_NAME : (find(id)?.name ?? id)),
    aboutOf: (id) =>
      id === BUILT ? "The app's own component." : find(id)?.description,
    colorOf: (id) => {
      const index = designs.findIndex((design) => design.id === id);
      return index === -1 ? undefined : COLORS[index % COLORS.length];
    },
  };
}

export function Swatch({ design }: { design: string }) {
  const { colorOf } = useDesigns();
  const background = colorOf(design);
  return background ? (
    <i className="designSwatch" style={{ background }} />
  ) : null;
}

const names = new Intl.ListFormat("en");
export const listNames = (list: readonly string[]) => names.format(list);

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
