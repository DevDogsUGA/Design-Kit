import {
  Component,
  type LucideIcon,
  MonitorCog,
  Moon,
  RotateCcw,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { DEVICE_IDS, type Device, DEVICES } from "../project";
import {
  changesOf,
  countChanges,
  PATH_KEYS,
  type PathKey,
  readThemeChoice,
  rebase,
  type Reopened,
  type Settings,
  type SettingsFile,
  type SettingsProblem,
  THEME_CHOICES,
  type ThemeChoice,
  type UpdateHint,
} from "../settings-form";
import { DEVICE_ICONS } from "./bars";
import { count } from "./context";
import { readSaved, save } from "./saved";
import { askReopened, loadSettings, sendSettings } from "./settings-data";
import { cls, Icon } from "./ui";

// ---- The theme of the studio

const darkQuery = () => matchMedia("(prefers-color-scheme: dark)");
function watchSystem(listener: () => void): () => void {
  const query = darkQuery();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export interface StudioTheme {
  choice: ThemeChoice;
  isDark: boolean;
  choose: (choice: ThemeChoice) => void;
}

/** The browser keeps the choice. "system" follows the operating system. */
export function useStudioTheme(): StudioTheme {
  const [choice, setChoice] = useState(() =>
    readThemeChoice(readSaved("theme"), readSaved("dark")),
  );
  const isSystemDark = useSyncExternalStore(
    watchSystem,
    () => darkQuery().matches,
  );
  return {
    choice,
    isDark: choice === "system" ? isSystemDark : choice === "dark",
    choose: (next) => {
      save("theme", next);
      setChoice(next);
    },
  };
}

const THEME_LOOKS: Record<ThemeChoice, { name: string; icon: LucideIcon }> = {
  system: { name: "System", icon: MonitorCog },
  light: { name: "Light", icon: Sun },
  dark: { name: "Dark", icon: Moon },
};

function ThemeField({ choice, choose }: StudioTheme) {
  const id = useId();
  return (
    <section>
      <h3 id={id}>Studio theme</h3>
      <p>
        The colors of the studio in this browser. The previews keep theirs. It
        applies at once.
      </p>
      <div className="seg" role="radiogroup" aria-labelledby={id}>
        {THEME_CHOICES.map((each) => {
          const { name, icon: Glyph } = THEME_LOOKS[each];
          return (
            <label key={each} className={cls(choice === each && "active")}>
              <input
                type="radio"
                name={id}
                checked={choice === each}
                onChange={() => choose(each)}
              />
              <Glyph />
              {name}
            </label>
          );
        })}
      </div>
    </section>
  );
}

// ---- The fields of design-kit.json

interface Form {
  file: SettingsFile;
  /** What the file has. */
  saved: Settings;
  /** With the edits of the person. */
  settings: Settings;
  edit: (change: Partial<Settings>, field: string) => void;
  problemAt: (field: string) => string | undefined;
}

const SIDES = ["width", "height"] as const;
const DEFAULT_SIZES: Settings["sizes"] = {
  desktop: { width: DEVICES.desktop.width, height: DEVICES.desktop.height },
  tablet: { width: DEVICES.tablet.width, height: DEVICES.tablet.height },
  phone: { width: DEVICES.phone.width, height: DEVICES.phone.height },
};
const isSame = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

function SizeFields({ saved, settings, edit, problemAt }: Form) {
  const id = useId();
  const { sizes } = settings;
  const problems = DEVICE_IDS.flatMap((device) =>
    SIDES.flatMap((side) => {
      const text = problemAt(`review.breakpoints.${device}.${side}`);
      return text === undefined ? [] : [{ device, side, text }];
    }),
  );
  function setSize(device: Device, side: (typeof SIDES)[number], text: string) {
    const length = text === "" ? null : Number(text);
    edit(
      { sizes: { ...sizes, [device]: { ...sizes[device], [side]: length } } },
      `review.breakpoints.${device}.${side}`,
    );
  }
  return (
    <section>
      <h3>
        Preview sizes
        <button
          type="button"
          className="link"
          disabled={isSame(sizes, DEFAULT_SIZES)}
          onClick={() => edit({ sizes: DEFAULT_SIZES }, "review.breakpoints")}
        >
          <RotateCcw />
          Use defaults
        </button>
      </h3>
      <p>
        The studio shows and checks each device in this size. Everyone who
        reviews this app gets these sizes.
      </p>
      <div className="sizes">
        <span />
        <small id={`${id}width`}>Width</small>
        <small id={`${id}height`}>Height</small>
        {DEVICE_IDS.map((device) => {
          const Glyph = DEVICE_ICONS[device];
          return [
            <b key={device} id={id + device}>
              <Glyph />
              {DEVICES[device].name}
            </b>,
            ...SIDES.map((side) => (
              <label key={device + side} className="pixels">
                <input
                  type="number"
                  inputMode="numeric"
                  aria-labelledby={`${id}${device} ${id}${side}`}
                  aria-invalid={problems.some(
                    (problem) =>
                      problem.device === device && problem.side === side,
                  )}
                  value={sizes[device][side] ?? ""}
                  onChange={(event) =>
                    setSize(device, side, event.target.value)
                  }
                />
                px
              </label>
            )),
          ];
        })}
      </div>
      {problems.map(({ device, side, text }) => (
        <p key={device + side} role="alert">
          {text}
        </p>
      ))}
      {!isSame(sizes, saved.sizes) && (
        <ReopenedNotice
          {...{ saved, settings }}
          unknown="Saving opens the approved variations of each changed size again."
        />
      )}
    </section>
  );
}

const TYPING_MS = 300;

/** The server counts with the rules of the review. One save has every edit. */
function ReopenedNotice({
  saved,
  settings: { sizes, colorSchemes },
  unknown,
}: Pick<Form, "saved" | "settings"> & {
  /** The text while nobody knows the number. */
  unknown: string;
}) {
  const query = [
    ...DEVICE_IDS.map(
      (device) => `${device}=${sizes[device].width}x${sizes[device].height}`,
    ),
    ...(colorSchemes && !isSame(colorSchemes, saved.colorSchemes)
      ? [`schemes=${colorSchemes.join(",")}`]
      : []),
  ].join("&");
  const [found, setFound] = useState<{
    query: string;
    reopened: Reopened | null;
  } | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    const timer = setTimeout(() => {
      void askReopened(query, stop.signal).then((reopened) => {
        if (!stop.signal.aborted) setFound({ query, reopened });
      });
    }, TYPING_MS);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [query]);
  const reopened = found?.query === query ? found.reopened : null;
  const isHarmless = reopened?.variations === 0 && reopened.items === 0;
  return (
    <p className={cls(!isHarmless && "noted")} role="status">
      {describeReopened(reopened, unknown)}
    </p>
  );
}

/** `unknown` is the text when nobody knows the number. */
export function describeReopened(
  reopened: Reopened | null,
  unknown: string,
): string {
  if (!reopened) return unknown;
  const { variations, items } = reopened;
  const parts = [
    ...(variations > 0 ? [count(variations, "approved variation")] : []),
    ...(items > 0 ? [count(items, "item")] : []),
  ];
  return parts.length === 0
    ? "Saving opens no approved variation again."
    : `Saving opens ${parts.join(" and ")} again.`;
}

const SCHEMES = [
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
] as const;

function SchemeFields({ saved, settings, edit, problemAt }: Form) {
  const { colorSchemes } = settings;
  const problem = problemAt("colorSchemes");
  const added = (colorSchemes ?? []).filter(
    (scheme) => saved.colorSchemes && !saved.colorSchemes.includes(scheme),
  );
  return (
    <section>
      <h3>Color schemes</h3>
      <p>
        The color schemes of the app. With two, Storybook gets a theme switcher.
      </p>
      <div className="checks" role="group" aria-label="Color schemes">
        {SCHEMES.map(({ id, name }) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={colorSchemes?.includes(id) ?? false}
              onChange={({ target }) => {
                const next = SCHEMES.map((scheme) => scheme.id).filter(
                  (each) =>
                    each === id ? target.checked : colorSchemes?.includes(each),
                );
                // The file can leave the key out, and then stays without it.
                const isMissing = next.length === 0 && !saved.colorSchemes;
                edit({ colorSchemes: isMissing ? null : next }, "colorSchemes");
              }}
            />
            {name}
          </label>
        ))}
      </div>
      {colorSchemes === null && (
        <p>
          The file does not say. Design-Kit looks for a dark theme in the theme
          file.
        </p>
      )}
      {added.length > 0 && (
        <p className="noted">
          The {added.join(" and ")} color scheme needs approvals of its own.
        </p>
      )}
      {colorSchemes &&
        colorSchemes.length > 0 &&
        !isSame(colorSchemes, saved.colorSchemes) && (
          <ReopenedNotice
            {...{ saved, settings }}
            unknown="Saving may open approved variations again."
          />
        )}
      {problem && <p role="alert">{problem}</p>}
    </section>
  );
}

