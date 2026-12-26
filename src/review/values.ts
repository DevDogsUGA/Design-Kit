/**
 * Reads values from a file or a request. Each function returns a new value with
 * only the known fields, or null when a field is wrong.
 */
import type { ColorScheme } from "../theme/types";
import type { Question } from "./choices";
import type { CheckIssue, Choice, VariationKey } from "./contract";
import { DEVICE_IDS, type Device, type DeviceSize } from "./project";

const MAX_ID_LENGTH = 300;
const MAX_TEXT_LENGTH = 2000;
const MAX_KEPT_DESIGNS = 50;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value of a key that the record itself has. An id can be "constructor". */
export function own<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Reads every value of a record. Null when one of them is wrong. */
export function readRecord<T>(
  value: unknown,
  read: (value: unknown, key: string) => T | null,
): Record<string, T> | null {
  if (!isRecord(value)) return null;
  const entries: [string, T][] = [];
  for (const [key, entry] of Object.entries(value)) {
    const result = read(entry, key);
    if (result === null) return null;
    entries.push([key, result]);
  }
  return Object.fromEntries(entries);
}

export function readList<T>(
  value: unknown,
  read: (value: unknown) => T | null,
): T[] | null {
  if (!Array.isArray(value)) return null;
  const list: T[] = [];
  for (const entry of value) {
    const result = read(entry);
    if (result === null) return null;
    list.push(result);
  }
  return list;
}

/** An id, a slug or the name of a rule. */
export function readId(value: unknown): string | null {
  return typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= MAX_ID_LENGTH
    ? value
    : null;
}

/** The name and the options of a decision. */
export function readQuestion(value: Record<string, unknown>): Question | null {
  const readText = (text: unknown) => (typeof text === "string" ? text : null);
  const options = readRecord(value.options, readText);
  // Without the names, the question differs from the current one. It opens again,
  // and the rest of the file still counts.
  const designs = readRecord(value.designs ?? {}, readText);
  const items = readList(value.items, readId);
  const { name, description } = value;
  return typeof name === "string" &&
    (description === undefined || typeof description === "string") &&
    items &&
    options &&
    designs
    ? {
        name,
        ...(description !== undefined && { description }),
        ...{ items, options, designs },
      }
    : null;
}

export function isDevice(value: unknown): value is Device {
  return DEVICE_IDS.some((id) => id === value);
}

export function readDevices(value: unknown): Record<Device, DeviceSize> | null {
  if (!isRecord(value)) return null;
  const [desktop, tablet, phone] = [
    readSize(value.desktop),
    readSize(value.tablet),
    readSize(value.phone),
  ];
  return desktop && tablet && phone ? { desktop, tablet, phone } : null;
}

function readSize(value: unknown): DeviceSize | null {
  if (!isRecord(value)) return null;
  const { width, height } = value;
  const isLength = (length: unknown): length is number =>
    typeof length === "number" && Number.isInteger(length) && length > 0;
  return isLength(width) && isLength(height) ? { width, height } : null;
}

function isColorScheme(value: unknown): value is ColorScheme {
  return value === "light" || value === "dark";
}

export function isVariationKey(value: unknown): value is VariationKey {
  if (readId(value) === null || typeof value !== "string") return false;
  const [story, device, theme, ...rest] = value.split("/");
  return (
    !!story && isDevice(device) && isColorScheme(theme) && rest.length === 0
  );
}

export function readVariationKey(value: unknown): VariationKey | null {
  return isVariationKey(value) ? value : null;
}

/** The rules decide whether the designs exist and the shares add up. */
export function readChoice(value: unknown): Choice | null {
  if (!isRecord(value)) return null;
  const { as } = value;
  const keep = readList(value.keep, readId);
  const split = readRecord(value.split, (share) =>
    typeof share === "number" && Number.isFinite(share) ? share : null,
  );
  if (!keep || !split || keep.length > MAX_KEPT_DESIGNS) return null;
  if (as !== null && as !== "prop" && as !== "test") return null;
  return { keep, as, split };
}

/** Shortens a long text, because axe can quote a large part of the page. */
export function readIssue(value: unknown): CheckIssue | null {
  if (!isRecord(value)) return null;
  const rule = readId(value.rule);
  const { text, target } = value;
  if (rule === null || typeof text !== "string") return null;
  if (target !== undefined && typeof target !== "string") return null;
  return {
    rule,
    text: text.slice(0, MAX_TEXT_LENGTH),
    ...(target !== undefined && { target: target.slice(0, MAX_TEXT_LENGTH) }),
  };
}
