/**
 * Relative dates in filter values: `now`, `today`, `yesterday`, `tomorrow`, optionally followed
 * by an offset such as `-7d`, `+2h` or `- 3 months`. Saved views and shared links that use them
 * stay current. Days start at local midnight on the machine running Studio, which is normally
 * the machine whose browser shows it.
 */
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
  const d = new Date(now.getTime());
  if (base !== "now") {
    d.setHours(0, 0, 0, 0);
    if (base === "yesterday") d.setDate(d.getDate() - 1);
    if (base === "tomorrow") d.setDate(d.getDate() + 1);
  }
  if (m[2]) {
    const unit = UNITS[m[4].toLowerCase()];
    if (!unit) throw new Error(`Unknown unit "${m[4]}" in "${input.trim()}": use min, h, d, w, mo or y`);
    const n = Number(m[3]) * (m[2] === "-" ? -1 : 1);
    if (unit === "min") d.setMinutes(d.getMinutes() + n);
    else if (unit === "h") d.setHours(d.getHours() + n);
    else if (unit === "d") d.setDate(d.getDate() + n);
    else if (unit === "w") d.setDate(d.getDate() + 7 * n);
    else if (unit === "mo") d.setMonth(d.getMonth() + n);
    else d.setFullYear(d.getFullYear() + n);
  }
  if (!dateOnly) return d;
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The local calendar date (`YYYY-MM-DD`) of a relative date that names a day, such as `today` or `yesterday-7d`; undefined for a moment, such as `now` or `today+2h`. */
export function relativeDay(input: unknown): string | undefined {
  const m = typeof input === "string" ? RELATIVE.exec(input) : null;
  if (!m || m[1].toLowerCase() === "now" || (m[4] && ["min", "h", undefined].includes(UNITS[m[4].toLowerCase()]))) return undefined;
  return relativeDate(input, true) as string;
}
