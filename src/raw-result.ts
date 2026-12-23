import { getHeapStatistics } from "v8";
import type { DataSource, ObjectLiteral, QueryRunner, SelectQueryBuilder } from "typeorm";
import { logStudioOperation } from "./insights";

/** One result: its columns in order, and its rows keyed by them. */
export interface RawTable {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows returned, or rows changed by a statement that returns none. */
  rowCount: number;
  /** There were more rows than are kept, see Budget. */
  truncated?: true;
}

/**
 * The most rows of a statement that are kept. `SELECT *` from a table of millions would fill the memory of this
 * process, and end it: the application too, where Studio is a part of it. The statement still runs to its end.
 */
export const RAW_MAX_ROWS = 100_000;

/** About how much a value takes, here and in the reply. */
function sizeOf(v: unknown): number {
  if (typeof v === "string") return 16 + v.length;
  if (!v || typeof v !== "object" || v instanceof Date) return 16;
  if (ArrayBuffer.isView(v)) return 16 + v.byteLength;
  let n = 16;
  if (Array.isArray(v)) for (const x of v) n += sizeOf(x);
  else for (const k in v) n += k.length + sizeOf((v as Record<string, unknown>)[k]);
  return n;
}

/** What one request may keep of the rows it reads, in all of its statements. */
export class Budget {
  /** About the most bytes: an eighth of the memory that Node may use, and 250 MB at most. */
  static max = Math.min(250_000_000, Math.floor(getHeapStatistics().heap_size_limit / 8));
  /** Rows were let go of. */
  cut = false;
  left: number;
  /** `copies`: how often the reply has each row. */
  constructor(copies = 1) {
    this.left = Budget.max / copies;
  }
  /** Whether there is room for a row beside `held` others of its result. Of each result the first one is kept. */
  keeps(held: number, row: unknown, size = sizeOf): boolean {
    if (held >= RAW_MAX_ROWS || (held && this.left <= 0)) {
      this.cut = true;
      return false;
    }
    this.left -= size(row);
    return true;
  }
}

/** A list for a driver to fill, which lets go of what is more than that. */
function capped(list: unknown[], budget: Budget): unknown[] {
  let more = 0;
  Object.defineProperties(list, {
    push: { value: (...rows: unknown[]) => { for (const r of rows) budget.keeps(list.length, r) ? (list[list.length] = r) : more++; return list.length; } },
    more: { get: () => more },
  });
  return list;
}
/** The same for a command of mysql2, which puts the rows of the result that it reads there. */
function capCommand<T>(command: T, budget: Budget): T {
  if (command && typeof command === "object" && "_currentRows" in command) {
    let list = command._currentRows;
    Object.defineProperty(command, "_currentRows", { get: () => list, set: (to) => (list = Array.isArray(to) ? capped(to, budget) : to) });
  }
  return command;
}
/** The same for node-postgres: sends a query that asks before it reads a row. Null if this isn't node-postgres, or its native version. */
function pgHeld(conn: object, original: (...args: unknown[]) => unknown, config: object, rest: unknown[], budget: Budget): { sent: unknown } | null {
  const Query = (conn.constructor as { Query?: PgQuery }).Query;
  if (!("connectionParameters" in conn) || !Query?.prototype?.handleDataRow) return null;
  const send = (answer: (e: unknown, r: unknown) => void) => {
    const query = new Query({ ...config, ...(Array.isArray(rest[0]) ? { values: rest[0] } : {}) }, undefined, answer);
    const keep = query.handleDataRow;
    query.handleDataRow = function (row) {
      if (budget.keeps(this._result?.rows?.length ?? 0, row, () => row.length ?? 0)) keep.call(this, row);
    };
    return original.call(conn, query);
  };
  const done = rest[rest.length - 1];
  if (typeof done === "function") return { sent: send(done as (e: unknown, r: unknown) => void) }; // TypeORM's way with CockroachDB
  return { sent: new Promise((resolve, reject) => send((e, r) => (e ? reject(e) : resolve(r)))) };
}
/** While `work` runs, what this runner's connection reads stays within the budget (PostgreSQL and MySQL). */
export async function holding<T>(runner: QueryRunner, budget: Budget, work: () => Promise<T>): Promise<T> {
  const conn = (await runner.connect()) as { query?: (...args: unknown[]) => unknown } | undefined;
  if (typeof conn?.query !== "function") return work();
  const own = Object.getOwnPropertyDescriptor(conn, "query");
  const original = conn.query;
  conn.query = function (this: unknown, q: unknown, ...rest: unknown[]) {
    const held = typeof q === "string" ? pgHeld(conn, original, { text: q }, rest, budget) : null;
    return held ? held.sent : capCommand(original.call(this, q, ...rest), budget);
  };
  try {
    return await work();
  } finally {
    if (own) Object.defineProperty(conn, "query", own);
    else delete conn.query;
  }
}
/** The rows of a query that Studio built, within the budget, in the form that TypeORM gives them. */
export async function heldRows(ds: DataSource, runner: QueryRunner, qb: SelectQueryBuilder<ObjectLiteral>, budget: Budget): Promise<Record<string, unknown>[]> {
  const work = () => qb.setQueryRunner(runner).getRawMany();
  const { type } = ds.options;
  if (type === "mssql") return streaming(runner, budget, work);
  if (type !== "better-sqlite3" && type !== "sqljs") return holding(runner, budget, work);
  // SQLite's query runner is the application's too: read directly
  const conn = (await runner.connect()) as { prepare: (sql: string) => SqliteStatement };
  const [text, values] = qb.getQueryAndParameters();
  return sqliteLogged(ds, runner, text, values, (given) => {
    const rows = capped([], budget);
    for (const row of type === "sqljs" ? sqljsRows(conn as unknown as Sqljs, text, given) : conn.prepare(text).iterate(...given)) {
      rows.push(row);
      if (budget.cut) break;
    }
    return rows as Record<string, unknown>[];
  });
}

