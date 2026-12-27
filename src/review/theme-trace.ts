/** Finds the parts of the theme that an item depends on. */
import { sha256 } from "../core/transaction";
import {
  appliesUnnamed,
  baseToken,
  hasAll,
  splitsOf,
  type TagNames,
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
  /** Every word in their scripts, one set for each file. */
  words?: readonly ReadonlySet<string>[];
  /** The `data-*` attributes that their scripts name. */
  attributes?: ReadonlySet<string>;
  /**
   * Whether they can set attributes that they do not name whole: "joined" when a
   * script puts names together from its words, and "any" when one of the
   * packages was not read.
   */
  otherAttributes?: "none" | "joined" | "any";
  tags?: TagNames;
}

export interface ItemNames {
  /** From the item's files and from `.storybook`, for `theme.vocabulary`. */
  words: ReadonlySet<string>;
  /**
   * Whether the files have this whole name of `theme.names`, or can join it.
   * Two files that have nothing to do with each other can have all its words, so
   * `words` alone says too much. Left out, they decide.
   */
  canName?: (name: string) => boolean;
  /**
   * The same together with the files that Git ignores. It decides only about a
   * name that no component has and a page has, because 0.5.0-rc.2 did not look
   * into those files, and `traceEarlier` has to have every part of `trace`.
   */
  canNameWithIgnored?: (name: string) => boolean;
  /** The same for an attribute of `theme.attributes`. */
  canSet?: (attribute: string) => boolean;
  /** The same for a tag of `SelectorNeeds`, also through packages. */
  canRender?: (tag: string) => boolean;
  packages: readonly PackageNames[];
  /**
   * Packages that an index file passes on. As with `canNameWithIgnored`, they
   * decide only about names that 0.5.0-rc.2 counted for every item.
   */
  passedPackages?: readonly PackageNames[];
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
  /** Every class, utility and animation. */
  names: ReadonlySet<string>;
  attributes: ReadonlySet<string>;
  trace: (names: ItemNames) => TracedTheme;
  /**
   * By the rules of 0.5.0-rc.2, where a class that only a page names and a rule
   * for an attribute counted for every item. It has every part that `trace` has.
   * An approval from then has these hashes.
   */
  traceEarlier: (names: ItemNames) => TracedTheme;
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
 * When no item does, `elsewhere` says whether another file of the app does. Then
 * it counts only for an item that can put the name together, or whose packages
 * can. When no file names it, a library or a decorator can still use it, so it
 * counts for every item. `knownAttribute` says whether any file of the app names
 * an attribute such as `data-kind`, and the same follows from it.
 *
 * A page can put a component inside an element with such a name. So the name
 * only keeps out a part that styles the element itself: `.hero .card` counts for
 * an item with `card`, `.hero h1` for one that can render `h1`, and `.hero > *`
 * for every item. The elements inside also get the tokens that the element sets,
 * so those count wherever they are read.
 */
export function createThemeTracer({
  sheets,
  known,
  elsewhere = () => false,
  knownAttribute = () => false,
  global,
}: {
  sheets: readonly ThemeSheet[];
  known: (name: string) => boolean;
  elsewhere?: (name: string) => boolean;
  knownAttribute?: (name: string) => boolean;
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
  const utilitiesAround = parts.map(({ part }) =>
    part.gates.flatMap((gate) =>
      gate.kind === "utility" && gate.isAround ? [gateNumber(gate)] : [],
    ),
  );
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
  const needed = selectors.flat(2);
  const classes = new Map(
    [...new Set(needed.flatMap((needs) => needs.classes))].map((name) => {
      const isKnown = known(name);
      const isElsewhere = !isKnown && elsewhere(name);
      return [name, { words: wordsOf(name), isKnown, isElsewhere }] as const;
    }),
  );
  /** `dataset.kind` sets `data-kind`, so the word "data" says nothing. */
  const attributes = new Map(
    [...new Set(needed.flatMap((needs) => needs.attributes))].map((name) => {
      const words = wordsOf(name.slice("data-".length));
      return [
        name,
        { words, isKnown: words.length > 0 && knownAttribute(name) },
      ] as const;
    }),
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
  /** Utilities and animations that only another file of the app names. */
  const pageGates = new Set(
    always.gates.filter((index) => {
      const { gate } = gates[index]!;
      return !global.names.has(gate.name) && elsewhere(startOf(gate));
    }),
  );

  const vocabulary = new Set(
    [
      ...tokens.flatMap(({ words }) => words.flat()),
      ...gates.flatMap(({ words }) => words),
      ...[...classes.values(), ...attributes.values()].flatMap(
        ({ words }) => words,
      ),
    ].flatMap((word) => [word, ...splitsOf(word).flat()]),
  );

  /** What a package names of this theme. Most packages name nothing of it. */
  const found = new Map<
    PackageNames,
    {
      tokens: number[];
      classes: string[];
      /** What it could put together from its words. */
      possible: { classes: string[]; attributes: string[]; gates: number[] };
    }
  >();
  const themeNames = [...classes.keys(), ...gates.map(({ gate }) => gate.name)];
  function readPackage(entry: PackageNames) {
    let names = found.get(entry);
    if (!names) {
      names = {
        tokens: [...entry.tokens].flatMap(readTokens),
        classes: themeNames.filter((name) => entry.classes.has(name)),
        possible: {
          classes: [...classes].flatMap(([name, { words, isElsewhere }]) =>
            isElsewhere && (entry.classes.has(name) || hasWords(entry, words))
              ? [name]
              : [],
          ),
          attributes: [...attributes].flatMap(([name, { words, isKnown }]) =>
            isKnown && canPackageSet(entry, name, words) ? [name] : [],
          ),
          gates: [...pageGates].filter((index) => {
            const { gate, words } = gates[index]!;
            return entry.classes.has(gate.name) || hasWords(entry, words);
          }),
        },
      };
      found.set(entry, names);
    }
    return names;
  }

  function countParts(
    {
      words,
      packages,
      canName,
      canNameWithIgnored = () => false,
      canSet,
      canRender = () => true,
      passedPackages = [],
    }: ItemNames,
    isEarlier: boolean,
  ): Uint8Array {
    const isInFiles = (name: string, wanted: readonly string[]) =>
      canName && !isEarlier && !name.endsWith("*")
        ? canName(name)
        : hasAll(words, wanted);
    const counted = new Uint8Array(parts.length);
    const countedTokens = new Uint8Array(tokens.length);
    const openGates = new Uint8Array(gates.length);
    const inPackages = packages.map(readPackage);
    const possible = [...inPackages, ...passedPackages.map(readPackage)].map(
      (entry) => entry.possible,
    );
    const setByPackages = new Set(inPackages.flatMap(({ classes }) => classes));
    const isSetByPackage = (name: string) => setByPackages.has(name);
    const inWords = {
      classes: new Set(possible.flatMap(({ classes }) => classes)),
      attributes: new Set(possible.flatMap(({ attributes }) => attributes)),
    };
    const isClassPossible = remember((name) => {
      const entry = classes.get(name);
      if (!entry?.isKnown && (isEarlier || !entry?.isElsewhere)) return true;
      return (
        isInFiles(name, entry.words) ||
        isSetByPackage(name) ||
        inWords.classes.has(name) ||
        (entry.isElsewhere && canNameWithIgnored(name))
      );
    });
    const isAttributePossible = remember((name) => {
      const entry = attributes.get(name);
      if (isEarlier || !entry?.isKnown) return true;
      return (
        (canSet ? canSet(name) : hasAll(words, entry.words)) ||
        inWords.attributes.has(name)
      );
    });

    // Recursion could go as deep as the theme has tokens.
    const queue: number[] = [];
    const check = (index: number) => {
      if (counted[index]) return;
      const token = partTokens[index]!;
      if (token !== null && !countedTokens[token]) return;
      const isOpen = named[index]!.every(
        (gate) =>
          openGates[gate] ||
          (pageGates.has(gate) &&
            (token !== null || utilitiesAround[index]!.includes(gate))),
      );
      if (!isOpen) return;
      const isReached = selectors[index]!.every((needs) =>
        needs.some(({ classes: wanted, attributes: set, subject, tag }) => {
          const canBeAround = (name: string, own: readonly string[]) =>
            token !== null ||
            (!own.includes(name) && (tag === null || canRender(tag)));
          return (
            wanted.every(
              (name) =>
                isClassPossible(name) ||
                (!classes.get(name)?.isKnown &&
                  canBeAround(name, subject.classes)),
            ) &&
            set.every(
              (name) =>
                isAttributePossible(name) ||
                canBeAround(name, subject.attributes),
            )
          );
        }),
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

    for (const index of always.gates)
      if (
        isEarlier ||
        !pageGates.has(index) ||
        canNameWithIgnored(gates[index]!.gate.name)
      )
        openGate(index);
    for (const entry of possible) entry.gates.forEach(openGate);
    gates.forEach(({ gate, words: wanted }, index) => {
      if (isInFiles(gate.name, wanted) || isSetByPackage(gate.name))
        openGate(index);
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
    names: new Set(themeNames),
    attributes: new Set(attributes.keys()),
    trace: (names) => describe(countParts(names, false)),
    traceEarlier: (names) => describe(countParts(names, true)),
    all: () => describe(new Uint8Array(parts.length).fill(1)),
  };
}

type Words = ReadonlySet<string>;
type NamedGate = Exclude<Gate, { kind: "selectors" }>;

/** `tab-` for the utility `tab-*`. */
const startOf = ({ name }: NamedGate): string => name.replace(/\*$/, "");

/** The words can be in different files, because one can import the other. */
const hasWords = (
  { words = [] }: PackageNames,
  wanted: readonly string[],
): boolean => wanted.every((word) => words.some((file) => file.has(word)));

function canPackageSet(
  entry: PackageNames,
  attribute: string,
  words: readonly string[],
): boolean {
  const { attributes, otherAttributes = "none" } = entry;
  switch (otherAttributes) {
    case "any":
      return true;
    case "joined":
      return hasWords(entry, words) || !!attributes?.has(attribute);
    case "none":
      return !!attributes?.has(attribute);
    default: {
      const _exhaustive: never = otherAttributes;
      return _exhaustive;
    }
  }
}

function remember(decide: (name: string) => boolean) {
  const known = new Map<string, boolean>();
  return (name: string): boolean => {
    let found = known.get(name);
    if (found === undefined) {
      found = decide(name);
      known.set(name, found);
    }
    return found;
  };
}

const isNamed = (gate: Gate): gate is NamedGate => gate.kind !== "selectors";
