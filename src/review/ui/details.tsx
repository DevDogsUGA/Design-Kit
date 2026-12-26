import { ExternalLink, RotateCcw, Shapes, X } from "lucide-react";
import type { MouseEvent } from "react";
import type { ReviewItem, ReviewStory } from "../items";
import { listFields, type PropField, type PropValue } from "../props";
import type { Prepared } from "./app";
import { type Loaded, useProps } from "./data";
import { Icon, Section } from "./ui";

type Args = Record<string, PropValue>;

const STATUS_NAMES = {
  open: "Open question",
  proposed: "Proposed",
  agreed: "Agreed",
} as const;

export function Details({
  storybook,
  item,
  selected,
  story,
  prepared,
  args,
  onStory,
  onArgs,
  onClose,
}: {
  storybook: string;
  item: ReviewItem;
  /** Slugs of the stories on screen. */
  selected: readonly string[];
  /** The story whose props the fields edit. */
  story: ReviewStory;
  prepared: Prepared | undefined;
  args: Args;
  onStory: (slug: string, event: MouseEvent) => void;
  onArgs: (args: Args) => void;
  onClose?: () => void;
}) {
  const docgen = useProps(item.kind === "component" ? item.id : null);
  const page = item.kind === "docs" ? "docs" : "story";
  return (
    <aside className="details" aria-label="Details">
      {onClose && (
        <div className="panelTitle row">
          <b>Details</b>
          <Icon icon={X} title="Close details" onClick={onClose} />
        </div>
      )}
      <div className="scroll">
        <section className="about">
          {item.status && <strong>{STATUS_NAMES[item.status]}</strong>}
          <code>{item.file}</code>
          <a
            href={`${storybook}/?path=/${page}/${story.id}`}
            target="_blank"
            rel="noreferrer"
          >
            Open in Storybook
            <ExternalLink />
          </a>
        </section>
        {item.kind === "component" && (
          <>
            <Section
              id="details.stories"
              title="Stories"
              meta={<small>{item.stories.length}</small>}
            >
              <ul className="storyList">
                {item.stories.map(({ slug, name }) => (
                  <li key={slug}>
                    <button
                      type="button"
                      aria-pressed={selected.includes(slug)}
                      onClick={(event) => onStory(slug, event)}
                    >
                      <Shapes />
                      <span>{name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Section>
            <Props
              key={story.id}
              story={story}
              docgen={docgen}
              prepared={prepared}
              args={args}
              onArgs={onArgs}
            />
          </>
        )}
      </div>
    </aside>
  );
}

function Props({
  story,
  docgen,
  prepared,
  args,
  onArgs,
}: {
  story: ReviewStory;
  docgen: Loaded<unknown>;
  prepared: Prepared | undefined;
  args: Args;
  onArgs: (args: Args) => void;
}) {
  const isLoading = !prepared || docgen.status === "loading";
  const fields = isLoading
    ? []
    : listFields({
        docgen: docgen.status === "ready" ? docgen.value : {},
        storyArgTypes: prepared.argTypes,
        initialArgs: prepared.initialArgs,
      });
  function change(field: PropField, value: PropValue | undefined) {
    const { [field.name]: _, ...rest } = args;
    onArgs(
      value === undefined || value === field.initial
        ? rest
        : { ...rest, [field.name]: value },
    );
  }
  return (
    <Section
      id="details.props"
      title="Props"
      className="propEditor"
      meta={<small>{story.name}</small>}
      action={
        <button
          type="button"
          className="link"
          disabled={Object.keys(args).length === 0}
          onClick={() => onArgs({})}
        >
          <RotateCcw />
          Reset
        </button>
      }
    >
      {fields.map((field) => (
        <label key={field.name} className="prop">
          <span title={field.description || undefined}>
            {field.name}
            {Object.hasOwn(args, field.name) && <i title="Edited" />}
          </span>
          <Control
            field={field}
            value={args[field.name] ?? field.initial}
            onChange={(value) => change(field, value)}
          />
        </label>
      ))}
      {docgen.status === "failed" && (
        <p role="alert">
          Storybook did not send the prop types. {docgen.error}
        </p>
      )}
      <p>
        {isLoading
          ? "Loading the props."
          : fields.length > 0
            ? "Edits change this preview only. They do not change the code."
            : "This story has no props to edit."}
      </p>
    </Section>
  );
}

function Control({
  field,
  value,
  onChange,
}: {
  field: PropField;
  value: PropValue | undefined;
  onChange: (value: PropValue | undefined) => void;
}) {
  switch (field.kind) {
    case "boolean":
      return (
        <input
          type="checkbox"
          checked={value === true}
          onChange={({ target }) =>
            onChange(
              target.checked || field.initial !== undefined
                ? target.checked
                : undefined,
            )
          }
        />
      );
    case "number":
      return (
        <input
          type="number"
          step="any"
          value={typeof value === "number" ? value : ""}
          onChange={({ target }) =>
            onChange(target.value === "" ? undefined : target.valueAsNumber)
          }
        />
      );
    case "select":
      return (
        <select
          value={value === undefined ? "" : field.options.indexOf(value)}
          onChange={({ target }) =>
            onChange(
              target.value === ""
                ? undefined
                : field.options[Number(target.value)],
            )
          }
        >
          {field.initial === undefined && <option value="">Unset</option>}
          {field.options.map((option, index) => (
            <option key={String(option)} value={index}>
              {String(option)}
            </option>
          ))}
        </select>
      );
    case "text": {
      const text = typeof value === "string" ? value : "";
      return (field.initial ?? "").length > 42 ? (
        <textarea
          rows={3}
          value={text}
          onChange={({ target }) => onChange(target.value)}
        />
      ) : (
        <input
          type="text"
          value={text}
          onChange={({ target }) => onChange(target.value)}
        />
      );
    }
    default: {
      const _exhaustive: never = field;
      return _exhaustive;
    }
  }
}
