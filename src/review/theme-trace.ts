/** Finds the parts of the theme that an item depends on. */
import { sha256 } from "../core/transaction";
import {
  appliesUnnamed,
  baseToken,
  hasAll,
  splitsOf,
  tokenWords,
  wordsOf,
} from "./theme-names";
import type { Gate, ThemePart } from "./theme-parts";

/** One style sheet of the theme. */
export interface ThemeSheet {
  file: string;
  parts: readonly ThemePart[];
  /** The files behind the paths of a part. */
  filesOf: (part: ThemePart) => readonly string[];
}

/** What packages in node_modules do by name. */
export interface PackageNames {
  /** Custom properties that they read. */
  tokens: ReadonlySet<string>;
  /** Classes that they set, and animations that they start. */
  classes: ReadonlySet<string>;
}

export interface ItemNames {
  /** From the item's files and from `.storybook`, for `theme.vocabulary`. */
  words: ReadonlySet<string>;
  packages: readonly PackageNames[];
}

export interface TracedTheme {
  /** By file. A style sheet without a part that counts is not here. */
  hashes: ReadonlyMap<string, string>;
  /** Fonts, images and plugins that a part names. */
  files: readonly string[];
}

export interface ThemeTracer {
  /** The only words that matter. */
  vocabulary: ReadonlySet<string>;
  trace: (names: ItemNames) => TracedTheme;
  /** The whole theme, for a page that shows it. */
  all: () => TracedTheme;
}

/** Numbers of parts, and what one part leads to. */
interface Links {
  tokens: number[];
  gates: number[];
  sheets: number[];
}

/** What the packages that the theme loads do. They apply to every item. */
export interface GlobalNames {
  /** Custom properties that they read. */
  tokens: Iterable<string>;
  /** Words in `theme(colors.gray.500)`, one set for each call. */
  calls: readonly ReadonlySet<string>[];
  /** Every name in their style sheets. One can be an animation. */
  names: ReadonlySet<string>;
}

/**
 * `known` says whether an item names exactly this class, utility or animation.
 * For the utility `tab-*` it gets `tab-`, and says whether a name starts so.
 * When no item does, a library or a decorator can still use it, so it counts for
 * every item.
 */
