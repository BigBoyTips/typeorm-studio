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
  // [quoted name]; in PostgreSQL an array
  if (ch === "[" && /mssql|sqlite|sqljs/.test(driver)) return after("]", i + 1);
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

/**
 * Split on the semicolons between statements. The ones inside an SQLite trigger, or a PostgreSQL
 * function with a BEGIN ATOMIC body, belong to it.
 */
export function splitStatements(sql: string, driver = ""): SqlPiece[] {
  const out: SqlPiece[] = [];
  let start = 0;
  const push = (end: number) => {
    const raw = sql.slice(start, end);
    if (raw.trim()) out.push({ text: raw.trim(), from: start, to: end, leading: raw.length - raw.trimStart().length });
    start = end + 1;
  };
  const sqlite = /sqlite|sqljs/.test(driver);
  /** What kept the last semicolon from ending the statement: read once, a body can be long. */
  let body = false;
  let bodyFrom = 0;
  for (let i = 0; i < sql.length; ) {
    const end = skipToken(sql, i, driver);
    if (end > i) i = end;
    else {
      if (sql[i] === ";") {
        if (!body && (sqlite || isPostgres(driver))) {
          const code = codeOnly(sql.slice(start, i), driver);
          body = sqlite ? /^\s*create\s+(temp(orary)?\s+)?trigger\b/i.test(code) && /\bbegin\b/i.test(code) : /^\s*create\b[\s\S]*\bbegin\s+atomic\b/i.test(code);
          bodyFrom = start;
        }
        // the END of the body follows a semicolon, the END of a CASE doesn't
        if (body && /(;|\batomic|\bbegin)\s*end\s*$/i.test(codeOnly(sql.slice(bodyFrom, i), driver))) body = false;
        if (body) bodyFrom = i;
        else push(i);
      }
      i++;
    }
  }
  push(sql.length);
  return out;
}