const FOLDERS: Record<PathKey, { name: string; hint: string }> = {
  draft: { name: "Drafts", hint: "Components that nobody has approved." },
  ui: {
    name: "UI components",
    hint: "Base components that pages may import.",
  },
  components: {
    name: "Composed components",
    hint: "Components made from base components.",
  },
  routes: { name: "Pages", hint: "The routes of the app." },
  hooks: { name: "Hooks", hint: "Files named use-*.ts." },
  foundations: {
    name: "Foundations",
    hint: "The Foundations pages and the contrast rules.",
  },
  theme: {
    name: "Theme file",
    hint: "The CSS file with the theme tokens. It may be outside the app.",
  },
};

function FolderFields({ file, saved, settings, edit, problemAt }: Form) {
  const id = useId();
  const { paths } = settings;
  return (
    <section>
      <h3>Folders</h3>
      <p>
        Each path starts at the folder of the app. A new path moves no files.
      </p>
      {PATH_KEYS.map((key) => {
        const { name, hint } = FOLDERS[key];
        const problem = problemAt(`paths.${key}`);
        const isMissing =
          file.missing.includes(key) && paths[key] === saved.paths[key];
        const note = `${id}${key}note`;
        return (
          <div key={key} className="folder">
            <label htmlFor={id + key}>
              {name}
              <small>{hint}</small>
            </label>
            <span>
              <input
                id={id + key}
                value={paths[key]}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="none"
                aria-invalid={problem !== undefined}
                aria-describedby={problem || isMissing ? note : undefined}
                onChange={({ target }) =>
                  edit(
                    { paths: { ...paths, [key]: target.value } },
                    `paths.${key}`,
                  )
                }
              />
              {problem ? (
                <small id={note} role="alert">
                  {problem}
                </small>
              ) : (
                isMissing && (
                  <small id={note} className="noted">
                    Not found in the app.
                  </small>
                )
              )}
            </span>
          </div>
        );
      })}
    </section>
  );
}

