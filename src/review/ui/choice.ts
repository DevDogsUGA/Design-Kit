/** Changes to a design choice, before the studio sends it. */
import type { Choice, Design } from "../contract";

/** Shares that add up to 100. The first designs get what is left over. */
export function evenSplit(keep: readonly string[]): Record<string, number> {
  const base = Math.floor(100 / keep.length);
  const rest = 100 - base * keep.length;
  return Object.fromEntries(
    keep.map((design, index) => [design, base + (index < rest ? 1 : 0)]),
  );
}

/** The kept designs are in the order of `designs`. Null when none is left. */
export function keepDesigns(
  keep: readonly string[],
  as: Choice["as"],
  designs: readonly Pick<Design, "id">[],
): Choice | null {
  const kept = designs.map(({ id }) => id).filter((id) => keep.includes(id));
  if (kept.length === 0) return null;
  if (kept.length === 1) return { keep: kept, as: null, split: {} };
  return { keep: kept, as, split: as === "test" ? evenSplit(kept) : {} };
}

export function toggleDesign(
  choice: Choice | null,
  design: string,
  designs: readonly Pick<Design, "id">[],
): Choice | null {
  const keep = choice?.keep ?? [];
  return keepDesigns(
    keep.includes(design)
      ? keep.filter((other) => other !== design)
      : [...keep, design],
    choice?.as ?? null,
    designs,
  );
}

/**
 * Gives one design a share. The others divide the rest in their current
 * proportions, and each keeps at least 1 percent.
 */
export function withShare(
  split: Readonly<Record<string, number>>,
  design: string,
  percent: number,
): Record<string, number> {
  const others = Object.entries(split).filter(([id]) => id !== design);
  const share = Math.max(1, Math.min(100 - others.length, Math.round(percent)));
  const total = others.reduce((sum, [, value]) => sum + value, 0);
  const next: Record<string, number> = { [design]: share };
  let left = 100 - share;
  others.forEach(([id, value], index) => {
    const after = others.length - index - 1;
    const wanted = Math.round(((100 - share) * value) / total);
    const part = after > 0 ? Math.max(1, Math.min(left - after, wanted)) : left;
    next[id] = part;
    left -= part;
  });
  // The order of the designs stays the same.
  return Object.fromEntries(
    Object.keys(split).map((id) => [id, next[id] ?? 0]),
  );
}
