/**
 * Purges by how much of something a command holds: its length, or how many
 * commands it chains with `&&`. Unlike the fixed Analysis categories, the
 * cut-off is the user's: Analysis shows a slider, and a purge removes every
 * command at or above the value the page showed.
 *
 * Neither is something atuin can match as a search, so both purge one
 * command at a time (a purge job, as Multi-line scripts does), with the same
 * guards: a command that a longer one starts with is left out, because
 * atuin's delete would take the longer one too.
 */

export type MeasureId = "length" | "chain";

export interface Measure {
  id: MeasureId;
  label: string;
  /** What one unit of the measure is, for "500+ characters". */
  unit: { one: string; many: string };
  description: string;
  cost: string;
  /** SQL over the `history` table's `command`: the command's amount. */
  expr: string;
  /** The lowest cut-off accepted; below it the group stops meaning anything. */
  floor: number;
  /** The highest cut-off accepted: far beyond any real command. */
  ceiling: number;
  /** The cut-off Analysis starts at. */
  initial: number;
  /** The slider's range; the number box takes any value from floor to ceiling. */
  slider: { max: number; step: number };
}

export const MEASURES: Record<MeasureId, Measure> = {
  length: {
    id: "length",
    label: "Long commands",
    unit: { one: "character", many: "characters" },
    description:
      "Commands at least this long, one line or many: pasted scripts, long " +
      "pipelines, an agent's one-off invocations. Multi-line scripts are " +
      "counted here too when they are long enough.",
    cost:
      "Some: a long command is costly to retype, which is what history is " +
      "for. Check the sample at the length you pick.",
    // Characters, not bytes: SQLite's length() of TEXT.
    expr: "length(command)",
    floor: 100,
    ceiling: 1_000_000,
    initial: 500,
    slider: { max: 5000, step: 50 },
  },
  chain: {
    id: "chain",
    label: "Chained commands",
    unit: { one: "&&", many: "&&" },
    description:
      "Commands that run several in one go, joined with `&&` — `cd x && " +
      "bun install && bun test`. Counts `&&` only, not `;` or `||`.",
    cost:
      "Some: a chain you built once is a recipe you may want again. Each " +
      "part may also be in the history on its own.",
    // Occurrences of "&&": what replace() took out, two characters each.
    expr: "((length(command) - length(replace(command, '&&', ''))) / 2)",
    floor: 1,
    ceiling: 10_000,
    initial: 3,
    slider: { max: 20, step: 1 },
  },
};

/** The measure called `id`, or undefined for an unknown one. */
export function measureOf(id: string): Measure | undefined {
  return Object.hasOwn(MEASURES, id) ? MEASURES[id as MeasureId] : undefined;
}

/** Why `min` is not a cut-off `measure` accepts, or null when it is. */
export function refuseCutoff(measure: Measure, min: number): string | null {
  if (!Number.isInteger(min)) return `${measure.label}: the cut-off must be a whole number.`;
  if (min < measure.floor) return `${measure.label}: the cut-off is at least ${measure.floor.toLocaleString()}.`;
  if (min > measure.ceiling) return `${measure.label}: the cut-off is at most ${measure.ceiling.toLocaleString()}.`;
  return null;
}

/** "500+ characters", "3+ &&". */
export function describeCutoff(measure: Measure, min: number): string {
  return `${min.toLocaleString()}+ ${min === 1 ? measure.unit.one : measure.unit.many}`;
}
