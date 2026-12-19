import type { CSSProperties, ReactElement, ReactNode } from "react";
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
}: ContrastMatrixProps): ReactElement {
  const report = measureContrast({ css, pairs, disallowed, scopes });
  const rowsByScope = new Map<string, ContrastRow[]>();
  for (const row of report.rows) {
    const rows = rowsByScope.get(row.scope);
    if (rows) rows.push(row);
    else rowsByScope.set(row.scope, [row]);
  }

  return (
    <>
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
    </>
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
}: ScaleSpecimensProps): ReactElement {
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
    <>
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
    </>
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
}): ReactElement {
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

const cellStyle: CSSProperties = {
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
  rows: ReactNode[][];
}): ReactElement {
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