function* sqljsRows(conn: Sqljs, text: string, values: unknown[]) {
  const stmt = conn.prepare(text);
  try {
    stmt.bind(values);
    while (stmt.step()) yield stmt.getAsObject();
  } finally {
    stmt.free();
  }
}

type MssqlClass = new (parent: unknown) => { query(text: string): Promise<object>; on(event: string, listener: (x: never) => void): unknown };
/** While `work` runs, this runner, which is Studio's own, reads the rows of SQL Server one by one. */
async function streaming<T>(runner: QueryRunner, budget: Budget, work: () => Promise<T>): Promise<T> {
  const own = runner as unknown as { driver: { mssql: { Request: MssqlClass } } };
  const { driver } = own, { mssql } = driver;
  class Request extends mssql.Request {
    async query(text: string) {
      const read = mssqlSets(this, budget);
      const result = await super.query(text);
      const recordsets = read();
      return { ...result, recordsets, recordset: recordsets[0] };
    }
  }
  own.driver = Object.create(driver, { mssql: { value: Object.create(mssql, { Request: { value: Request } }) } }) as typeof driver;
  try {
    return await work();
  } finally {
    own.driver = driver;
  }
}
/** Says of a table how many rows there were. */
const outOf = (table: RawTable, total: number): RawTable => (total > table.rows.length ? { ...table, rowCount: total, truncated: true } : table);
const moreOf = (list: unknown) => (list as { more?: number }).more ?? 0;

type Read = (value: unknown) => unknown;

/**
 * Rows read by position as objects. Two columns can have one name (`SELECT * FROM a JOIN b`): as
 * plain objects the second would replace the first, so it is named `id (2)`.
 */
function tableOf(names: string[], rows: unknown[][], reads: (Read | undefined)[] = []): RawTable {
  const taken = new Set(names);
  const seen = new Set<string>();
  const columns = names.map((name) => {
    const base = name || "(no name)";
    let unique = base;
    for (let n = 2; seen.has(unique) || (unique !== name && taken.has(unique)); n++) unique = `${base} (${n})`;
    seen.add(unique);
    return unique;
  });
  return {
    columns,
    rows: rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, reads[i] ? reads[i]!(r[i]) : r[i]]))),
    rowCount: rows.length,
  };
}

