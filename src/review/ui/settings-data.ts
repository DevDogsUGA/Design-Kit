/** Asks the server for the settings, and sends the edits of the person. */
import { PRIVATE_FOLDER } from "../contract";
import type {
  Reopened,
  SettingsAnswer,
  SettingsFile,
  SettingsRequest,
} from "../settings-form";
import { getJson, isRecord, messageOf, postJson } from "./data";

const PATH = `${PRIVATE_FOLDER}/settings`;

export async function loadSettings(): Promise<
  { ok: true; file: SettingsFile } | { ok: false; error: string }
> {
  try {
    const file = await getJson(PATH);
    if (isFile(file)) return { ok: true, file };
    return { ok: false, error: "The review server sent no settings." };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

export async function sendSettings(
  request: SettingsRequest,
): Promise<SettingsAnswer> {
  try {
    const answer = await postJson(PATH, request);
    if (isAnswer(answer)) return answer;
    return { kind: "refused", error: "The review server sent no answer." };
  } catch (error) {
    return { kind: "refused", error: messageOf(error) };
  }
}

/** Null when nobody can say the number now. */
export async function askReopened(
  query: string,
  signal: AbortSignal,
): Promise<Reopened | null> {
  try {
    const answer = await getJson(`${PATH}/reopened?${query}`, signal);
    const reopened = isRecord(answer) ? answer.reopened : null;
    return isRecord(reopened) &&
      typeof reopened.variations === "number" &&
      typeof reopened.items === "number"
      ? { variations: reopened.variations, items: reopened.items }
      : null;
  } catch {
    return null;
  }
}

// The studio's own server wrote both, so one look at each kind is enough.

const isFile = (value: unknown): value is SettingsFile =>
  isRecord(value) &&
  typeof value.version === "string" &&
  Array.isArray(value.problems) &&
  isRecord(value.written);

function isAnswer(value: unknown): value is SettingsAnswer {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "saved":
    case "changed":
      return isFile(value.file);
    case "invalid":
      return Array.isArray(value.problems);
    case "refused":
      return typeof value.error === "string";
    default:
      return false;
  }
}
