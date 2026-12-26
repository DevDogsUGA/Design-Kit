import { Check, ListFilter, Search, X } from "lucide-react";
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { count, Swatch } from "./context";
import {
  type Command,
  type Filter,
  filterFor,
  groupOf,
  keyOf,
  type PickEvent,
  type Result,
  searchCommands,
} from "./palette-search";

const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
export const PALETTE_KEY = isMac ? "⌘K" : "Ctrl K";
const ALT_KEY = isMac ? "⌥" : "Alt ";
const ADD_KEY = isMac ? "⌘Enter" : "Ctrl Enter";

/** Finds an item, a story, a step or a command with the keyboard. */
export function Palette({
  commands,
  onClose,
}: {
  commands: readonly Command[];
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<readonly Filter[]>([]);
  const [active, setActive] = useState(0);
  const found = searchCommands(commands, query, filters);
  const optionId = (index: number) => `${id}-${index}`;

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => {
    document
      .getElementById(`${id}-${active}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [id, active, query, filters]);

  function close() {
    dialog.current?.close();
    // The dialog's own event comes later, and Ctrl+K can come before it.
    onClose();
  }
  function type(text: string) {
    setActive(0);
    const short = filterFor(text[0]);
    const canNarrow = short && filters.every(({ by }) => by !== short.by);
    if (canNarrow) setFilters([...filters, short]);
    setQuery(canNarrow ? text.slice(1).trimStart() : text);
  }
  function remove(filter: Filter | undefined) {
    setActive(0);
    setFilters(filters.filter((other) => other !== filter));
  }
  function choose(index: number, event: PickEvent) {
    const result = found[index];
    if (!result) return;
    if (result.type === "filter") {
      setActive(0);
      setFilters([...filters, result.filter]);
      setQuery("");
      return;
    }
    const { command } = result;
    // Adding keeps the palette open, so several results can join the canvas.
    const adds = command.canAdd === true && (event.ctrlKey || event.metaKey);
    if (!adds) close();
    command.run(adds ? event : undefined);
  }
  function press(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    const digit =
      event.altKey && !event.ctrlKey && !event.metaKey
        ? /^Digit([1-9])$/.exec(event.code)?.[1]
        : undefined;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (digit) choose(Number(digit) - 1, event);
    else if (event.key === "Backspace" && !query && filters.length > 0)
      remove(filters.at(-1));
    else if (step && found.length > 0)
      setActive((active + step + found.length) % found.length);
    else if (event.key === "Enter") choose(active, event);
    else return;
    event.preventDefault();
  }

  return (
    <dialog
      ref={dialog}
      className="palette"
      aria-label="Command palette"
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && close()}
    >
      <div className="paletteField row">
        <Search />
        {filters.map((filter) => (
          <button
            key={filter.by}
            type="button"
            className="paletteFilter"
            aria-label={`Remove filter ${filter.name}`}
            title="Remove filter (Backspace)"
            onClick={() => {
              remove(filter);
              input.current?.focus();
            }}
          >
            {filter.name}
            <X />
          </button>
        ))}
        <input
          ref={input}
          autoFocus
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-haspopup="listbox"
          aria-controls={id}
          aria-activedescendant={
            found.length > 0 ? optionId(active) : undefined
          }
          aria-label="Search items, steps and commands"
          placeholder={
            filters.length > 0
              ? "Search these results"
              : "Search items, steps and commands"
          }
          value={query}
          onChange={(event) => type(event.target.value)}
          onKeyDown={press}
        />
        <kbd>Esc</kbd>
      </div>
      <div id={id} role="listbox" aria-label="Results" className="scroll">
        {found.map((result, index) => {
          const group = groupOf(result);
          const before = found[index - 1];
          return (
            <Fragment key={keyOf(result)}>
              {(!before || groupOf(before) !== group) && (
                <small role="presentation" className="paletteGroup">
                  {group}
                </small>
              )}
              <div
                id={optionId(index)}
                role="option"
                className="option"
                aria-selected={index === active}
                aria-keyshortcuts={index < 9 ? `Alt+${index + 1}` : undefined}
                // The field would lose the focus to the option.
                onPointerDown={(event) => event.preventDefault()}
                onPointerMove={() => setActive(index)}
                onClick={(event) => choose(index, event)}
              >
                <OptionText result={result} />
                {index < 9 && (
                  <kbd className="digit">{ALT_KEY + (index + 1)}</kbd>
                )}
              </div>
            </Fragment>
          );
        })}
        {found.length === 0 && <p>Nothing matches.</p>}
      </div>
      <footer>
        <span>
          <kbd>Enter</kbd> Open
        </span>
        <span>
          <kbd>{ALT_KEY}1</kbd> to <kbd>{ALT_KEY}9</kbd> Open that result
        </span>
        <span>
          <kbd>{ADD_KEY}</kbd> Add to the canvas
        </span>
        {filters.length > 0 && (
          <span>
            <kbd>Backspace</kbd> Remove filter
          </span>
        )}
      </footer>
    </dialog>
  );
}

function OptionText({ result }: { result: Result }) {
  if (result.type === "filter") {
    const { filter, count: matches } = result;
    return (
      <>
        <ListFilter />
        <span>{filter.name}</span>
        <small>{count(matches, "result")}</small>
        {filter.mark && <kbd>{filter.mark}</kbd>}
      </>
    );
  }
  const { icon: Glyph, design, name, note, isOn, keys } = result.command;
  return (
    <>
      {design !== undefined ? <Swatch design={design} /> : Glyph && <Glyph />}
      <span>{name}</span>
      {note && <small>{note}</small>}
      {isOn && (
        <Check className="shown" role="img" aria-label="On the canvas" />
      )}
      {keys && <kbd>{keys}</kbd>}
    </>
  );
}