/** Rows that are objects already, from a driver that can't return them by position. */
function objectRows(records: unknown, affected: unknown): RawTable {
  const list: unknown[] = Array.isArray(records) ? (Array.isArray(records[0]) ? (records[0] as unknown[]) : records) : [];
  const rows = list.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r));
  return { columns: [...new Set(rows.flatMap((r) => Object.keys(r)))], rows, rowCount: rows.length || (typeof affected === "number" ? affected : 0) };
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** A date without a time, which drivers return as midnight somewhere: `offset` minutes from UTC, or the server's own zone. */
export const dateOnly = (offset: number | null): Read => (v) => {
  if (!(v instanceof Date) || Number.isNaN(v.getTime())) return v;
  // as PostgreSQL writes it: JavaScript's year 0 is 1 BC
  if (offset === null && v.getFullYear() < 1) return `${pad(1 - v.getFullYear(), 4)}-${pad(v.getMonth() + 1)}-${pad(v.getDate())} BC`;
  if (offset === null) return `${pad(v.getFullYear(), 4)}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
  const d = new Date(v.getTime() + offset * 60_000);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

/** A moment of MySQL as text, in the zone that the driver writes it in. What isn't one, such as 0000-00-00 00:00:00, stays text. */
export function mysqlMoment(text: string, offset: number | null): Date | string {
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)$/.exec(text);
  if (!m) return text;
  const at = offset === null ? new Date(`${m[1]}T${m[2]}`) : new Date(Date.parse(`${m[1]}T${m[2]}Z`) - offset * 60_000);
  return Number.isNaN(at.getTime()) ? text : at;
}

/** The `timezone` option of the MySQL drivers: "local", "Z" or "+02:00". */
export function mysqlOffset(timezone: unknown): number | null {
  if (timezone === "Z") return 0;
  const m = /^([+-])(\d\d):?(\d\d)$/.exec(String(timezone ?? ""));
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null;
}

/** node-postgres reads an interval as an object of its parts: as text instead, the way it is typed and stored. */
export function intervalText(v: unknown): unknown {
  const text = v && typeof v === "object" ? (v as { toPostgres?: unknown }).toPostgres : undefined;
  return typeof text === "function" ? text.call(v) || "0" : v;
}

/** PostgreSQL's types that its driver reads as something else than the database shows, and the arrays of them. */
const each = (read: Read): Read => (v) => (Array.isArray(v) ? v.map((x) => (Array.isArray(x) ? each(read)(x) : read(x))) : read(v));
const PG_READS = new Map<number | undefined, Read>([[1082, dateOnly(null)], [1182, each(dateOnly(null))], [1186, intervalText], [1187, each(intervalText)]]);
const MYSQL_DATE = new Set([10, 14]);
const MYSQL_MOMENT = new Set([7, 12]);

type Field = { name: string; dataTypeID?: number; columnType?: number; type?: number };
type PgQuery = {
  new (config: object, values: undefined, done: (e: unknown, r: unknown) => void): { handleDataRow(this: { _result?: { rows?: unknown[] } }, row: { length?: number }): void };
  prototype?: { handleDataRow?: unknown };
};
type PgResult = { fields?: Field[]; rows?: unknown[]; rowCount?: number | null; affectedRows?: number };

/**
 * `mysql`, which TypeORM 0.3 takes before `mysql2`, knows no rows as arrays and no dates as text for one query. But it
 * asks for each value: here they are put aside in the order of the columns, and the dates as they are.
 */
function collect(cells: unknown[], conn: object) {
  const own = (conn as { config?: { typeCast?: unknown } }).config?.typeCast; // the application's own reading
  return (field: { type: string; string(): string | null }, next: () => unknown) => {
    const value = typeof own === "function" ? own.call(conn, field, next) : /^(NEW)?DATE$|^(DATETIME|TIMESTAMP)2?$/.test(field.type) ? field.string() : next();
    cells.push(value);
    return value;
  };
}

/**
 * Run one statement and read its rows by position, with the names of its columns. It goes through
 * TypeORM's query runner, so the application's logger sees it; only while it runs, the connection,
 * which is this runner's alone, asks its driver for arrays. SQLite has one connection for everyone,
 * so there the statement is read directly.
 */
export async function runReadingColumns(ds: DataSource, runner: QueryRunner, text: string, values: unknown[], budget: Budget): Promise<RawTable[]> {
  const t = ds.options.type;
  const conn = (await runner.connect()) as { query?: (...args: unknown[]) => unknown; prepare?: (sql: string) => SqliteStatement } | undefined;
  if (t === "better-sqlite3" && typeof conn?.prepare === "function") return [readSqlite(ds, runner, conn.prepare.bind(conn), text, values, budget)];
  if (t === "sqljs" && typeof conn?.prepare === "function") return [await readSqljs(runner, conn as unknown as Sqljs, text, values, budget)];

  let rows: unknown;
  let fields: unknown;
  const cells: unknown[] = []; // of the package `mysql`: every value of every row, in order
  const pg = /postgres|cockroach/.test(t);
  const mysql = /mysql|mariadb/.test(t);
  // PGlite, pg-mem and others in the place of node-postgres take the text of a statement, not its options
  const plain = pg && !!conn && !("connectionParameters" in conn);
  if ((pg || mysql) && typeof conn?.query === "function") {
    const own = Object.getOwnPropertyDescriptor(conn, "query");
    const original = conn.query;
    const key = pg ? "text" : "sql";
    let waiting = true;
    conn.query = function (this: unknown, q: unknown, ...rest: unknown[]) {
      const config = (typeof q === "string" ? { [key]: q } : q) as Record<string, unknown> | null;
      // not a query that one of the application's subscribers sends on the way
      if (!waiting || !config || typeof config !== "object" || config[key] !== text) return original.call(this, q, ...rest);
      waiting = false;
      const arrays = { ...config, ...(pg ? { rowMode: "array" } : { rowsAsArray: true, dateStrings: true }) }; // the driver makes 0000-00-00 another day
      if (mysql && !("execute" in conn)) Object.assign(arrays, { typeCast: collect(cells, conn) });
      const sent = plain ? q : arrays;
      const done = rest[rest.length - 1];
      if (pg) {
        const note = typeof done === "function" ? [...rest.slice(0, -1), (e: unknown, r: unknown) => (done as (...a: unknown[]) => void)(e, (rows = r))] : rest;
        const held = pgHeld(conn, original, arrays, note, budget);
        if (held) return typeof done === "function" ? held.sent : (held.sent as Promise<unknown>).then((r) => (rows = r));
      }
      if (typeof done === "function") {
        rest[rest.length - 1] = (err: unknown, r: unknown, f: unknown) => {
          [rows, fields] = [r, f];
          (done as (...a: unknown[]) => void)(err, r, f);
        };
        return capCommand(original.call(this, sent, ...rest), budget);
      }
      const answer = original.call(this, sent, ...rest);
      if (answer && typeof (answer as Promise<unknown>).then === "function") return (answer as Promise<unknown>).then((r) => (rows = r));
      return answer;
    };
    let result: { records?: unknown; affected?: number };
    try {
      result = (await runner.query(text, values, true)) as typeof result;
    } finally {
      if (own) Object.defineProperty(conn, "query", own);
      else delete conn.query;
    }
    if (pg && rows) return (Array.isArray(rows) ? rows : [rows]).map((r: PgResult) => pgTable(r, budget));
    // CALL answers with [rows, rows, …, header] and as many lists of fields
    if (mysql && Array.isArray(fields)) {
      const offset = mysqlOffset((ds.options as { timezone?: unknown }).timezone);
      const asText = !!(ds.options as { dateStrings?: unknown }).dateStrings; // the application's own choice
      const moment: Read = (v) => (typeof v === "string" ? mysqlMoment(v, offset) : v);
      const readOf = (type: number) => (MYSQL_DATE.has(type) ? dateOnly(offset) : MYSQL_MOMENT.has(type) && !asText ? moment : undefined);
      const several = Array.isArray(fields[0]);
      const sets = (several ? fields : [fields]) as (Field[] | undefined)[];
      const tables = sets.flatMap((f, i) => {
        let list = several ? (rows as unknown[])[i] : rows;
        if (!Array.isArray(f) || !Array.isArray(list)) return [];
        if (cells.length) list = list.map(() => cells.splice(0, f.length));
        if ((list as unknown[]).length && !Array.isArray((list as unknown[])[0])) return [objectRows(list, undefined)];
        const table = tableOf(f.map((x) => x.name), list as unknown[][], f.map((x) => readOf(x.columnType ?? x.type ?? -1)));
        return [outOf(table, table.rows.length + moreOf(list))];
      });
      if (tables.length) return tables;
    }
    return [objectRows(result.records, result.affected)];
  }
  const r = (await runner.query(text, values, true)) as { records?: unknown; affected?: number };
  return [objectRows(r.records, r.affected)];
}

function pgTable(r: PgResult, budget: Budget): RawTable {
  const fields = r.fields ?? [];
  const changed = r.rowCount ?? r.affectedRows ?? 0; // PGlite's name for it
  if (!fields.length && r.rows?.length) return objectRows(r.rows, changed);
  // rows as objects, of a driver in the place of node-postgres: of equal names only the last is there
  const rows = (r.rows ?? []).map((row) => (Array.isArray(row) ? row : fields.map((f) => (row as Record<string, unknown>)[f.name])));
  const table = tableOf(fields.map((f) => f.name), rows, fields.map((f) => PG_READS.get(f.dataTypeID)));
  if (budget.cut && fields.length) return outOf(table, changed);
  return fields.length ? { ...table, rowCount: table.rows.length || changed } : { ...table, rows: [], rowCount: changed };
}

interface SqljsStatement {
  bind(values: unknown[]): boolean;
  step(): boolean;
  free(): boolean;
  getColumnNames(): string[];
  get(params: null, config: { useBigInt: boolean }): unknown[];
  getAsObject(): object;
}

interface Sqljs {
  prepare(sql: string): SqljsStatement;
}

/** sql.js gives rows as objects, where equal names overwrite each other: its statement can give lists too. */
async function readSqljs(runner: QueryRunner, conn: Sqljs, text: string, values: unknown[], budget: Budget): Promise<RawTable> {
  const own = Object.getOwnPropertyDescriptor(conn, "prepare");
  const original = conn.prepare;
  let names: string[] = [];
  const rows = capped([], budget) as unknown[][];
  conn.prepare = function (sql: string) {
    const stmt = original.call(this, sql);
    if (sql !== text) return stmt;
    names = stmt.getColumnNames();
    stmt.getAsObject = () => {
      rows.push(stmt.get(null, { useBigInt: true }));
      return {};
    };
    return stmt;
  };
  let result: { affected?: number };
  try {
    result = (await runner.query(text, values, true)) as typeof result;
  } finally {
    if (own) Object.defineProperty(conn, "prepare", own);
    else delete (conn as Partial<Sqljs>).prepare;
  }
  return names.length ? outOf(tableOf(names, rows, names.map(() => safeInteger)), rows.length + moreOf(rows)) : { columns: [], rows: [], rowCount: result.affected ?? 0 };
}

/** Integers past 2^53 would be rounded, so they are read as bigint; the others are numbers. */
const safeInteger: Read = (v) => (typeof v === "bigint" && Number.isSafeInteger(Number(v)) ? Number(v) : v);

interface SqliteStatement {
  reader: boolean;
  columns(): { name: string }[];
  raw(on: boolean): SqliteStatement;
  safeIntegers?(on: boolean): SqliteStatement;
  iterate(...values: unknown[]): Iterable<unknown>;
  run(...values: unknown[]): { changes: number };
}

function readSqlite(ds: DataSource, runner: QueryRunner, prepare: (sql: string) => SqliteStatement, text: string, given: unknown[], budget: Budget): RawTable {
  return sqliteLogged(ds, runner, text, given, (values) => {
    let stmt = prepare(text);
    let table: RawTable;
    if (stmt.reader) {
      const names = stmt.columns().map((c) => c.name);
      stmt = stmt.raw(true);
      if (stmt.safeIntegers) stmt = stmt.safeIntegers(true);
      const rows = capped([], budget);
      for (const row of stmt.iterate(...values)) rows.push(row);
      table = outOf(tableOf(names, rows as unknown[][], names.map(() => safeInteger)), rows.length + moreOf(rows));
    } else table = { columns: [], rows: [], rowCount: stmt.run(...values).changes };
    return table;
  });
}

/** Runs a statement on SQLite directly, and logs it as TypeORM would. */
function sqliteLogged<T>(ds: DataSource, runner: QueryRunner, text: string, given: unknown[], run: (values: unknown[]) => T): T {
  const values = given.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v));
  const started = performance.now();
  void ds.logger.logQuery(text, values, runner);
  try {
    const out = run(values);
    logStudioOperation(text, performance.now() - started, null);
    return out;
  } catch (e) {
    void ds.logger.logQueryError(e as Error, text, values, runner);
    logStudioOperation(text, performance.now() - started, (e as Error).message);
    throw e;
  }
}

type MssqlColumn = { name: string; type?: { declaration?: string } | (() => { declaration?: string }) };
/** A result of the `mssql` package, read with `arrayRowMode`. */
export type MssqlRecordset = unknown[] & { columns?: MssqlColumn[] | Record<string, MssqlColumn> };

/** SQL Server has no date without a time either, nor a time without a date. */
export function mssqlTable(set: MssqlRecordset, ds: DataSource): RawTable {
  return outOf(mssqlRows(set, ds), set.length + moreOf(set));
}

/** The results of a request, read row by row, and the error as it comes when it is read at once. */
export function mssqlSets(given: object, budget: Budget) {
  const request = given as { stream?: boolean; on(event: string, listener: (x: never) => void): unknown };
  const sets: MssqlRecordset[] = [], errors: Error[] = [];
  request.stream = true;
  request.on("recordset", (columns: MssqlRecordset["columns"]) => sets.push(Object.assign(capped([], budget), { columns })));
  request.on("row", (row: unknown) => sets[sets.length - 1].push(row));
  request.on("error", (e: Error) => errors.push(e));
  return () => {
    const last = errors.pop();
    if (last) throw Object.assign(last, { precedingErrors: errors });
    return sets;
  };
}

function mssqlRows(set: MssqlRecordset, ds: DataSource): RawTable {
  if (!Array.isArray(set.columns)) return objectRows([...set], undefined);
  // TypeORM sets this to false unless the options say true
  const utc = (ds.options as { options?: { useUTC?: boolean } }).options?.useUTC === true;
  const time: Read = (v) => {
    if (!(v instanceof Date)) return v;
    const [h, m, s, ms] = utc ? [v.getUTCHours(), v.getUTCMinutes(), v.getUTCSeconds(), v.getUTCMilliseconds()] : [v.getHours(), v.getMinutes(), v.getSeconds(), v.getMilliseconds()];
    const fraction = (pad(ms, 3) + pad(Math.round(((v as { nanosecondsDelta?: number }).nanosecondsDelta ?? 0) * 1e7), 4)).replace(/0+$/, "");
    return `${pad(h)}:${pad(m)}:${pad(s)}${fraction && `.${fraction}`}`;
  };
  const reads = set.columns.map(({ type }) => {
    const name = (type as { declaration?: string } | undefined)?.declaration;
    return name === "date" ? dateOnly(utc ? 0 : null) : name === "time" ? time : undefined;
  });
  return tableOf(set.columns.map((c) => c.name), [...set] as unknown[][], reads);
}
