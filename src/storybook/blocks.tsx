/** @jsxRuntime classic */
/** @jsx element */
import { formatRatio, measureContrast } from "../theme/contrast";
import { parseTheme, resolveToken } from "../theme/parse";
import type {
  ContrastPair,
  ContrastRow,
  DisallowedPair,
  ParsedTheme,
  ScaleName,
  ThemeScaleToken,
} from "../theme/types";

type InlineStyle = Record<string, string | number | undefined>;
type DocsChild = DocsElement | string | false | readonly DocsChild[];

/* eslint-disable @typescript-eslint/no-namespace -- TypeScript reads classic JSX types from the factory. */
declare namespace element {
  namespace JSX {
    type Element = DocsElement;
    interface IntrinsicAttributes {
      key?: string | number;
    }
    type IntrinsicElements = {
      [
        Tag in
          | "div"
          | "span"
          | "code"
          | "p"
          | "table"
          | "caption"
          | "thead"
          | "tr"
          | "th"
          | "tbody"
          | "td"
      ]: IntrinsicAttributes & {
        children?: DocsChild;
        style?: InlineStyle;
        scope?: "col";
        "aria-hidden"?: "true";
      };
    };
  }
}
/* eslint-enable @typescript-eslint/no-namespace */

/** An element that Storybook's MDX renderer can display. */
interface DocsElement {
  type: string;
  props: unknown;
  key: string | null;
}

type DocsCell = element.JSX.Element | string;

/** Builds the element records that Storybook's React 19 renderer accepts. */
function element(
  type: string | ((props: never) => DocsElement),
  properties: Record<string, unknown> | null,
  ...children: unknown[]
) {
  const { key, ...props } = properties ?? {};
  delete props.__source;
  delete props.__self;
  if (children.length > 0)
    props.children = children.length === 1 ? children[0] : children;
  return {
    $$typeof: Symbol.for("react.transitional.element"),
    type,
    key: key === undefined ? null : String(key),
    props,
    _owner: null,
    _store: { validated: 1 },
  };
}

/** Without it, samples would inherit the font of Storybook's docs page. */
const DEFAULT_FONT_FAMILY = "var(--font-sans, inherit)";

export interface ContrastMatrixProps {
  /** Theme CSS text, from a `?raw` import. */
  css: string | string[];
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  scopes?: Record<string, string[]>;
  /** CSS `font-family` of the samples. Default: `var(--font-sans, inherit)`. */
  fontFamily?: string;
}

/** Renders the measured contrast of every pair, with one table per scope. */
export function ContrastMatrix({
  css,
  pairs,
  disallowed,
  scopes,
  fontFamily = DEFAULT_FONT_FAMILY,
}: ContrastMatrixProps): DocsElement {
  const report = measureContrast({ css, pairs, disallowed, scopes });
  const rowsByScope = new Map<string, ContrastRow[]>();
  for (const row of report.rows) {
    const rows = rowsByScope.get(row.scope);
    if (rows) rows.push(row);
    else rowsByScope.set(row.scope, [row]);
  }

  return (
    <div style={{ display: "contents" }}>
      {[...rowsByScope].map(([scope, rows]) => (
        <Table
          key={scope}
          caption={`Contrast: ${scope}`}
          columns={[
            "Sample",
            "Foreground",
            "Background",
            "Use",
            "Ratio",
            "Minimum",
            "Result",
          ]}
          rows={rows.map(({ pair, foreground, background, ...row }) => [
            <span
              key="sample"
              style={{
                display: "inline-block",
                padding: "0.25rem 0.5rem",
                color: foreground,
                backgroundColor: background,
                fontFamily,
              }}
            >
              Sample text
            </span>,
            <code key="foreground">{pair.foreground}</code>,
            <code key="background">{pair.background}</code>,
            pair.use,
            `${formatRatio(row.ratio)}:1`,
            `${row.minimum}:1`,
            row.pass ? "Pass" : "Fail",
          ])}
        />
      ))}
      {report.disallowed.length > 0 && (
        <Table
          caption="Do not use"
          columns={["Scope", "Foreground", "Background", "Ratio", "Reason"]}
          rows={report.disallowed.map(({ scope, pair, ratio }) => [
            scope,
            <code key="foreground">{pair.foreground}</code>,
            <code key="background">{pair.background}</code>,
            `${formatRatio(ratio)}:1`,
            pair.reason,
          ])}
        />
      )}
    </div>
  );
}

