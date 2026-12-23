/**
 * Reading SQL text without parsing it: where strings, quoted names, comments and dollar-quoted
 * bodies end, and so where statements do. The rules differ per database; `driver` is TypeORM's
 * name for it. The UI has the same rules in `skipSqlToken` (ui/app.js).
 */

const isPostgres = (driver: string) => /postgres|cockroach/.test(driver);
const isMysql = (driver: string) => /mysql|mariadb/.test(driver);

/** The offset after the string, quoted name or comment that starts at `i`, or `i` when none does. */
export function skipToken(sql: string, i: number, driver: string): number {
  const ch = sql[i];
  const next = sql[i + 1];
  const after = (end: string, from: number) => {
    const at = sql.indexOf(end, from);
    return at < 0 ? sql.length : at + end.length;
  };
  // MySQL reads 5--1 as 5 - (-1): its comment needs a space after the dashes
  if (ch === "-" && next === "-" && (!isMysql(driver) || /^\s?$/.test(sql[i + 2] ?? ""))) return after("\n", i);
  if (ch === "#" && isMysql(driver)) return after("\n", i);
  if (ch === "/" && next === "*") {
    if (!isPostgres(driver) && driver !== "mssql") return after("*/", i + 2);
    // comments nest here
    let depth = 1;
    let j = i + 2;
    while (j < sql.length && depth) {
      const two = sql.slice(j, j + 2);
      if (two === "/*") depth++;
      else if (two === "*/") depth--;
      j += two === "/*" || two === "*/" ? 2 : 1;
    }
    return j;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    // a backslash escapes in MySQL's strings and in PostgreSQL's E'…'
    const escapes = isMysql(driver) ? ch !== "`" : isPostgres(driver) && ch === "'" && /(^|[^\w$])e$/i.test(sql.slice(Math.max(0, i - 2), i));
    let j = i + 1;
    while (j < sql.length) {
      if (sql[j] === ch) {
        if (sql[j + 1] !== ch) return j + 1;
        j += 2;
      } else j += escapes && sql[j] === "\\" ? 2 : 1;
    }
    return sql.length;
  }
  // Oracle's q'[it's]'
  const q = driver === "oracle" && /^q'\S$/i.test(sql.slice(i, i + 3)) && !/[\w$]/.test(sql[i - 1] ?? "") ? sql[i + 2] : "";
  if (q) return after(`${{ "[": "]", "(": ")", "{": "}", "<": ">" }[q] ?? q}'`, i + 3);
  // [quoted name]; in PostgreSQL an array
  if (ch === "[" && /mssql|sqlite|sqljs/.test(driver)) {
    let end = after("]", i + 1);
    while (driver === "mssql" && sql[end] === "]") end = after("]", end + 1); // ]] is a bracket in the name
    return end;
  }
  if (ch === "$" && isPostgres(driver) && !/[\w$]/.test(sql[i - 1] ?? "")) {
    const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 70));
    if (tag) return after(tag[0], i + tag[0].length);
  }
  return i;
}

