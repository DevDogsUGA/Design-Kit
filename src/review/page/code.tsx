/**
 * The Code step: the changed files of each item as diffs from `gate.json`. The
 * page takes no comments on code, because the host has a place for them.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { FileDiff, GateFile } from "../../gate/gate-file";
import { count } from "../ui/context";
import {
  countLines,
  type DiffLine,
  fileLinks,
  hashOfPath,
  lineLink,
  LONG_DIFF,
  openAtFirst,
  parseDiff,
  type Section as FileSection,
  shareFiles,
  visibleText,
} from "./diff";
import { changeName } from "./finish";
import type { PageItem } from "./items";
import { placeLink } from "./place";

/** A diff that someone opens shows this many lines at a time. */
const LINES_AT_ONCE = 2000;

const HOST_TITLES = {
  github: "GitHub",
  gitlab: "GitLab",
  local: null,
} as const satisfies Record<GateFile["host"], string | null>;

const REASONS = {
  binary: "It is not a text file.",
  "too-large": "It is too large for this page.",
} as const satisfies Record<string, string>;

export function Code({
  gate,
  items,
  story,
}: {
  gate: GateFile;
  items: readonly PageItem[];
  /** The item whose files the person asked for. */
  story: string | null;
}) {
  const own = items.filter((item) => item.gate.files.length > 0);
  const sections = shareFiles(own, story);
  const [open] = useState(() =>
    openAtFirst(
      sections.map(({ item, files }) => ({
        ...{ story: item.story, gate: { files } },
      })),
      story,
    ),
  );
  const title = HOST_TITLES[gate.host];
  return (
    <div className="code scrollArea">
      <h2>Changed code</h2>
      {gate.change.url && title && (
        <p>
          To comment on the code, open the file on {title}.
          {gate.host === "github" && " Each line number opens that line."}
        </p>
      )}
      {own.length === 0 && gate.otherFiles.length === 0 && (
        <p>There is no changed file in {changeName(gate)}.</p>
      )}
      {sections.map(({ item, files, elsewhere }) => (
        <ItemFiles
          key={item.story}
          {...{ gate, item, files, elsewhere, open }}
          isWanted={item.story === story}
        />
      ))}
      {gate.otherFiles.length > 0 && (
        <section aria-label="Files that belong to no component">
          <h3>Files that belong to no component</h3>
          <p>No approval on this page covers them.</p>
          {gate.otherFiles.map((file) => (
            <ChangedFile
              key={file.path}
              {...{ gate, file }}
              opensAtOnce={false}
            />
          ))}
        </section>
      )}
    </div>
  );
}

function ItemFiles({
  gate,
  item,
  files,
  elsewhere,
  open,
  isWanted,
}: FileSection<PageItem> & {
  gate: GateFile;
  /** The files that show their lines at once. */
  open: ReadonlySet<FileDiff>;
  isWanted: boolean;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!isWanted) return;
    title.current?.scrollIntoView({ block: "start" });
    title.current?.focus({ preventScroll: true });
  }, [isWanted]);
  return (
    <section aria-label={item.name}>
      <h3 ref={title} tabIndex={-1}>
        {item.name}
      </h3>
      <p className="row">
        <small className="path">{item.path}</small>
        <a href={placeLink("design", item.story)}>Show the component</a>
      </p>
      {files.map((file) => (
        <ChangedFile
          key={file.path}
          {...{ gate, file }}
          opensAtOnce={open.has(file)}
        />
      ))}
      {elsewhere.map(({ item: other, paths }) => (
        <p key={other.story}>
          It also has{" "}
          {paths.length > 5
            ? `${paths.length} of the files`
            : paths.map(visibleText).join(", ")}{" "}
          of <a href={placeLink("code", other.story)}>{other.name}</a>.
        </p>
      ))}
    </section>
  );
}

