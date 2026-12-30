/**
 * The libraries that the components of shadcn can build on, as shadcn 4.24.1
 * names them in `--base`. A style starts with that name, such as "base-nova".
 * Each base has the same styles, and "nova" is the default of the kit.
 */
export const SHADCN_BASES = ["base", "radix", "aria", "ui-sdk"] as const;
export type ShadcnBase = (typeof SHADCN_BASES)[number];

export const DEFAULT_STYLE = "nova";

/** Names for people. */
export const BASE_NAMES: Readonly<Record<ShadcnBase, string>> = {
  base: "Base UI",
  radix: "Radix",
  aria: "React Aria",
  "ui-sdk": "UI SDK",
};

/** What a component of each base imports. */
const BASE_PACKAGES: Readonly<Record<ShadcnBase, RegExp>> = {
  base: /^@base-ui(-components)?\/react(\/|$)/,
  radix: /^(@radix-ui\/|radix-ui(\/|$))/,
  aria: /^react-aria-components(\/|$)/,
  "ui-sdk": /^@ui-sdk\/react(\/|$)/,
};

/** The registry of stories has a folder for each of these. */
export type StoryBase = Exclude<ShadcnBase, "ui-sdk">;

export const hasStories = (base: ShadcnBase): base is StoryBase =>
  base !== "ui-sdk";

/** The base of a style. The older styles without one, "new-york" and "default", use Radix. */
export function readBase(style: string): ShadcnBase {
  const name = style.toLowerCase();
  return SHADCN_BASES.find((base) => name.startsWith(`${base}-`)) ?? "radix";
}

/** The base that has this package. Null for any other import. */
export function findImportedBase(specifier: string): ShadcnBase | null {
  return (
    SHADCN_BASES.find((base) => BASE_PACKAGES[base].test(specifier)) ?? null
  );
}

/**
 * The bases that an app can be on when its files import `found`. The Radix and
 * Aria forms of shadcn's combobox import Base UI, so Base UI next to another
 * base says nothing.
 */
export function mainBases(found: ReadonlySet<ShadcnBase>): ShadcnBase[] {
  const others = SHADCN_BASES.filter(
    (base) => base !== "base" && found.has(base),
  );
  return others.length > 0 ? others : found.has("base") ? ["base"] : [];
}
