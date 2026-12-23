/*
 * PostgreSQL arrays, read and written as the database's own text. The driver reads numeric[] as
 * rounded numbers and moments without their microseconds, and TypeORM splits an enum array at every
 * comma: saving one changed element would then store the others changed too.
 */

type Nested<T> = (T | null | Nested<T>)[];

/** {a,"b, c",NULL,{d}} as a list, each element as `read` makes it. Undefined when it isn't an array's text. */
export function parsePgArray<T>(text: string, read: (element: string) => T, delimiter = ","): Nested<T> | undefined {
  const s = text.trim().replace(/^(?:\[[-+\d]+:[-+\d]+\])+=/, ""); // [0:1]={a,b}: an array that doesn't start at 1
  let at = 0;
  const space = () => { while (/\s/.test(s[at] ?? "")) at++; };
  const list = (): Nested<T> | undefined => {
    const out: Nested<T> = [];
    at++; // {
    space();
    if (s[at] === "}") { at++; return out; }
    for (;;) {
      space();
      if (s[at] === "{") {
        const inner = list();
        if (!inner) return undefined;
        out.push(inner);
      } else if (s[at] === '"') {
        let element = "";
        for (at++; s[at] !== '"'; at++) {
          if (s[at] === "\\") at++;
          if (at >= s.length) return undefined;
          element += s[at];
        }
        at++;
        out.push(read(element));
      } else {
        const from = at;
        let element = "";
        for (; at < s.length && s[at] !== delimiter && s[at] !== "}"; at++) {
          if (s[at] === "\\") at++;
          element += s[at] ?? "";
        }
        element = element.trimEnd();
        out.push(/^null$/i.test(element) && !s.slice(from, at).includes("\\") ? null : read(element));
      }
      space();
      if (s[at] === delimiter) at++;
      else if (s[at] === "}") { at++; return out; }
      else return undefined;
    }
  };
  if (s[at] !== "{") return undefined;
  const out = list();
  space();
  return out && at === s.length ? out : undefined;
}

/** The text of an array of JSON values, which the driver would take for an array of arrays. */
export function jsonArrayText(list: unknown[]): string {
  return `{${list.map((v) => (v === null || v === undefined ? "NULL" : `"${JSON.stringify(v).replace(/[\\"]/g, "\\$&")}"`)).join(",")}}`;
}

/** A JSON list of numbers with each number as text, so that no digit is lost in reading it. */
export const quoteNumbers = (json: string) => json.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)|-?\d[\d.eE+-]*/g, (m) => (m[0] === '"' ? m : `"${m}"`));

/** A moment with more digits than a Date holds. PostgreSQL reads it back as it is. */
export const isExactMoment = (v: string) => /^\d{4,}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}(?=0*[1-9])\d+(?:[+-]\d\d(?::?\d\d){0,2})?$/.test(v);

/** PostgreSQL's text for a moment as a Date, or the text when a Date can't hold it. */
export function pgMoment(text: string): Date | number | string {
  if (/^-?infinity$/i.test(text)) return text[0] === "-" ? -Infinity : Infinity;
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(?:([+-]\d\d)(?::?(\d\d))?)?$/.exec(text);
  if (!m || isExactMoment(text)) return text;
  const ms = (m[7] ?? "").padEnd(3, "0").slice(0, 3);
  const at = m[8] ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${ms}${m[8]}:${m[9] ?? "00"}`) : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +ms);
  return Number.isNaN(at.getTime()) || +m[1] < 100 ? text : at;
}