export function createThemeTracer({
  sheets,
  known,
  global,
}: {
  sheets: readonly ThemeSheet[];
  known: (name: string) => boolean;
  global: GlobalNames;
}): ThemeTracer {
  const parts = sheets.flatMap((sheet, index) =>
    sheet.parts.map((part) => ({ part, sheet: index })),
  );
  const tokens = [
    ...new Set(parts.flatMap(({ part }) => part.token ?? [])),
  ].map((name) => ({
    name,
    words: tokenWords(baseToken(name)),
    parts: [] as number[],
  }));
  const tokenNumbers = new Map(tokens.map(({ name }, index) => [name, index]));
  /** `--text-page` also stands for `--text-page--line-height`. */
  const tokensOf = new Map<string, number[]>();
  tokens.forEach(({ name }, index) => {
    for (const key of new Set([name, baseToken(name)]))
      tokensOf.set(key, [...(tokensOf.get(key) ?? []), index]);
  });

  // ---- Utilities, animations, and the parts behind them

  const gates: { gate: NamedGate; words: string[]; parts: number[] }[] = [];
  const gateNumbers = new Map<string, number>();
  const gateNumber = (gate: NamedGate): number => {
    const key = `${gate.kind} ${gate.name}`;
    let found = gateNumbers.get(key);
    if (found === undefined) {
      found = gates.length;
      gateNumbers.set(key, found);
      gates.push({ gate, words: [...wordsOf(startOf(gate))], parts: [] });
    }
    return found;
  };
  const selectors = parts.map(({ part }) =>
    part.gates.flatMap((gate) =>
      gate.kind === "selectors" ? [gate.needs] : [],
    ),
  );
  const named = parts.map(({ part }) =>
    part.gates.flatMap((gate) => (isNamed(gate) ? [gateNumber(gate)] : [])),
  );
  named.forEach((numbers, index) => {
    for (const number of numbers) gates[number]!.parts.push(index);
  });
  const keyframes = new Map(
    gates.flatMap(({ gate }, index) =>
      gate.kind === "keyframes" ? [[gate.name, index] as const] : [],
    ),
  );

  const partTokens = parts.map(({ part }, index) => {
    if (part.token === null) return null;
    const number = tokenNumbers.get(part.token)!;
    tokens[number]!.parts.push(index);
    return number;
  });
  const classes = new Map(
    selectors
      .flat(3)
      .map((name) => [name, { words: wordsOf(name), isKnown: known(name) }]),
  );

  const isNamedBy = (lists: readonly (readonly string[])[], words: Words) =>
    lists.some((list) => hasAll(words, list));
  function readTokens(name: string): number[] {
    if (!name.endsWith("*")) return tokensOf.get(name) ?? [];
    const start = name.slice(0, -1);
    return tokens.flatMap((token, index) =>
      token.name.startsWith(start) ? [index] : [],
    );
  }
  const sheetNumbers = new Map(sheets.map(({ file }, index) => [file, index]));
  const links = parts.map(({ part, sheet }): Links => {
    const applied = new Set(part.applies);
    return {
      tokens: [
        ...part.reads.flatMap(readTokens),
        ...(applied.size > 0
          ? tokens.flatMap(({ words }, index) =>
              isNamedBy(words, applied) ? [index] : [],
            )
          : []),
      ],
      gates: [
        ...part.animates.flatMap((name) => keyframes.get(name) ?? []),
        ...(applied.size > 0
          ? gates.flatMap(({ gate, words }, index) =>
              gate.kind === "utility" && hasAll(applied, words) ? [index] : [],
            )
          : []),
      ],
      sheets: part.isImport
        ? sheets[sheet]!.filesOf(part).flatMap(
            (file) => sheetNumbers.get(file) ?? [],
          )
        : [],
    };
  });

  /** Animations that another part of the theme starts. */
  const started = new Set(
    links.flatMap((link, index) =>
      link.gates.filter((gate) => !named[index]!.includes(gate)),
    ),
  );
  /** What counts for every item, whatever its files name. */
  const always = {
    tokens: tokens.flatMap(({ name, words }, index) =>
      appliesUnnamed(name) ||
      global.calls.some((call) => isNamedBy(words, call))
        ? [index]
        : [],
    ),
    gates: gates.flatMap(({ gate }, index) =>
      gate.kind === "keyframes"
        ? global.names.has(gate.name) ||
          !(started.has(index) || known(gate.name))
          ? [index]
          : []
        : known(startOf(gate))
          ? []
          : [index],
    ),
  };
  for (const name of global.tokens) always.tokens.push(...readTokens(name));

  const vocabulary = new Set(
    [
      ...tokens.flatMap(({ words }) => words.flat()),
      ...gates.flatMap(({ words }) => words),
      ...[...classes.values()].flatMap(({ words }) => words),
    ].flatMap((word) => [word, ...splitsOf(word).flat()]),
  );

  /** What a package names of this theme. Most packages name nothing of it. */
  const found = new Map<
    PackageNames,
    { tokens: number[]; classes: string[] }
  >();
  const themeNames = [...classes.keys(), ...gates.map(({ gate }) => gate.name)];
  function readPackage(entry: PackageNames) {
    let names = found.get(entry);
    if (!names) {
      names = {
        tokens: [...entry.tokens].flatMap(readTokens),
        classes: themeNames.filter((name) => entry.classes.has(name)),
      };
      found.set(entry, names);
    }
    return names;
  }

  function countParts({ words, packages }: ItemNames): Uint8Array {
    const counted = new Uint8Array(parts.length);
    const countedTokens = new Uint8Array(tokens.length);
    const openGates = new Uint8Array(gates.length);
    const inPackages = packages.map(readPackage);
    const setByPackages = new Set(inPackages.flatMap(({ classes }) => classes));
    const isSetByPackage = (name: string) => setByPackages.has(name);
    const possible = new Map<string, boolean>();
    const isPossible = (name: string) => {
      let found = possible.get(name);
      if (found === undefined) {
        const entry = classes.get(name);
        found =
          !entry?.isKnown || hasAll(words, entry.words) || isSetByPackage(name);
        possible.set(name, found);
      }
      return found;
    };

    // Recursion could go as deep as the theme has tokens.
    const queue: number[] = [];
    const check = (index: number) => {
      if (counted[index]) return;
      const token = partTokens[index]!;
      if (token !== null && !countedTokens[token]) return;
      if (!named[index]!.every((gate) => openGates[gate])) return;
      const isReached = selectors[index]!.every((needs) =>
        needs.some((list) => list.every(isPossible)),
      );
      if (!isReached) return;
      counted[index] = 1;
      queue.push(index);
    };
    const countToken = (number: number) => {
      if (countedTokens[number]) return;
      countedTokens[number] = 1;
      tokens[number]!.parts.forEach(check);
    };
    const openGate = (number: number) => {
      if (openGates[number]) return;
      openGates[number] = 1;
      gates[number]!.parts.forEach(check);
    };

    always.gates.forEach(openGate);
    gates.forEach(({ gate, words: wanted }, index) => {
      if (hasAll(words, wanted) || isSetByPackage(gate.name)) openGate(index);
    });
    always.tokens.forEach(countToken);
    tokens.forEach(({ words: lists }, index) => {
      if (isNamedBy(lists, words)) countToken(index);
    });
    for (const entry of inPackages) entry.tokens.forEach(countToken);
    parts.forEach((_, index) => check(index));
    for (let index = queue.pop(); index !== undefined; index = queue.pop()) {
      links[index]!.tokens.forEach(countToken);
      links[index]!.gates.forEach(openGate);
    }
    leaveOutEmptyImports(counted);
    return counted;
  }

  /** An import of a sheet that gives the item nothing makes no difference. */
  function leaveOutEmptyImports(counted: Uint8Array) {
    const imports = links.flatMap(({ sheets: targets }, index) =>
      targets.length > 0 ? [{ index, targets }] : [],
    );
    for (const { index } of imports) counted[index] = 0;
    const filled = new Set<number>();
    counted.forEach((isCounted, index) => {
      if (isCounted) filled.add(parts[index]!.sheet);
    });
    for (let isDone = false; !isDone;) {
      isDone = true;
      for (const { index, targets } of imports) {
        if (counted[index] || !targets.some((target) => filled.has(target)))
          continue;
        counted[index] = 1;
        filled.add(parts[index]!.sheet);
        isDone = false;
      }
    }
  }

  const results = new Map<string, TracedTheme>();
  /** Many items count the same parts. */
  function describe(counted: Uint8Array): TracedTheme {
    const key = Buffer.from(counted).toString("latin1");
    let found = results.get(key);
    if (!found) {
      const texts = new Map<string, string[]>();
      const files = new Set<string>();
      parts.forEach(({ part, sheet: number }, index) => {
        if (!counted[index]) return;
        const sheet = sheets[number]!;
        const known = texts.get(sheet.file);
        if (known) known.push(part.text);
        else texts.set(sheet.file, [part.text]);
        for (const file of sheet.filesOf(part))
          if (!sheetNumbers.has(file)) files.add(file);
      });
      found = {
        hashes: new Map(
          [...texts].map(([file, lines]) => [file, sha256(lines.join("\n"))]),
        ),
        files: [...files],
      };
      results.set(key, found);
    }
    return found;
  }

  return {
    vocabulary,
    trace: (names) => describe(countParts(names)),
    all: () => describe(new Uint8Array(parts.length).fill(1)),
  };
}

type Words = ReadonlySet<string>;
type NamedGate = Exclude<Gate, { kind: "selectors" }>;

/** `tab-` for the utility `tab-*`. */
const startOf = ({ name }: NamedGate): string => name.replace(/\*$/, "");

const isNamed = (gate: Gate): gate is NamedGate => gate.kind !== "selectors";
