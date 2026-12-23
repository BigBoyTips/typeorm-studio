import { StudioError, type ColumnMetadata } from "./adapter";
import { readMoment } from "./zone";

/*
 * A column with a `transformer` shows what its `from` makes of the stored value, and saves what its
 * `to` makes of the entity's: a true for the "Y" in a varchar, a list for "a;b", an object for "1,2".
 * Typed, pasted or filtered for, all of them arrive as text, and the column's type doesn't tell what
 * they stand for. Its transformer does: the right reading is the one that comes back as it went in.
 */

type Transformer = { to(v: unknown): unknown; from(v: unknown): unknown };

/** What toString() makes of an object that has none of its own. */
const NO_TEXT = /\[object \w+\]/;

export const isPlain = (v: unknown): boolean => typeof v === "object" && v !== null && (Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v)));

/** A value as the UI gets it: a date and a bigint as text, a class by its toJSON. */
function sent(v: unknown): unknown {
  const text = JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? String(x) : x instanceof Set || x instanceof Map ? [...x] : x && isPlain(x) && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
  return text === undefined ? null : JSON.parse(text);
}
const textOf = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

const brief = (text: string) => (text.length > 60 ? text.slice(0, 60) + "…" : text);

/** What `text` stands for in a column with a transformer. `read` reads it by the column's type alone. */
export function readTransformed(c: ColumnMetadata, text: string, read: (v: unknown) => unknown): unknown {
  const all = ([] as Transformer[]).concat(c.transformer as unknown as Transformer);
  const to = (v: unknown) => all.reduce((x, t) => t.to(x), v);
  const from = (v: unknown) => [...all].reverse().reduce((x, t) => t.from(x), v);

  let problem: unknown;
  let shownAs = "null";
  const alike: unknown[] = [];
  /** Whether `x` comes back as it was. One that comes back as another of its kind (trimmed, rounded) is `alike`. */
  const fits = (x: unknown): boolean => {
    const stored = to(x);
    if (stored === undefined || stored === null) return false;
    if (typeof stored === "string" && NO_TEXT.test(stored)) return false; // it takes a class, whose text this isn't
    if (typeof x !== "string" && (stored === x ? typeof x === "object" : isPlain(stored))) return false; // left as it is, so not a value it knows
    const given = sent(x);
    let shown: unknown = null;
    try {
      shown = sent(from(stored));
    } catch {
      // it can only be written
    }
    if (textOf(shown) === textOf(given)) return true;
    if (shownAs === "null") shownAs = kindOf(shown);
    if (kindOf(shown) === kindOf(given)) alike.push(x);
    return false;
  };
  const tryIt = (make: () => unknown): { value: unknown } | undefined => {
    try {
      const value = make();
      return fits(value) ? { value } : alike.length ? { value: alike[0] } : undefined;
    } catch (e) {
      problem ??= e;
      return undefined;
    }
  };

  /** The Set or Map that a transformer gives, which is shown as a list. */
  const collection = (list: unknown[]): { value: unknown } | undefined => {
    for (const make of [() => new Map(list as [unknown, unknown][]), () => new Set(list)]) {
      try {
        const x = make(), stored = to(x), back = from(stored);
        if (stored === x) return undefined;
        if (back instanceof Map ? x instanceof Map : back instanceof Set && x instanceof Set) return { value: x };
      } catch {
        // not that one
      }
    }
    return undefined;
  };

  const s = text.trim();
  // an object first: a transformer that takes any JSON takes its text as well, and would store that
  const json = /^[[{]/.test(s) ? parsed(s) : undefined;
  const object = json === undefined ? undefined : (Array.isArray(json) && collection(json)) || tryIt(() => json);
  if (object) return object.value;

  // then the text itself, where the transformer shows just that: usr_12 for a 12, 31/01/2024 for a date
  let better: string | undefined;
  let exact = false;
  try {
    const stored = to(text);
    if (stored !== null && stored !== undefined && stored !== text) {
      const shown = from(stored);
      exact = shown === text;
      if (typeof stored !== "object") read(String(stored)); // no NaN for a number, no 13th month
      if (exact) return text;
      if (typeof shown === "string") better = shown;
    }
  } catch {
    // it takes no text, or not this one. In its own notation, but nothing that can be stored: not to be read in another way.
    if (exact) throw new StudioError(`"${brief(text)}" is not a value of ${c.databasePath}`);
  }

  problem = undefined;
  shownAs = "null";
  let typed: unknown;
  let refused: unknown;
  try {
    typed = read(text);
  } catch (e) {
    refused = e; // no number for a numeric column; a true or a date may still be what it shows
  }
  const plain = refused ? undefined : tryIt(() => typed);
  if (plain) return plain.value;
  // written as it is stored (Y for true), or as the class of the application that only its transformer makes
  const own = () => tryIt(() => {
    const x = from(typed);
    const stored = to(x);
    // 2.5 for a 2.50, and a date, count as the same
    if (String(stored) !== String(typed) && !(s && Number(stored) === Number(typed))) throw new Error("not as stored");
    return x;
  });
  if (!refused && problem === undefined && !/array|object|boolean/.test(shownAs)) {
    // nothing says it is wrong, unless nothing at all came of it: a class whose own field is stored
    // or it is a true where the transformer shows, and takes, yes
    return (to(typed) === undefined || typeof typed === "boolean" ? own()?.value : undefined) ?? typed;
  }
  const why = problem instanceof Error ? ` (its transformer: ${problem.message})` : "";
  const kind = shownAs;

  const other =
    (/^(true|t|yes|y|on|1)$/i.test(s) ? tryIt(() => true) : /^(false|f|no|n|off|0)$/i.test(s) ? tryIt(() => false) : undefined) ??
    (/^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s) ? tryIt(() => Number(s)) : undefined) ??
    (/^\d{4}-\d{2}-\d{2}/.test(s) ? tryIt(() => readMoment(text)) : undefined);
  if (other) return other.value;
  if (refused) {
    if (better === undefined) throw refused;
    throw new StudioError(`"${brief(text)}" is not a value of ${c.databasePath}: it would be shown as "${brief(better)}"`);
  }
  const made = own();
  if (made) return made.value;
  const like = { array: ", which is a list such as [\"a\",\"b\"]", object: ", which is an object such as {\"a\":1}", boolean: ", which is true or false" }[kind] ?? "";
  throw new StudioError(`"${brief(text)}" is not a value of ${c.databasePath}${like}${why}`);
}

/** Whether the transformer takes this number as it is, and not only an object of a class. */
export function takes(c: ColumnMetadata, n: number): boolean {
  try {
    const x = ([] as Transformer[]).concat(c.transformer as unknown as Transformer).reduce((v: unknown, t) => t.to(v), n);
    return x !== undefined && !(typeof x === "string" && NO_TEXT.test(x));
  } catch {
    return false;
  }
}

/**
 * Whether an object that a transformer gave can be made again from its JSON, which is all that the UI gets of it and sends.
 * "never" if no other of its class can either: the transformer calls its methods, which JSON hasn't got.
 */
export function readsBack(c: ColumnMetadata, value: object, stored: unknown, key: boolean): boolean | "never" {
  if (isPlain(value) || value instanceof Date || value instanceof Uint8Array || value instanceof Set || value instanceof Map) return true;
  if (key) return "never";
  try {
    const json = sent(value);
    if (json === null || typeof json !== "object") return true;
    const again = ([] as Transformer[]).concat(c.transformer as unknown as Transformer).reduce((x: unknown, t) => t.to(x), json);
    return textOf(sent(again)) === textOf(sent(stored));
  } catch (e) {
    return e instanceof TypeError && /is not a function/.test(e.message) ? "never" : false; // or it refers to itself
  }
}

/** What a JSON column's transformer takes for the JSON `value`: the value itself, or the class, Set, Map or text that it is shown for. */
export function jsonFor(c: ColumnMetadata, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const made = shownFor(c, value);
  return made ? made.value : value;
}

/** What the transformer takes for `value`, if that is something it shows. */
export function shownFor(c: ColumnMetadata, value: unknown): { value: unknown } | undefined {
  const all = ([] as Transformer[]).concat(c.transformer as unknown as Transformer);
  const to = (v: unknown) => all.reduce((x, t) => t.to(x), v);
  const from = (v: unknown) => [...all].reverse().reduce((x, t) => t.from(x), sent(v)); // as it is read: from JSON
  const plain = (x: unknown) => textOf(sent(typeof x === "string" ? (parsed(x) ?? x) : x));
  const wanted = plain(value);
  const fits = (make: () => unknown, check: (x: unknown, stored: unknown) => boolean) => {
    try {
      const x = make(), stored = to(x);
      return stored !== undefined && stored !== null && check(x, stored) ? { value: x } : undefined;
    } catch {
      return undefined;
    }
  };
  const shown = (_x: unknown, stored: unknown) => plain(from(stored)) === wanted;
  const kept = (x: unknown, stored: unknown) => x !== value && plain(stored) === wanted;
  // a list first as what is shown as one: a transformer may take a list for a Set, and store no size of it
  const listed = Array.isArray(value)
    ? fits(() => new Set(value), (x, stored) => from(stored) instanceof Set && shown(x, stored)) ??
      fits(() => new Map(value as [unknown, unknown][]), (x, stored) => from(stored) instanceof Map && shown(x, stored))
    : undefined;
  return (
    listed ??
    fits(() => value, shown) ??
    fits(() => JSON.stringify(value), (x, stored) => typeof from(stored) === "string" && shown(x, stored)) ??
    fits(() => from(value), kept) // as it is stored
  );
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
