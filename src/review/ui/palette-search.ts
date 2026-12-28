/** Which commands match, and in which order. */
import type { LucideIcon } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { ItemGroup } from "../items";
import { SHOWN_STATUSES, type ShownStatus } from "./status";

export type PickEvent = MouseEvent | KeyboardEvent;

const KINDS = [
  ["item", "Items", "@"],
  ["story", "Stories", "#"],
  ["page", "Site pages", "/"],
  ["step", "Review steps", "!"],
  ["command", "Commands", ">"],
] as const;
type Kind = (typeof KINDS)[number][0];

export interface Command {
  /** Different for every command. */
  id: string;
  kind: Kind;
  group: string;
  name: string;
  icon: LucideIcon | null;
  /** Shown at the right, such as a status. */
  note?: string;
  /** Words that find the command and do not show. */
  more?: string;
  keys?: string;
  /** Only for items. */
  status?: ShownStatus;
  itemGroup?: ItemGroup;
  design?: string;
  /** The result can join the previews on the canvas. */
  canAdd?: boolean;
  /** It is on the canvas now. */
  isOn?: boolean;
  /** Gets the event only when the result should join the others. */
  run: (event?: PickEvent) => void;
}

/** A filter is a result too. Choosing one narrows the list. */
export interface Filter {
  by: "kind" | "status" | "group";
  name: string;
  /** Typed first, it is the short way to the filter. */
  mark?: string;
  test: (command: Command) => boolean;
}

export type Result =
  | { type: "command"; command: Command }
  | { type: "filter"; filter: Filter; count: number };

const KIND_FILTERS: Filter[] = KINDS.map(([kind, name, mark]) => ({
  by: "kind",
  name,
  mark,
  test: (command) => command.kind === kind,
}));

export const filterFor = (mark: string | undefined): Filter | undefined =>
  mark === undefined
    ? undefined
    : KIND_FILTERS.find((filter) => filter.mark === mark);

const distinct = <T>(list: readonly (T | undefined)[]): T[] => [
  ...new Set(list.filter((value) => value !== undefined)),
];

/** The filters that would still narrow the list. Each kind applies once. */
function openFilters(
  commands: readonly Command[],
  active: readonly Filter[],
): Extract<Result, { type: "filter" }>[] {
  const statuses = distinct(commands.map(({ status }) => status));
  const groups = distinct(commands.map(({ itemGroup }) => itemGroup));
  const all: Filter[] = [
    ...statuses.map((status): Filter => ({
      by: "status",
      name: SHOWN_STATUSES[status],
      test: (command) => command.status === status,
    })),
    ...KIND_FILTERS,
    ...groups.map((group): Filter => ({
      by: "group",
      name: group,
      test: (command) => command.itemGroup === group,
    })),
  ];
  return all
    .filter(({ by }) => active.every((filter) => filter.by !== by))
    .map((filter) => ({
      type: "filter" as const,
      filter,
      count: commands.filter(filter.test).length,
    }))
    .filter(({ count }) => count > 0 && count < commands.length);
}

export function groupOf(result: Result): string {
  return result.type === "filter" ? "Filters" : result.command.group;
}

export function nameOf(result: Result): string {
  return result.type === "filter" ? result.filter.name : result.command.name;
}

export function keyOf(result: Result): string {
  return result.type === "filter"
    ? `${result.filter.by} ${result.filter.name}`
    : result.command.id;
}

/**
 * A word at the start of the name counts most, then one at the start of a word.
 * Zero when a word is missing.
 */
function rank(result: Result, words: readonly string[]): number {
  if (words.length === 0)
    // The groups of the item list show only when the text matches them.
    return result.type === "filter" && result.filter.by === "group" ? 0 : 1;
  const name = nameOf(result).toLowerCase();
  const more =
    result.type === "filter" ? "filter show only" : (result.command.more ?? "");
  const all = `${name} ${groupOf(result)} ${more}`.toLowerCase();
  if (!words.every((word) => all.includes(word))) return 0;
  const parts = name.split(/\s+/);
  return words.reduce((sum, word) => {
    if (name.startsWith(word)) return sum + 4;
    if (parts.some((part) => part.startsWith(word))) return sum + 3;
    return sum + (name.includes(word) ? 2 : 1);
  }, 0);
}

/** The matches, with the group of the best match first. */
export function searchCommands(
  commands: readonly Command[],
  query: string,
  active: readonly Filter[],
): Result[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const left = commands.filter((command) =>
    active.every(({ test }) => test(command)),
  );
  const results: Result[] = [
    ...openFilters(left, active),
    ...left.map((command) => ({ type: "command" as const, command })),
  ];
  const groups = new Map<string, { result: Result; score: number }[]>();
  for (const result of results) {
    const score = rank(result, words);
    if (score === 0) continue;
    const group = groupOf(result);
    groups.set(group, [...(groups.get(group) ?? []), { result, score }]);
  }
  const best = (list: { score: number }[]) =>
    Math.max(...list.map(({ score }) => score));
  return [...groups.values()]
    .sort((a, b) => best(b) - best(a))
    .flatMap((list) =>
      list.sort((a, b) => b.score - a.score).map(({ result }) => result),
    );
}