export interface ScaleSpecimensProps {
  /** Theme CSS text, from a `?raw` import. */
  css: string | string[];
  /** Default: every scale that the CSS declares. */
  scales?: ScaleName[];
  sampleText?: string;
  /** CSS `font-family` of the samples. Default: `var(--font-sans, inherit)`. */
  fontFamily?: string;
}

const SCALE_LABELS: Record<ScaleName, string> = {
  text: "Text sizes",
  spacing: "Spacing",
  radius: "Radius",
  "font-weight": "Font weights",
  breakpoint: "Breakpoints",
};

/**
 * Renders every declared value of each scale, with one table per scale. A scale
 * that the CSS does not declare has no table.
 */
export function ScaleSpecimens({
  css,
  scales = Object.keys(SCALE_LABELS) as ScaleName[],
  sampleText = "Sample text",
  fontFamily = DEFAULT_FONT_FAMILY,
}: ScaleSpecimensProps): DocsElement {
  const theme = parseTheme(css);
  const declared = scales
    .map((scale) => ({
      scale,
      tokens: theme.scales.filter((token) => token.scale === scale),
    }))
    .filter(({ tokens }) => tokens.length > 0);

  if (declared.length === 0) {
    return <p>The theme CSS declares no values for these scales.</p>;
  }
  return (
    <div style={{ display: "contents" }}>
      {declared.map(({ scale, tokens }) => (
        <Table
          key={scale}
          caption={SCALE_LABELS[scale]}
          columns={[
            "Token",
            "Value",
            ...(scale === "breakpoint" ? [] : ["Sample"]),
          ]}
          rows={tokens.map((token) => [
            <code key="token">{token.token}</code>,
            <code key="value">{token.value}</code>,
            ...(scale === "breakpoint"
              ? []
              : [
                  <Specimen
                    key="sample"
                    theme={theme}
                    token={token}
                    sampleText={sampleText}
                    fontFamily={fontFamily}
                  />,
                ]),
          ])}
        />
      ))}
    </div>
  );
}

function Specimen({
  theme,
  token,
  sampleText,
  fontFamily,
}: {
  theme: ParsedTheme;
  token: ThemeScaleToken;
  sampleText: string;
  fontFamily: string;
}): DocsElement {
  const value = resolveValue(theme, token.token, token.value);
  switch (token.scale) {
    case "spacing":
      return (
        <div
          aria-hidden="true"
          style={{
            width: value,
            height: "1rem",
            backgroundColor: "currentColor",
          }}
        />
      );
    case "radius":
      return (
        <div
          aria-hidden="true"
          style={{
            width: "4rem",
            height: "4rem",
            border: "2px solid currentColor",
            borderRadius: value,
          }}
        />
      );
    case "font-weight":
      return (
        <span style={{ fontWeight: value, fontFamily }}>{sampleText}</span>
      );
    default: {
      const companion = (suffix: string) => {
        const raw = token.companions[suffix];
        return raw === undefined
          ? undefined
          : resolveValue(theme, `${token.token}--${suffix}`, raw);
      };
      return (
        <span
          style={{
            fontSize: value,
            lineHeight: companion("line-height"),
            letterSpacing: companion("letter-spacing"),
            fontWeight: companion("font-weight"),
            fontFamily,
          }}
        >
          {sampleText}
        </span>
      );
    }
  }
}

/**
 * Follows `var()` references in the CSS text, because Tailwind CSS leaves unused
 * theme variables out of its output. A value that refers to a variable from
 * outside the text, such as Tailwind's own `--spacing`, is left to the browser.
 */
function resolveValue(theme: ParsedTheme, token: string, raw: string): string {
  const [scope] = Object.keys(theme.scopes);
  if (scope === undefined || !raw.includes("var(")) return raw;
  try {
    return resolveToken(theme, scope, token);
  } catch {
    return raw;
  }
}

const cellStyle: InlineStyle = {
  padding: "0.5rem 0.75rem",
  borderBottom: "1px solid currentColor",
  textAlign: "left",
  verticalAlign: "middle",
};

function Table({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: string[];
  rows: DocsCell[][];
}): DocsElement {
  return (
    <table style={{ borderCollapse: "collapse", margin: "1.5rem 0" }}>
      <caption
        style={{ padding: "0.5rem 0", textAlign: "left", fontWeight: 700 }}
      >
        {caption}
      </caption>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column} scope="col" style={cellStyle}>
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells, row) => (
          <tr key={row}>
            {cells.map((cell, column) => (
              <td key={column} style={cellStyle}>
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
