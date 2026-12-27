/**
 * Takes the workflow templates apart by their indentation. The templates have one
 * style, so this needs no YAML parser. actionlint checks the YAML.
 */

export interface Step {
  text: string;
  name: string | null;
  /** The script as Bash gets it. */
  run: string | null;
}

export const withoutComments = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

/** The text of each job, by its key. */
export function jobsOf(workflow: string): Record<string, string> {
  const [, jobs = ""] = workflow.split(/^jobs:\n/m);
  return Object.fromEntries(
    jobs
      .split(/^(?= {2}[\w-]+:\n)/m)
      .filter((part) => /^ {2}\w/.test(part))
      .map((part) => [part.slice(2, part.indexOf(":")), part]),
  );
}

export function stepsOf(job: string): Step[] {
  const [, steps = ""] = job.split(/^ {4}steps:\n/m);
  return steps
    .split(/^(?= {6}- )/m)
    .filter((part) => part.startsWith("      - "))
    .map((text) => {
      const line = /^ {8}run: (?!\|)(.+)$/m.exec(text)?.[1];
      const block = /^ {8}run: \|\n([^]*)$/m.exec(text)?.[1];
      return {
        text,
        name: /^ {6}- name: (.+)$/m.exec(text)?.[1] ?? null,
        run: block?.replace(/^ {10}/gm, "") ?? line ?? null,
      };
    });
}
