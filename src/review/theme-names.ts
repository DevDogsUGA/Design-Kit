/**
 * Decides when a file names something of the theme. It has to err on the side of
 * "yes": a wrong "yes" costs a review, and a wrong "no" keeps an approval of
 * something that nobody has seen.
 */

/** Characters of a class, a custom property, or a name in code. */
const NAME = /[\w\u0080-\uffff-]+/g;

/**
 * Only code that names one of these tags renders it. An icon or a link of a
 * package that nobody reads renders `svg` or `a`, so those are not here.
 */
export const NAMED_TAGS: ReadonlySet<string> = new Set(
  "h1 h2 h3 h4 h5 h6 p ul ol li dl dt dd table caption thead tbody tfoot tr th td main nav aside section article header footer figure figcaption blockquote pre form fieldset legend".split(
    " ",
  ),
);

/**
 * Those of `NAMED_TAGS` that the code of a file can render, and "h" when it puts
 * the number of a heading behind it. Code that sets HTML can render "any" tag, and
 * so can code that gets the tag in a prop such as `as`.
 */
export type TagNames = ReadonlySet<string> | "any";

export const canRenderTag = (tags: TagNames, tag: string): boolean =>
  tags === "any" || tags.has(tag) || (/^h\d$/.test(tag) && tags.has("h"));

export function tagsIn(text: string): TagNames {
  if (SETS_HTML.test(text) || TAKES_TAG.test(text)) return "any";
  const found = new Set<string>();
  for (const [, quoted, open, start] of text.matchAll(TAG)) {
    const tag = quoted ?? open ?? start ?? "";
    if (NAMED_TAGS.has(tag) || tag === "h") found.add(tag);
  }
  for (const [, tag = "", heading] of text.matchAll(MEMBER_TAG))
    if (NAMED_TAGS.has(heading ?? tag)) found.add(heading ?? tag);
  return found;
}

const SETS_HTML = /\b(?:innerHTML|dangerouslySetInnerHTML)\b/;
/** `{ as: Tag = "h2" }`, `props.as`, `{ as, ...props }` and `tag: ElementType`. */
const TAKES_TAG =
  /(?<![\w$-])as\??\s*:|\.as\b|[{,]\s*as\s*[,}=]|\??:\s*(?:React\.)?(?:ElementType|keyof\s+(?:React\.)?(?:JSX\b|HTMLElementTagNameMap))/;