function ExcludedComponents({ file, settings, edit, problemAt }: Form) {
  const { exclude } = settings;
  const problem = problemAt("storyCoverage.exclude");
  return (
    <section>
      <h3>
        Components not approved yet
        <small>{exclude.length}</small>
      </h3>
      <p>
        These components may be without a story, or have one that is not agreed.
        Approve takes a component off this list. You can only remove one that no
        longer belongs in it.
      </p>
      {exclude.length > 0 ? (
        <ul className="excluded">
          {exclude.map((path) => {
            const stale = file.stale.find((entry) => entry.path === path);
            return (
              <li key={path}>
                <code>{path}</code>
                {stale && (
                  <>
                    <button
                      type="button"
                      className="link"
                      aria-label={`Remove ${path}`}
                      onClick={() =>
                        edit(
                          { exclude: exclude.filter((each) => each !== path) },
                          "storyCoverage.exclude",
                        )
                      }
                    >
                      Remove
                    </button>
                    <small className="noted">{stale.text}</small>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p>No component is on the list.</p>
      )}
      {problem && <p role="alert">{problem}</p>}
    </section>
  );
}

const MANAGERS = ["npm", "pnpm", "yarn", "bun"] as const;

function ToolFields({ file, settings, edit, problemAt }: Form) {
  const id = useId();
  const { detectedPackageManager: detected } = file;
  const problem = problemAt("packageManager");
  return (
    <section>
      <h3>Tools</h3>
      <div className="setting">
        <label htmlFor={`${id}usage`}>
          Storybook usage data
          <small>Lets Storybook send usage data to its developers.</small>
        </label>
        <input
          id={`${id}usage`}
          type="checkbox"
          checked={!settings.disableTelemetry}
          onChange={({ target }) =>
            edit({ disableTelemetry: !target.checked }, "disableTelemetry")
          }
        />
      </div>
      <div className="setting">
        <label htmlFor={`${id}manager`}>
          Package manager
          <small>
            {detected
              ? `This app uses ${detected}, as its lockfile or package.json says. That wins over this setting.`
              : "Design-Kit uses this because the app has no lockfile, and package.json names none."}
          </small>
        </label>
        <select
          id={`${id}manager`}
          value={settings.packageManager ?? ""}
          onChange={({ target }) =>
            edit(
              {
                packageManager:
                  MANAGERS.find((name) => name === target.value) ?? null,
              },
              "packageManager",
            )
          }
        >
          <option value="">Detect</option>
          {MANAGERS.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </div>
      {problem && <p role="alert">{problem}</p>}
    </section>
  );
}

function Written({ written }: Pick<SettingsFile, "written">) {
  const { kitVersion, framework, files, components } = written;
  const list = (entries: readonly string[]) =>
    entries.length > 0
      ? entries.map((entry) => <code key={entry}>{entry}</code>)
      : "None";
  return (
    <details className="written">
      <summary>Written by Design-Kit</summary>
      <dl>
        <dt>Kit version</dt>
        <dd>{kitVersion || "Unknown"}</dd>
        <dt>Framework</dt>
        <dd>{framework || "Not set"}</dd>
        <dt>Generated files</dt>
        <dd>{list(files)}</dd>
        <dt>shadcn sources</dt>
        <dd>
          {list(
            components.map(({ name, version }) => `${name} ${version}`.trim()),
          )}
        </dd>
      </dl>
    </details>
  );
}

// ---- The window

const TABS = [
  { id: "studio", name: "Studio", icon: SlidersHorizontal },
  { id: "kit", name: "Design-Kit", icon: Component },
] as const;
type Tab = (typeof TABS)[number]["id"];
const STEPS: Readonly<Record<string, number>> = {
  ArrowDown: 1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowLeft: -1,
};
const tabOf = (field: string | null): Tab =>
  field?.startsWith("review.") ? "studio" : "kit";

type Message =
  | { kind: "saved"; update: UpdateHint | null }
  | { kind: "failed"; text: string };

/** The file on screen and the edits on top of it. */
function useSettingsForm() {
  const [file, setFile] = useState<SettingsFile | null>(null);
  /** Null without an edit, so that a new file shows as it is. */
  const [draft, setDraft] = useState<Settings | null>(null);
  const [problems, setProblems] = useState<readonly SettingsProblem[]>([]);
  const [message, setMessage] = useState<Message | null>(null);
  const [isBusy, setBusy] = useState(false);
  /** A person can go on with their edits while a save runs. */
  const latest = useRef<Settings | null>(null);

  const saved = file?.settings ?? null;
  const settings = draft ?? saved;
  const changes = saved && draft ? changesOf(saved, draft) : {};
  const changed = countChanges(changes);

  function setEdits(next: Settings | null) {
    latest.current = next;
    setDraft(next);
  }
  function take(next: SettingsFile) {
    setFile(next);
    setProblems(next.problems);
  }
  async function load() {
    const answer = await loadSettings();
    if (answer.ok) take(answer.file);
    else setMessage({ kind: "failed", text: answer.error });
  }
  useEffect(() => {
    void load();
  }, []);

  function edit(change: Partial<Settings>, field: string) {
    if (!settings) return;
    setEdits({ ...settings, ...change });
    setMessage(null);
    setProblems((before) =>
      // A sentence can be about two fields, and names both.
      before.filter((problem) => !problem.text.includes(field)),
    );
  }

  /** Returns the tab of the first problem, for the window to show. */
  async function submit(): Promise<Tab | null> {
    if (isBusy || !file || !saved || !draft || changed === 0) return null;
    setBusy(true);
    setMessage(null);
    const answer = await sendSettings({ version: file.version, changes });
    setBusy(false);
    const now = latest.current ?? draft;
    switch (answer.kind) {
      case "saved": {
        const { settings: next } = answer.file;
        take(answer.file);
        const rest = next && rebase(draft, now, next);
        setEdits(
          rest && next && countChanges(changesOf(next, rest)) > 0 ? rest : null,
        );
        setMessage({ kind: "saved", update: answer.update });
        return null;
      }
      case "changed": {
        const { settings: next } = answer.file;
        if (!next) {
          // The version of the broken file must not count as the one on screen.
          setProblems(answer.file.problems);
          setMessage({
            kind: "failed",
            text: "design-kit.json changed on disk and cannot be read, so nothing was saved. Your edits are still here. Repair the file and save again.",
          });
          return "kit";
        }
        take(answer.file);
        setEdits(rebase(saved, now, next));
        setMessage({
          kind: "failed",
          text: "design-kit.json changed on disk, so nothing was saved. Your edits are still here. Check them and save again.",
        });
        return null;
      }
      case "invalid":
        setProblems(answer.problems);
        setMessage({
          kind: "failed",
          text: "Nothing was saved. Correct the marked settings.",
        });
        return tabOf(answer.problems[0]?.field ?? null);
      case "refused":
        setMessage({ kind: "failed", text: answer.error });
        return null;
    }
  }
  return {
    ...{ file, saved, settings, problems, message, changed, isBusy },
    ...{ edit, submit },
  };
}

export function SettingsDialog({
  theme,
  onClose,
}: {
  theme: StudioTheme;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<Tab>("studio");
  const [isLeaving, setLeaving] = useState(false);
  /** What had the focus before the question. */
  const before = useRef<Element | null>(null);
  const form = useSettingsForm();
  const { file, saved, settings, problems, message, changed, isBusy } = form;
  const isDirty = changed > 0;

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (!isDirty) return;
    // A reload or a closed tab would lose the edits too.
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [isDirty]);

  const leave = () => dialog.current?.close();
  function close() {
    if (!isDirty) return leave();
    if (isLeaving) return;
    before.current = document.activeElement;
    setLeaving(true);
  }
  function stay() {
    setLeaving(false);
    if (before.current instanceof HTMLElement) before.current.focus();
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    void form.submit().then((next) => {
      if (!next) return;
      setTab(next);
      requestAnimationFrame(() => {
        const field = dialog.current?.querySelector<HTMLElement>(
          '[aria-invalid="true"]',
        );
        if (field) field.focus();
        else
          dialog.current
            ?.querySelector('[role="tabpanel"] [role="alert"]')
            ?.scrollIntoView({ block: "center" });
      });
    });
  }
  function turn(event: KeyboardEvent) {
    const at = TABS.findIndex((each) => each.id === tab);
    const step = STEPS[event.key];
    const index =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? TABS.length - 1
          : step === undefined
            ? null
            : (at + step + TABS.length) % TABS.length;
    const next = index === null ? undefined : TABS[index];
    if (!next) return;
    event.preventDefault();
    setTab(next.id);
    document.getElementById(id + next.id)?.focus();
  }

  const general = problems.filter(({ field }) => field === null);
  const fields: Form | null = file &&
    saved &&
    settings && {
      ...{ file, saved, settings },
      edit: (change, field) => {
        setLeaving(false);
        form.edit(change, field);
      },
      problemAt: (field) =>
        problems.find((problem) => problem.field === field)?.text,
    };
  const where: ReactNode = file && (
    <p className="configFile">
      {tab === "studio" ? "The preview sizes" : "These settings"} are in{" "}
      <code>{file.path}</code>. Saving changes only the settings that you
      edited.
    </p>
  );
  const unread = !fields && (
    <p>{file || message ? "The file has no settings to edit." : "Loading."}</p>
  );
  return (
    <dialog
      ref={dialog}
      className="settingsDialog"
      aria-labelledby={`${id}title`}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        // The browser closes a dialog at the second Escape, whatever the page
        // says.
        if (event.key !== "Escape") return;
        event.preventDefault();
        if (isLeaving) stay();
        else close();
      }}
      onMouseDown={(event) => event.target === dialog.current && close()}
    >
      <form noValidate onSubmit={submit}>
        <header>
          <h2 id={`${id}title`}>Settings</h2>
          <Icon icon={X} title="Close settings" onClick={close} />
        </header>
        <div className="settingsBody">
          <div role="tablist" aria-labelledby={`${id}title`} onKeyDown={turn}>
            {TABS.map(({ id: each, name, icon: Glyph }) => (
              <button
                key={each}
                id={id + each}
                type="button"
                role="tab"
                aria-selected={tab === each}
                aria-controls={`${id}panel`}
                tabIndex={tab === each ? 0 : -1}
                className={cls(tab === each && "active")}
                onClick={() => setTab(each)}
              >
                <Glyph />
                {name}
              </button>
            ))}
          </div>
          <div
            key={tab}
            role="tabpanel"
            id={`${id}panel`}
            aria-labelledby={id + tab}
            tabIndex={-1}
          >
            {tab === "studio" && <ThemeField {...theme} />}
            {general.map(({ text }) => (
              <p key={text} role="alert">
                {text}
              </p>
            ))}
            {unread}
            {fields &&
              (tab === "studio" ? (
                <>
                  <SizeFields {...fields} />
                  {where}
                </>
              ) : (
                <>
                  {where}
                  <SchemeFields {...fields} />
                  <FolderFields {...fields} />
                  <ExcludedComponents {...fields} />
                  <ToolFields {...fields} />
                  <Written written={fields.file.written} />
                </>
              ))}
          </div>
        </div>
        <footer>
          {isLeaving ? (
            <>
              <span role="alert">Close without saving?</span>
              {/* Without keys, "Keep editing" becomes Save during its click. */}
              <button key="stay" type="button" autoFocus onClick={stay}>
                Keep editing
              </button>
              <button
                key="leave"
                type="button"
                className="danger"
                onClick={leave}
              >
                Discard changes
              </button>
            </>
          ) : (
            <>
              <Status {...{ message, changed, isBusy }} />
              <button
                key="save"
                type="submit"
                className="primary"
                aria-disabled={!isDirty || isBusy}
              >
                Save
              </button>
            </>
          )}
        </footer>
      </form>
    </dialog>
  );
}

function Status({
  message,
  changed,
  isBusy,
}: {
  message: Message | null;
  changed: number;
  isBusy: boolean;
}) {
  if (message?.kind === "failed")
    return <span role="alert">{message.text}</span>;
  const update = message?.kind === "saved" ? message.update : null;
  return (
    <span role="status">
      {isBusy && "Saving."}
      {message && "Saved."}
      {update && (
        <>
          {" "}
          Run <code>{update.command}</code> to write the Storybook files again.
          {update.needsRestart && " Then start the studio again."}
        </>
      )}
      {changed > 0 && !isBusy && ` ${count(changed, "unsaved change")}.`}
    </span>
  );
}
