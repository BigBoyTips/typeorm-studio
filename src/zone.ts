import { AsyncLocalStorage } from "async_hooks";

/**
 * The time zone a request's dates are meant in. Studio's page shows times in the browser's zone (or
 * in UTC), which needn't be the zone of the machine it runs on, and says so with `timeZone`: a day
 * or a time without a zone is then the one shown. Without it, they are in this machine's own.
 */
const current = new AsyncLocalStorage<Intl.DateTimeFormat>();
const formats = new Map<string, Intl.DateTimeFormat | null>();

function formatOf(zone: string): Intl.DateTimeFormat | null {
  let f = formats.get(zone);
  if (f === undefined) {
    try {
      const n = "2-digit";
      f = new Intl.DateTimeFormat("en-US", { timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", era: "short", year: "numeric", month: n, day: n, hour: n, minute: n, second: n });
    } catch {
      f = null; // a zone this machine doesn't know: its own is used
    }
    if (formats.size > 500) formats.clear();
    formats.set(zone, f);
  }
  return f;
}

export function inZone<T>(zone: unknown, work: () => T): T {
  const f = typeof zone === "string" && zone.length <= 64 ? formatOf(zone) : null;
  return f ? current.run(f, work) : work();
}

/** The clock and calendar at `d`, as the UTC fields of a date. */
export function wallOf(d: Date): Date {
  const f = current.getStore();
  if (Number.isNaN(d.getTime())) return d;
  if (!f) return utc(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  return new Date(d.getTime() + offsetAt(f, d.getTime()));
}

/** The moment at which the clock and calendar read what the UTC fields of `w` say. */
export function momentOf(w: Date): Date {
  const f = current.getStore();
  const at = w.getTime();
  if (!f) {
    const d = new Date(2000, 0, 1);
    d.setFullYear(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate());
    d.setHours(w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds(), w.getUTCMilliseconds());
    return d;
  }
  if (Number.isNaN(at)) return w;
  // around a change of the clock, as JavaScript does it: a time that comes twice is the first, one that is skipped moves on
  const before = at - offsetAt(f, at - 86_400_000);
  if (offsetAt(f, before) === at - before) return new Date(before);
  const after = at - offsetAt(f, at + 86_400_000);
  return new Date(offsetAt(f, after) === at - after ? after : before);
}

function offsetAt(f: Intl.DateTimeFormat, at: number): number {
  const t = Math.max(-864e13 + 2 * 864e5, Math.min(864e13 - 2 * 864e5, at)); // away from the first and last moments of a Date
  const p: Record<string, string> = {};
  for (const { type, value } of f.formatToParts(t)) p[type] = value;
  const year = p.era === "BC" ? 1 - Number(p.year) : Number(p.year);
  return utc(year, Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)).getTime() - (t - (((t % 1000) + 1000) % 1000));
}

function utc(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): Date {
  const x = new Date(Date.UTC(2000, 0, 1, h, mi, s, ms));
  x.setUTCFullYear(y, mo, d);
  return x;
}

/** Midnight at the start of a day. */
export const dayStart = (y: number, mo: number, d: number): Date => momentOf(utc(y, mo, d));

const HAS_ZONE = /(?:Z|[ECMP][SD]T|(?:GMT|UTC)(?:[+-]\d{1,2}(?::?\d{2})?)?|:\d{2}(?:[.,]\d+)?\s*[+-]\d{2}(?::?\d{2})?)\s*(?:\(.*\))?\s*$/i;

const MONTH = /(?:^|[^a-z])(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;

/**
 * A date as JavaScript is to read it: 5.3.2026 has the day first wherever dates are written with dots, and JavaScript
 * takes it for May 3. Undefined for one without a year, which JavaScript takes to be 2001 ("March 5", "1.5"), and
 * for a number that isn't a year.
 */
function dateText(text: string): string | undefined {
  const dots = /^\s*(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)[T,\s]*(.*)$/s.exec(text);
  if (dots) return `${dots[3]}-${dots[2].padStart(2, "0")}-${dots[1].padStart(2, "0")}${dots[4] ? `T${dots[4].replace(/^\d:/, "0$&")}` : ""}`.trim();
  const start = /^\s*(\d{4})(-\d{2})?\s*$/.exec(text); // 2026 and 2026-03
  if (start) return `${start[1]}${start[2] ?? "-01"}-01`;
  if (/^\s*[+-]?\d{4,6}-/.test(text)) return text;
  const day = text.replace(/\d{1,2}:\d{2}.*$/s, ""); // the numbers of its time are none of the date's
  const numbers = day.match(/\d+/g) ?? [];
  return numbers.some((n) => n.length === 4) || numbers.length >= (MONTH.test(day) ? 2 : 3) ? text : undefined;
}

/** The day in a date as text, YYYY-MM-DD: the one that is written there, in whatever zone its time is. */
export function readDay(text: string): string | undefined {
  if (text.length > 100) return undefined;
  const s = dateText(text)?.trim();
  if (s === undefined) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return Number.isNaN(readMoment(s).getTime()) || utc(+iso[1], +iso[2] - 1, +iso[3]).getUTCDate() !== +iso[3] ? undefined : iso[0]; // no February 30
  const d = new Date(s.replace(/(?:\s*(?:Z|[ECMP][SD]T|(?:GMT|UTC)(?:[+-]\d{1,2}(?::?\d{2})?)?)|(:\d{2}(?:[.,]\d+)?)\s*[+-]\d{2}(?::?\d{2})?)\s*(?:\(.*\))?$/i, "$1"));
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 0 || d.getFullYear() > 9999) return undefined;
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** A date and time as text. One without a zone is in the request's, if it gives one; else as JavaScript reads it. */
export function readMoment(given: string): Date {
  // no date is that long, and reading one takes the patterns ages
  const text = given.length > 100 ? undefined : dateText(given);
  if (text === undefined) return new Date(NaN);
  if (!current.getStore() || HAS_ZONE.test(text)) {
    // JavaScript reads "0001-01-01 00:00", which .NET has for no date, as one in 2001; with a T it doesn't
    const early = /^\s*(00\d\d-\d\d-\d\d)\s+(\d\d:\d\d.*)$/.exec(text);
    return new Date(early ? `${early[1]}T${early[2].replace(/\s+/g, "").replace(",", ".")}` : text);
  }
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*$/.exec(text);
  if (m) {
    const n = m.slice(1, 7).map((x) => Number(x ?? 0));
    const w = utc(n[0], n[1] - 1, n[2], n[3], n[4], n[5], Number((m[7] ?? "").padEnd(3, "0").slice(0, 3)));
    return Number.isNaN(new Date(text.trim().replace(" ", "T").replace(",", ".")).getTime()) || w.getUTCDate() !== n[2] ? new Date(NaN) : momentOf(w);
  }
  // any other form JavaScript knows, read on this machine's clock
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? d : momentOf(utc(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()));
}
