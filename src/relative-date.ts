/**
 * Relative dates in filter values: `now`, `today`, `yesterday`, `tomorrow`, optionally followed
 * by an offset such as `-7d`, `+2h` or `- 3 months`. Saved views and shared links that use them
 * stay current. Days start at midnight in the time zone of the request (see zone.ts).
 */
import { momentOf, wallOf } from "./zone";

const UNITS: Record<string, "min" | "h" | "d" | "w" | "mo" | "y"> = {
  min: "min", mins: "min", minute: "min", minutes: "min",
  h: "h", hr: "h", hrs: "h", hour: "h", hours: "h",
  d: "d", day: "d", days: "d",
  w: "w", wk: "w", wks: "w", week: "w", weeks: "w",
  mo: "mo", mon: "mo", month: "mo", months: "mo",
  y: "y", yr: "y", yrs: "y", year: "y", years: "y",
};
const RELATIVE = /^\s*(now|today|yesterday|tomorrow)\s*(?:([+-])\s*(\d{1,6})\s*([a-z]+))?\s*$/i;

/** Words a relative date may start with, for hints in the UI and errors. */
export const RELATIVE_DATE_HINT = "now, today, yesterday, tomorrow, optionally ± an offset such as today-7d or now-2h";

/**
 * The moment `input` names, or undefined when it isn't a relative date. With `dateOnly` the
 * result is the local calendar date as `YYYY-MM-DD`, for `date` columns.
 */
export function relativeDate(input: unknown, dateOnly = false, now: Date = new Date()): Date | string | undefined {
  if (typeof input !== "string") return undefined;
  const m = RELATIVE.exec(input);
  if (!m) return undefined;
  const base = m[1].toLowerCase();
  let d = wallOf(now); // on the clock: its UTC fields
  if (base !== "now") {
    d.setUTCHours(0, 0, 0, 0);
    if (base === "yesterday") d.setUTCDate(d.getUTCDate() - 1);
    if (base === "tomorrow") d.setUTCDate(d.getUTCDate() + 1);
  }
  if (m[2]) {
    const unit = UNITS[m[4].toLowerCase()];
    if (!unit) throw new Error(`Unknown unit "${m[4]}" in "${input.trim()}": use min, h, d, w, mo or y`);
    const n = Number(m[3]) * (m[2] === "-" ? -1 : 1);
    // two hours ago is two hours, also when the clock has changed since
    if (unit === "min" || unit === "h") {
      const at = new Date((base === "now" ? now : momentOf(d)).getTime() + n * (unit === "h" ? 3_600_000 : 60_000));
      if (!dateOnly) return at;
      d = wallOf(at);
    } else if (unit === "d") d.setUTCDate(d.getUTCDate() + n);
    else if (unit === "w") d.setUTCDate(d.getUTCDate() + 7 * n);
    else if (unit === "mo") d.setUTCMonth(d.getUTCMonth() + n);
    else d.setUTCFullYear(d.getUTCFullYear() + n);
  }
  if (!dateOnly) return base === "now" && !m[2] ? new Date(now.getTime()) : momentOf(d);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/** The local calendar date (`YYYY-MM-DD`) of a relative date that names a day, such as `today` or `yesterday-7d`; undefined for a moment, such as `now` or `today+2h`. */
export function relativeDay(input: unknown): string | undefined {
  const m = typeof input === "string" ? RELATIVE.exec(input) : null;
  if (!m || m[1].toLowerCase() === "now" || (m[4] && ["min", "h", undefined].includes(UNITS[m[4].toLowerCase()]))) return undefined;
  return relativeDate(input, true) as string;
}
