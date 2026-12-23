/*
 * JSON documents with numbers that a JavaScript number can't hold, such as 64-bit ids. Parsed, they
 * would be rounded, and saving any other part of the document would store the rounded ones. Such a
 * document is kept as its text, and goes over the API as {"$json": "<the text>"}.
 */

/** `s` without the `ch`s it ends with. As a pattern, /0+$/ tries each run of zeros again from each of its zeros. */
export function trimEndOf(s: string, ch: string): string {
  let end = s.length;
  while (end && s[end - 1] === ch) end--;
  return s.slice(0, end);
}

const LITERALS = /"(?:[^"\\]|\\.)*(?:"|\\?$)|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g;

/** Digits and exponent of a number as written, so that 1.50, 1.5 and 15e-1 are the same. */
function canonical(number: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(number);
  if (!m) return number;
  const digits = (m[2] + (m[3] ?? "")).replace(/^0+/, "");
  const kept = trimEndOf(digits, "0");
  return kept ? `${m[1]}${kept}e${Number(m[4] ?? 0) - (m[3] ?? "").length + digits.length - kept.length}` : "0";
}

/** Whether parsing this JSON text would change one of its numbers. */
export function losesDigits(text: string): boolean {
  if (!/\d[\d.]{15}|\d[eE][-+]?\d{3}/.test(text)) return false;
  for (const [m] of text.matchAll(LITERALS)) if (m[0] !== '"' && canonical(m) !== canonical(String(Number(m)))) return true;
  return false;
}

export class ExactJson {
  constructor(readonly text: string) {}
  toJSON() {
    return { $json: this.text };
  }
}

/** The text of {"$json": "<text>"}. */
export function sentJson(v: unknown): string | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const { $json } = v as { $json?: unknown };
  return typeof $json === "string" && Object.keys(v).length === 1 ? $json : undefined;
}

/** JSON text as its value, or as ExactJson when the value would differ. Throws when it isn't JSON. */
export function readJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // a document that looks like {"$json": …} itself stays apart from one that is sent that way
  return losesDigits(text) || sentJson(value) !== undefined ? new ExactJson(text) : value;
}