/** `"h1"`, `<h1>`, and the start of `h${level}`. `"h" + level` has `"h"`. */
const TAG = /["'`]([a-z][a-z\d]*)["'`]|<([a-z][a-z\d]*)(?=[\s/>])|`(h)\$\{/g;
/** `<motion.p>`, `jsx(motion.p, {})` and `styled.p`. */
const MEMBER_TAG =
  /(?:[<(]\s*[\w$]+|\b(?:motion|styled))\.([a-z][a-z\d]*)|\.(h[1-6])\b/g;

/** Every name in a text, such as `bg-card`, `--border` or `cardForeground`. */
export function namesIn(text: string): Set<string> {
  return new Set(text.match(NAME));
}

const wordCache = new Map<string, readonly string[]>();
const MAX_CACHED_WORDS = 200_000;

/**
 * `bg-card` has the words `bg` and `card`. `cardForeground` has `card` and
 * `foreground`, and is a word itself.
 */
export function wordsOf(name: string): readonly string[] {
  const known = wordCache.get(name);
  if (known) return known;
  const words = new Set<string>();
  for (const part of name.split(/[-_]+/)) {
    if (part === "") continue;
    words.add(part.toLowerCase());
    if (/[a-z\d][A-Z]/.test(part))
      for (const word of part.split(/(?<=[a-z\d])(?=[A-Z])/))
        words.add(word.toLowerCase());
  }
  if (wordCache.size > MAX_CACHED_WORDS) wordCache.clear();
  const found = [...words];
  wordCache.set(name, found);
  return found;
}

/**
 * The first words of the theme variables that Tailwind's utilities read. A class
 * has only the words after them: `bg-card` reads `--color-card`.
 */
const NAMESPACES = [
  "accent-color",
  "animate",
  "aspect",
  "backdrop-blur",
  "backdrop-brightness",
  "backdrop-contrast",
  "backdrop-grayscale",
  "backdrop-hue-rotate",
  "backdrop-invert",
  "backdrop-opacity",
  "backdrop-saturate",
  "backdrop-sepia",
  "background-color",
  "background-image",
  "blur",
  "border-color",
  "border-spacing",
  "border-width",
  "box-shadow-color",
  "breakpoint",
  "brightness",
  "caret-color",
  "color",
  "columns",
  "container",
  "content",
  "contrast",
  "cursor",
  "divide-color",
  "divide-width",
  "drop-shadow",
  "drop-shadow-color",
  "ease",
  "fill",
  "flex-basis",
  "font",
  "font-size",
  "font-weight",
  "gap",
  "gradient-color-stop-positions",
  "grayscale",
  "grid-auto-columns",
  "grid-auto-rows",
  "grid-column",
  "grid-column-end",
  "grid-column-start",
  "grid-row",
  "grid-row-end",
  "grid-row-start",
  "grid-template-columns",
  "grid-template-rows",
  "height",
  "hue-rotate",
  "inset",
  "inset-ring",
  "inset-shadow",
  "invert",
  "leading",
  "letter-spacing",
  "line-clamp",
  "line-height",
  "list-style-image",
  "list-style-type",
  "margin",
  "max-height",
  "max-width",
  "min-height",
  "min-width",
  "object-position",
  "opacity",
  "order",
  "outline-color",
  "outline-offset",
  "outline-width",
  "padding",
  "perspective",
  "perspective-origin",
  "placeholder-color",
  "radius",
  "ring-color",
  "ring-offset-color",
  "ring-offset-width",
  "ring-width",
  "rotate",
  "saturate",
  "scale",
  "scroll-margin",
  "scroll-padding",
  "sepia",
  "shadow",
  "size",
  "skew",
  "space",
  "spacing",
  "stroke",
  "stroke-width",
  "text",
  "text-color",
  "text-decoration-color",
  "text-decoration-thickness",
  "text-indent",
  "text-shadow",
  "text-shadow-color",
  "text-underline-offset",
  "tracking",
  "transform-origin",
  "transition-delay",
  "transition-duration",
  "transition-property",
  "translate",
  "width",
  "z-index",
];

/**
 * Tokens that apply without a name in any class. Tailwind reads `--default-*`
 * and `--spacing` by itself. Its base styles read the two font families, and
 * its utilities pass values to each other in `--tw-*`. A name with a star
 * removes tokens.
 */
export function appliesUnnamed(token: string): boolean {
  return (
    token.includes("*") ||
    /^--(default-|tw-|spacing$|font-(sans|mono)(--|$))/.test(token)
  );
}

/** `--text-page` for `--text-page--line-height`. The token itself otherwise. */
export function baseToken(token: string): string {
  const split = token.indexOf("--", 2);
  return split === -1 ? token : token.slice(0, split);
}

/**
 * A file names a token when it has all the words of one of these lists. A number
 * may come from a loop, as in `var(--chart-${index})`, so it only counts when
 * there is no other word.
 */
export function tokenWords(token: string): string[][] {
  const name = token.slice(2);
  const rests = NAMESPACES.filter((space) => name.startsWith(`${space}-`)).map(
    (space) => name.slice(space.length + 1),
  );
  const lists = [name, ...rests].map((text) => {
    const words = wordsOf(text);
    const named = words.filter((word) => !/^\d+$/.test(word));
    return named.length > 0 ? named : [...words];
  });
  // `rounded` reads `--radius`, and `container` reads every breakpoint.
  if (name === "radius") lists.push(["rounded"]);
  if (name.startsWith("breakpoint-")) lists.push(["container"]);
  return lists.filter((words) => words.length > 0);
}

export function hasAll(
  words: ReadonlySet<string>,
  wanted: readonly string[],
): boolean {
  return wanted.every(
    (word) =>
      words.has(word) ||
      splitsOf(word).some(([start, end]) => words.has(start) && words.has(end)),
  );
}

/** Code has many names of one letter, and they would complete every word. */
const MIN_PIECE = 2;
const splitCache = new Map<string, readonly (readonly [string, string])[]>();

/**
 * The two pieces that code can join to a word, as in `"bg-cran" + "berry"`. The
 * class works when another file has its whole name.
 */
export function splitsOf(word: string): readonly (readonly [string, string])[] {
  let splits = splitCache.get(word);
  if (!splits) {
    splits = Array.from(
      { length: Math.max(0, word.length - 2 * MIN_PIECE + 1) },
      (_, index) => {
        const at = index + MIN_PIECE;
        return [word.slice(0, at), word.slice(at)] as const;
      },
    );
    if (splitCache.size > MAX_CACHED_WORDS) splitCache.clear();
    splitCache.set(word, splits);
  }
  return splits;
}
