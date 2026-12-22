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

/** A date and time as text. One without a zone is in the request's, if it gives one; else as JavaScript reads it. */
export function readMoment(text: string): Date {
  if (text.length > 100) return new Date(NaN); // no date is that long, and reading one takes the patterns ages
  if (!current.getStore() || HAS_ZONE.test(text)) return new Date(text);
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