/** The text without comments, and with strings and quoted names emptied. MySQL runs what is in a comment that starts with an exclamation mark. */
export function codeOnly(sql: string, driver: string): string {
  let out = "";
  for (let i = 0; i < sql.length; ) {
    const end = skipToken(sql, i, driver);
    if (end === i) out += sql[i++];
    else {
      const comment = /^(--|#|\/\*)/.test(sql.slice(i, i + 2));
      out += !comment ? "''" : isMysql(driver) && /^\/\*M?!/.test(sql.slice(i, i + 4)) ? sql.slice(i, end) : " ";
      i = end;
    }
  }
  return out;
}

/** Whether the text holds more than comments. */
export const hasCode = (sql: string, driver: string) => !!codeOnly(sql, driver).trim();

export interface SqlPiece {
  text: string;
  /** Offsets in the input; `leading` counts the whitespace before the text. */
  from: number;
  to: number;
  leading: number;
}

/** A line that ends a batch in SQL Server's own tools, `GO` or `GO 5` (run it five times), from offset `i`. */
function goLine(sql: string, i: number): { length: number; times: number } | null {
  const m = /^[ \t]*go(?:[ \t]+(\d+))?[ \t]*;?[ \t]*(?:--[^\n]*)?(?:\r?\n|$)/i.exec(sql.slice(i, i + 200));
  return m && { length: m[0].length, times: m[1] === undefined ? 1 : Number(m[1]) };
}

/** A line that changes what ends a statement in MySQL's own tools, such as `DELIMITER $$`, from offset `i`. */
function delimiterLine(sql: string, i: number): { length: number; delimiter: string } | null {
  const m = /^[ \t]*delimiter[ \t]+(\S+)[^\n]*(?:\n|$)/i.exec(sql.slice(i, i + 200));
  return m && { length: m[0].length, delimiter: m[1] };
}

/** A line with only a slash, which ends a statement or a PL/SQL block in Oracle's own tools, from offset `i`. */
const slashLine = (sql: string, i: number) => /^[ \t]*\/[ \t]*(?:\r?\n|$)/.exec(sql.slice(i, i + 200))?.[0].length ?? 0;

const lineStart = (sql: string, i: number) => i === 0 || sql[i - 1] === "\n";

const piece = (sql: string, from: number, to: number): SqlPiece => {
  const raw = sql.slice(from, to);
  return { text: raw.trim(), from, to, leading: raw.length - raw.trimStart().length };
};

/** Split a SQL Server script on its `GO` lines. */
export function splitBatches(sql: string): (SqlPiece & { times: number })[] {
  const out: (SqlPiece & { times: number })[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; ) {
    const go = lineStart(sql, i) ? goLine(sql, i) : null;
    if (go) {
      out.push({ ...piece(sql, start, i), times: go.times });
      start = i += go.length;
    } else i = Math.max(skipToken(sql, i, "mssql"), i + 1);
  }
  out.push({ ...piece(sql, start, sql.length), times: 1 });
  return out.filter((b) => hasCode(b.text, "mssql"));
}

/**
 * Whether a statement has a body that its semicolons belong to, by its text up to the first of them:
 * "batch" when nothing ends it but the end of the batch or block, "end" when the END after a semicolon does.
 */
function bodyOf(text: string, driver: string): "batch" | "end" | null {
  if (isMysql(driver) || !/^\s*(create|alter|begin|declare|--|\/\*)/i.test(text)) return null;
  const code = codeOnly(text, driver);
  // a block goes on up to a line with a slash
  if (driver === "oracle") return /^\s*(begin|declare|create\s+(or\s+replace\s+)?((non)?editionable\s+)?(procedure|function|trigger|package|type\s+body))\b/i.test(code) ? "batch" : null;
  // nothing can follow one in its batch
  if (driver === "mssql") return /^\s*(create|alter)\s+(or\s+alter\s+)?(proc|procedure|function|trigger)\b/i.test(code) ? "batch" : null;
  const body = /sqlite|sqljs/.test(driver)
    ? /^\s*create\s+(temp(orary)?\s+)?trigger\b/i.test(code) && /\bbegin\b/i.test(code)
    : isPostgres(driver) && /^\s*create\b[\s\S]*\bbegin\s+atomic\b/i.test(code);
  return body ? "end" : null;
}

/**
 * Split on the semicolons between statements, on SQL Server's `GO` and Oracle's `/` lines, and on what a MySQL
 * `DELIMITER` line says. The semicolons in the body of an SQLite trigger, a PostgreSQL BEGIN ATOMIC
 * function or a SQL Server routine belong to it.
 */
export function splitStatements(sql: string, driver = ""): SqlPiece[] {
  const out: SqlPiece[] = [];
  let start = 0;
  let delimiter = ";";
  let body: ReturnType<typeof bodyOf> | undefined; // of the statement that starts at `start`, once it had a semicolon
  let last = 0; // that semicolon, so that no text is read twice: a procedure can have thousands
  const startAt = (next: number) => {
    start = last = next;
    body = undefined;
  };
  const push = (end: number, next: number) => {
    const p = piece(sql, start, end);
    if (p.text) out.push(p);
    startAt(next);
  };
  for (let i = 0; i < sql.length; ) {
    if (lineStart(sql, i)) {
      const go = driver === "mssql" ? goLine(sql, i) : null;
      const change = isMysql(driver) ? delimiterLine(sql, i) : null;
      const slash = driver === "oracle" ? slashLine(sql, i) : 0;
      if (go) push(i, i + go.length);
      else if (slash) push(i, i + slash);
      else if (change && !hasCode(sql.slice(start, i), driver)) {
        delimiter = change.delimiter;
        startAt(i + change.length);
      }
      if (start > i) {
        i = start;
        continue;
      }
    }
    if (delimiter !== ";" && sql.startsWith(delimiter, i)) {
      push(i, i + delimiter.length);
      i = start;
      continue;
    }
    const end = skipToken(sql, i, driver);
    if (end === i && sql[i] === ";" && delimiter === ";") {
      if (body === undefined) body = bodyOf(sql.slice(start, i), driver);
      // the END of the body follows a semicolon, the END of a CASE doesn't
      if (!body || (body === "end" && /(;|\batomic|\bbegin)\s*end\s*$/i.test(codeOnly(sql.slice(last, i), driver)))) push(i, i + 1);
      else last = i;
    }
    i = Math.max(end, i + 1);
  }
  push(sql.length, sql.length);
  return out;
}

/** Whether a MySQL script says itself where its statements end. */
export const hasDelimiter = (sql: string) => /^[ \t]*delimiter[ \t]+\S/im.test(sql);