const howItChanged = (file: FileDiff): string => {
  if (file.isRemoved) return "Removed";
  if (file.oldPath === null) return "New";
  return file.oldPath === file.path
    ? "Changed"
    : `Moved from ${visibleText(file.oldPath)}`;
};

function ChangedFile({
  gate,
  file,
  opensAtOnce,
}: {
  gate: GateFile;
  file: FileDiff;
  opensAtOnce: boolean;
}) {
  const length = useMemo(() => countLines(file), [file]);
  const [isOpen, setOpen] = useState(opensAtOnce);
  return (
    <details
      className="changedFile"
      open={isOpen}
      onToggle={({ currentTarget }) => setOpen(currentTarget.open)}
    >
      <summary>
        <span className="path">{visibleText(file.path)}</span>{" "}
        <small>
          {howItChanged(file)}
          {length > LONG_DIFF && `, ${count(length, "line")}`}
        </small>
      </summary>
      {/* A large pull request has too many lines to keep them all. */}
      {isOpen && <FileLines {...{ gate, file }} />}
    </details>
  );
}

function FileLines({ gate, file }: { gate: GateFile; file: FileDiff }) {
  const lines = useMemo(
    () => (file.kind === "text" ? parseDiff(file.diff) : []),
    [file],
  );
  const [hash, setHash] = useState<string | null>(null);
  const [shown, setShown] = useState(LINES_AT_ONCE);
  useEffect(() => {
    let isCurrent = true;
    void hashOfPath(file.path).then((next) => {
      if (isCurrent) setHash(next);
    });
    return () => {
      isCurrent = false;
    };
  }, [file.path]);
  const links = fileLinks(gate, hash);
  return (
    <>
      {links && (
        <p>
          <a href={links.file} target="_blank" rel="noreferrer">
            Open on {HOST_TITLES[gate.host]}
          </a>
        </p>
      )}
      {file.kind === "left-out" && <p>{REASONS[file.reason]}</p>}
      {file.kind === "text" && lines.length === 0 && (
        <p>Only the path or the mode of the file changed.</p>
      )}
      {lines.length > 0 && (
        <table
          className="diff"
          aria-label={`Changes in ${visibleText(file.path)}`}
        >
          {/* The first row spans all columns, so it gives them no width. */}
          <colgroup>
            <col className="number" />
            <col className="sign" />
            <col />
          </colgroup>
          <thead className="hiddenText">
            <tr>
              <th scope="col">Line</th>
              <th scope="col">Change</th>
              <th scope="col">Text</th>
            </tr>
          </thead>
          <tbody>
            {lines.slice(0, shown).map((line, index) => (
              <Line key={index} line={line} link={lineLink(links, line)} />
            ))}
          </tbody>
        </table>
      )}
      {lines.length > shown && (
        <button type="button" onClick={() => setShown(shown + LINES_AT_ONCE)}>
          Show more of the {lines.length.toLocaleString("en")} lines
        </button>
      )}
    </>
  );
}

const SIGNS = {
  added: ["+", "Added"],
  removed: ["-", "Removed"],
  same: ["", ""],
} as const satisfies Record<string, readonly [string, string]>;

function Line({ line, link }: { line: DiffLine; link: string | null }) {
  if (line.kind === "gap" || line.kind === "note")
    return (
      <tr className={line.kind}>
        <td colSpan={3}>{visibleText(line.text)}</td>
      </tr>
    );
  const number = line.kind === "removed" ? line.old : line.new;
  const [sign, name] = SIGNS[line.kind];
  return (
    <tr className={line.kind}>
      <td className="number">
        {link ? (
          <a href={link} target="_blank" rel="noreferrer">
            {number}
          </a>
        ) : (
          number
        )}
      </td>
      <td className="sign">
        <span aria-hidden="true">{sign}</span>
        <span className="hiddenText">{name}</span>
      </td>
      <td className="text">{visibleText(line.text)}</td>
    </tr>
  );
}
