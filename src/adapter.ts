import { ExactJson, readJson, sentJson, trimEndOf } from "./exact-json";
import { isExactMoment, jsonArrayText, parsePgArray, pgMoment, quoteNumbers } from "./pg-array";
import { Brackets as OwnBrackets, Table as OwnTable, TableForeignKey as OwnTableForeignKey, DataSource, EntityManager, EntityMetadata, ObjectLiteral, QueryRunner, SelectQueryBuilder, TableIndex, WhereExpressionBuilder } from "typeorm";
import { connectionId, databaseName } from "./connection-id";
import { inShare } from "./share";
import { databaseMessage } from "./database-error";
import { canceller, canDrop, reader, whenStopped, whileWaited } from "./stop";
import { readIndexKeys, type IndexKeys } from "./index-keys";
import type {
  TableStructure,
  RowEstimates,
  ColumnStats,
  ColumnFilter,
  SqlFilter,
  DataTypeGroup,
  FilterGroup,
  FilterOperator,
  IntrospectResult,
  QueryDetails,
  QueryResult,
  RawResult,
  RawStatementResult,
  SqlPlan,
  StudioColumn,
  StudioRelation,
  StudioTable,
  SaveDetails,
  SentRow,
  SortOrderItem,
} from "./types";
import { type CapturedQuery, logStudioOperation, studioContext } from "./insights";
import { codeOnly, hasCode, hasDelimiter, skipToken, splitBatches, splitStatements } from "./sql-text";
import { EntityIds } from "./entity-id";
import { endSession, isOnlyConnection, oracleSession, mssqlSession } from "./session";
import { Budget, dateOnly, heldRows, intervalText, mssqlSets, mssqlTable, mysqlMoment, mysqlOffset, runReadingColumns, type MssqlRecordset } from "./raw-result";
import { projectRequire } from "./project-require";
import { relativeDate, relativeDay } from "./relative-date";
import { isPlain, jsonFor, shownFor, readTransformed, readsBack, takes } from "./transformed";
import { dayStart, readDay, readMoment } from "./zone";

// TypeORM's index doesn't name these two, and their own files aren't found with `moduleResolution: "bundler"`
export type ColumnMetadata = EntityMetadata["columns"][number];
type RelationMetadata = EntityMetadata["relations"][number];

export class StudioError extends Error {
  constructor(message: string, public query?: string) {
    super(message);
    this.name = "StudioError";
  }
}

/** A save refused because the rows changed since they were loaded. Saving again without `original` overwrites them. */
export class EditConflict extends StudioError {
  constructor(message: string) {
    super(message);
    this.name = "EditConflict";
  }
}

/** Runs `work` and says in its error which of the rows sent it was busy with. */
export async function namingRow<T>(work: (busy: { at?: SentRow }) => Promise<T>): Promise<T> {
  const busy: { at?: SentRow } = {};
  try {
    return await work(busy);
  } catch (e) {
    if (busy.at && e instanceof Error) Object.assign(e, { at: busy.at });
    throw e;
  }
}

/** Whether MySQL stored a smaller number or less text than it was given, or nothing of it. */
function clipped({ name, group }: { name: string; group: string }, scale: number, v: unknown, now: unknown, gone: boolean): boolean {
  if (gone) return true; // its key is another now
  if (name === "year") return Number(now) === 0 && Number(v) !== 0;
  if (group === "numeric") {
    const [a, b] = [Number(v), Number(now)];
    return Number.isFinite(a) && now !== null && Math.abs(a) - Math.abs(b) > (/^(float|double|real)$/.test(name) ? Math.abs(a) * 1e-4 : scale ? 10 ** -scale : 0);
  }
  if (typeof v !== "string" || typeof now !== "string") return false;
  if (group === "enum") return now === "" && v !== "";
  if (group === "time") return /^-?838:59:59/.test(now) && !v.includes("838:59:59");
  if (!/char|text/.test(name)) return false;
  if (now.length < v.length && v.startsWith(now)) return v.slice(now.length).trim() !== ""; // CHAR has no spaces at its end
  return /[^\x00-\x7f]/.test(v) && now.length <= v.length && [...now].some((ch, i) => ch === "?" && !["?", undefined].includes([...v][i]));
}

/** The coordinate system before a geometry, as PostGIS writes it: SRID=4326;POINT(1 2). */
const SRID = /^\s*SRID\s*=\s*(\d{1,6})\s*;/i;

const SQLITE = /sqlite|sqljs|capacitor|cordova|expo|nativescript|react-native/;

/** A number written without an exponent or needless zeros: "1.50e3" is "1500". Nothing for what is no number, or a huge one. */
export function plainNumber(text: string): string | undefined {
  const m = /^\s*([-+]?)(\d*)\.?(\d*)(?:e([-+]?\d+))?\s*$/i.exec(text);
  if (!m || !(m[2] + m[3])) return undefined;
  const shift = Number(m[4] ?? 0);
  if (Math.abs(shift) > 400) return undefined;
  const at = m[2].length + shift;
  const all = "0".repeat(Math.max(0, -at)) + m[2] + m[3] + "0".repeat(Math.max(0, at - m[2].length - m[3].length));
  const whole = all.slice(0, Math.max(0, at)).replace(/^0+/, "") || "0";
  const fraction = all.slice(Math.max(0, at)).replace(/0+$/, "");
  const plain = whole + (fraction && `.${fraction}`);
  return m[1] === "-" && plain !== "0" ? `-${plain}` : plain;
}

/** JSON-safe encoding for driver values (bigint, Buffer), as replies send them. */
export function jsonReplacer(_key: string, value: unknown) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Map || value instanceof Set) return [...value]; // what a transformer may give, and JSON has as {}
  // JSON has no Infinity or NaN and would write null, which is shown and copied as NULL
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (value && typeof value === "object" && (value as { type?: string }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) {
    return { $binary: Buffer.from((value as { data: number[] }).data).toString("base64") };
  }
  if (value instanceof Uint8Array) return { $binary: Buffer.from(value).toString("base64") }; // as sql.js gives it
  // MongoDB's 64-bit integers past 2^53, and regular expressions, have no JSON form of their own
  if (value && typeof value === "object" && (value instanceof RegExp || (value as { _bsontype?: string })._bsontype === "Long")) return String(value);
  return value;
}

/**
 * The bytes of a binary value as replies send it, `{"$binary": "<base64>"}`, or as its text, which
 * is what an exported file holds, or as hex digits after `0x`, as short values are shown. Undefined
 * for anything else.
 */
export function sentBinary(v: unknown): { data: Buffer; subType: number } | undefined {
  const hex = typeof v === "string" && /^\s*(?:0x|\\x)((?:[0-9a-f]{2})*)\s*$/i.exec(v);
  if (hex) return { data: Buffer.from(hex[1], "hex"), subType: 0 };
  if (typeof v === "string" && /^\s*\{\s*"\$binary"/.test(v)) {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  if (!v || typeof v !== "object") return undefined;
  const { $binary, subType } = v as { $binary?: unknown; subType?: unknown };
  if (typeof $binary !== "string") return undefined;
  return { data: Buffer.from($binary, "base64"), subType: Number.isInteger(subType) ? (subType as number) & 255 : 0 };
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a value read now is the one a client was sent earlier (compared as the JSON it was sent as). */
/** What differs in a row that was loaded as `sent`: " (name, price)", or "" when nothing does or the row is gone. */
export function changedColumns(now: Record<string, unknown> | undefined | null, sent: Record<string, unknown>): string {
  const changed = now ? Object.keys(sent).filter((k) => k in now && !sameSentValue(now[k], sent[k])) : [];
  return changed.length ? ` (${changed.join(", ")})` : "";
}

export function notDeleted(entity: string, conflicts: string[]): EditConflict {
  return new EditConflict(`Not deleted: ${conflicts.length === 1 ? "a row" : `${conflicts.length} rows`} of ${entity} changed since you loaded ${conflicts.length === 1 ? "it" : "them"}: ${conflicts.join("; ")}.`);
}

export function sameSentValue(now: unknown, sent: unknown): boolean {
  // a file that came without its content: by its size
  const bytes = (sent as { $studioLarge?: unknown } | null | undefined)?.$studioLarge;
  if (typeof bytes === "number") return now instanceof Uint8Array && now.byteLength === bytes;
  const text = sentJson(sent);
  if (text !== undefined) {
    try {
      sent = readJson(text);
    } catch {
      // compared as it was sent
    }
  }
  return JSON.stringify(now ?? null, jsonReplacer) === JSON.stringify(sent ?? null);
}

/** New rows refused because their primary key is already in the table. TypeORM's save() would change the rows there. */
export class RowExists extends StudioError {
  constructor(entity: string, keys: Record<string, unknown>[]) {
    const named = keys.slice(0, 5).map(describeKey).join("; ") + (keys.length > 5 ? ` and ${keys.length - 5} more` : "");
    super(`Not added: ${keys.length === 1 ? "a row" : `${keys.length} rows`} of ${entity} with ${keys.length === 1 ? "this key exists" : "these keys exist"} already: ${named}`);
    this.name = "RowExists";
  }
}

/** TypeORM leaves these columns out of what it saves without a word, so the value would only seem saved. */
export function assertSaved(columns: ColumnMetadata[], values: Record<string, unknown>[], action: "insert" | "update", name = (c: ColumnMetadata) => c.databaseName) {
  for (const c of columns) {
    if (action === "insert" ? c.isInsert : c.isUpdate) continue;
    if (!values.some((v) => (action === "insert" ? (v[name(c)] ?? "") !== "" : v[name(c)] !== undefined))) continue;
    throw new StudioError(`${name(c)} can't be ${action === "insert" ? "set in a new row" : "changed"}: its column has ${action}: false in the entity`);
  }
}

/** "id 3" or "a 1, b 2": a row named by its primary key, for messages. */
export function describeKey(pk: Record<string, unknown>): string {
  return Object.entries(pk).map(([k, v]) => `${k} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(", ");
}

export const FILTER_OPERATORS: FilterOperator[] = [
  "=", "!=", ">", ">=", "<", "<=", "is null", "is not null", "is empty", "is not empty",
  "contains", "not contains", "starts with", "ends with", "like", "in", "not in", "between",
];

/**
 * The two ends of a `between` filter, both inclusive: `[low, high]`, or text like `10..20`
 * (`10, 20` works too). Leave one end empty for an open range: `10..` or `..20`.
 */
export function rangeBounds(value: unknown): [unknown, unknown] {
  const parts = Array.isArray(value)
    ? value.map((v) => (v === "" || v === undefined ? null : v))
    : String(value ?? "").split(/\.\.|,/).map((s) => (s.trim() === "" ? null : s.trim()));
  if (parts.length !== 2) throw new StudioError(`"between" takes two values, like 10..20 (got ${JSON.stringify(value)})`);
  if (parts[0] === null && parts[1] === null) throw new StudioError(`"between" needs at least one end, like 10.. or ..20`);
  return [parts[0], parts[1]];
}

export const MAX_PAGE_SIZE = 1000;

/** The columns to sort by. One that is there twice counts once, as it is there first. */
export const sortTerms = (order: SortOrderItem[] | undefined): SortOrderItem[] => (order ?? []).filter((s, i, all) => all.findIndex((x) => x.column === s.column) === i);

/** The rows a request asks for. `limit` is Studio's own, for reading more than a page at once. */
export function pageOf(d: QueryDetails, limit?: number): { pageSize: number; offset: number } {
  const pageSize = limit ?? Math.min(Math.max(1, Math.floor(d.pageSize) || 50), MAX_PAGE_SIZE);
  const offset = Math.floor(Number(d.offset ?? Math.max(0, Math.floor(d.pageIndex) || 0) * pageSize));
  return { pageSize, offset: offset > 0 ? Math.min(offset, Number.MAX_SAFE_INTEGER) : 0 };
}

/** Map many rows without keeping the application, which may share this process, waiting for all of them. */
export async function inTurns<T, R>(rows: T[], f: (row: T) => R): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i && i % 2000 === 0) await new Promise((r) => setImmediate(r));
    out.push(f(rows[i]));
  }
  return out;
}
/** Joined (related-row) columns one query may show, and how many relations a path may cross. */
export const MAX_JOINED_COLUMNS = 24;
export const MAX_JOIN_DEPTH = 3;

/** A column a query reads: one of the table's own, or one reached through to-one relations. */
interface ColumnRef {
  col: ColumnMetadata;
  /** Escaped `alias.column` for SQL. */
  ref: string;
}

/**
 * The LEFT JOINs one query needs. Each relation path is joined once, under a
 * generated alias (`j0`, `j1`, …), whether a displayed column, a filter or a sort
 * order asked for it. Every name is checked against entity metadata.
 */
/** For a query that counts: TypeORM would sort its one row by the entity's own order, `@Entity({ orderBy })`, which most databases refuse. */
const NO_ORDER = "disable-global-order" as const;

/** Whether anything in the database links the two: not where neither side has a @JoinTable or @JoinColumn, which TypeORM lets pass. */
function joined(r: RelationMetadata): boolean {
  const owner = r.isOwning ? r : r.inverseRelation;
  return r.isManyToMany ? !!owner?.junctionEntityMetadata : !!owner?.joinColumns.length;
}

/** A column in SQL. One of @VirtualColumn isn't in the table: the entity has a query for its value. */
function columnRef(c: ColumnMetadata, alias: string, esc: (name: string) => string): string {
  return c.isVirtualProperty && c.query ? `(${c.query(esc(alias))})` : `${esc(alias)}.${esc(c.databaseName)}`;
}

class JoinPlan {
  readonly joins: { path: string; alias: string; meta: EntityMetadata; on: string }[] = [];
  private readonly byPath = new Map<string, { alias: string; meta: EntityMetadata }>();

  constructor(
    private readonly root: EntityMetadata,
    private readonly esc: (name: string) => string,
    /** Alias of the root table's rows: the table itself, or a subquery that selected its columns. */
    private readonly rootAlias = ALIAS,
  ) {}

  /** Resolve a column name or a `relation.column` path. Throws for anything unknown. */
  resolve(name: string): ColumnRef {
    const own = this.root.findColumnWithDatabaseName(name);
    if (own) return { col: own, ref: this.rootAlias === ALIAS ? columnRef(own, ALIAS, this.esc) : `${this.esc(this.rootAlias)}.${this.esc(own.databaseName)}` };
    const parts = this.follow(this.root, String(name)) ?? String(name).split(".");
    if (parts.length < 2) throw new StudioError(`Unknown column "${name}" on ${this.root.name}`);
    if (parts.length - 1 > MAX_JOIN_DEPTH) throw new StudioError(`"${name}" crosses more than ${MAX_JOIN_DEPTH} relations`);
    const column = parts.pop()!;
    const { alias, meta } = this.join(parts);
    const col = meta.findColumnWithDatabaseName(column);
    if (!col) throw new StudioError(`Unknown column "${column}" on ${meta.name} (in "${name}")`);
    return { col, ref: columnRef(col, alias, this.esc) };
  }

  /**
   * The relations of a path and its column: `boss.address.city.name` is [boss, address.city, name] where
   * the entity `address` is embedded, so a dot alone doesn't say where one ends. Null for anything unknown.
   */
  private follow(meta: EntityMetadata, name: string, depth = 0): string[] | null {
    if (meta.findColumnWithDatabaseName(name)) return [name];
    if (depth === MAX_JOIN_DEPTH) return null;
    for (const rel of meta.relations) {
      const rest = name.startsWith(`${rel.propertyPath}.`) && this.follow(rel.inverseEntityMetadata, name.slice(rel.propertyPath.length + 1), depth + 1);
      if (rest) return [rel.propertyPath, ...rest];
    }
    return null;
  }

  private join(path: string[]): { alias: string; meta: EntityMetadata } {
    let parent = { alias: this.rootAlias, meta: this.root };
    for (let i = 0; i < path.length; i++) {
      const key = path.slice(0, i + 1).join(".");
      const known = this.byPath.get(key);
      if (known) { parent = known; continue; }
      const rel = parent.meta.findRelationWithPropertyPath(path[i]);
      if (!rel) throw new StudioError(`Unknown relation "${path[i]}" on ${parent.meta.name}`);
      if (!rel.isManyToOne && !rel.isOneToOne) {
        throw new StudioError(`Only to-one relations can be joined; ${parent.meta.name}.${rel.propertyPath} is ${rel.relationType}`);
      }
      const alias = `j${this.joins.length}`;
      const a = this.esc(alias), p = this.esc(parent.alias);
      // Owning side: the foreign key lives in the parent row. Inverse one-to-one: it lives in the joined row.
      const pairs = rel.isOwning
        ? rel.joinColumns.map((jc) => `${a}.${this.esc(jc.referencedColumn!.databaseName)} = ${p}.${this.esc(jc.databaseName)}`)
        : (rel.inverseRelation?.joinColumns ?? []).map((jc) => `${a}.${this.esc(jc.databaseName)} = ${p}.${this.esc(jc.referencedColumn!.databaseName)}`);
      if (!pairs.length) throw new StudioError(`${parent.meta.name}.${rel.propertyPath} has no join columns to join on`);
      const next = { alias, meta: rel.inverseEntityMetadata };
      this.joins.push({ path: key, alias, meta: next.meta, on: pairs.join(" AND ") });
      this.byPath.set(key, next);
      parent = next;
    }
    return parent;
  }

  /** Add the joins to a query builder (call after every name the query uses was resolved). */
  apply(qb: SelectQueryBuilder<ObjectLiteral>) {
    for (const j of this.joins) qb.leftJoin(j.meta.target, j.alias, j.on);
    return qb;
  }
}
/** Same budgets Prisma Studio uses for full-table search. */
export const SEARCH_TIMEOUT_MS = 5000;
export const SEARCH_LOCK_TIMEOUT_MS = 100;
/** Where rows are saved many at once: SQLite is no way off, and the others weren't tried. */
const BATCHES = /^(postgres|cockroachdb|mysql|mariadb|mssql)$/;
export const STATS_TIMEOUT_MESSAGE = `Reading this column took longer than ${SEARCH_TIMEOUT_MS / 1000}s and was cancelled. Narrow the rows with a filter.`;
export const SEARCH_TIMEOUT_MESSAGE = `Search took longer than ${SEARCH_TIMEOUT_MS / 1000}s and was cancelled. Narrow it with filters.`;

/**
 * TypeORM checks `instanceof Brackets` internally, so we must construct Brackets
 * from the *project's* typeorm copy, not ours (they differ when run through npx).
 */
const Brackets: typeof OwnBrackets = (() => {
  try {
    return projectRequire("typeorm").Brackets ?? OwnBrackets;
  } catch {
    return OwnBrackets;
  }
})();
const ALIAS = "t";

/** Schema-builder classes, also from the project's typeorm copy (see Brackets). */
function schemaClasses(): { Table: typeof OwnTable; TableForeignKey: typeof OwnTableForeignKey } {
  try {
    const own = projectRequire("typeorm");
    if (own.Table && own.TableForeignKey) return { Table: own.Table, TableForeignKey: own.TableForeignKey };
  } catch {
    /* fall through */
  }
  return { Table: OwnTable, TableForeignKey: OwnTableForeignKey };
}

/* ------------------------------------------------------------------ */
/* Type normalisation                                                  */
/* ------------------------------------------------------------------ */

export function typeName(column: ColumnMetadata): string {
  const t = column.type as unknown;
  // `@Column() at: Date` is the database's datetime or timestamp, not its "date", which has no time of day
  if (t === Date || t === Buffer) {
    const of = column.entityMetadata as unknown as { dataSource?: DataSource; connection?: DataSource } | undefined;
    try {
      return String((of?.dataSource ?? of?.connection)!.driver.normalizeType(column)).toLowerCase();
    } catch {
      return t === Date ? "datetime" : "blob"; // MongoDB has no types to name
    }
  }
  if (typeof t === "function") return (t as { name: string }).name.toLowerCase();
  return String(t).toLowerCase();
}

const DECIMAL = /^(decimal|numeric|dec|money|smallmoney)$/;

/** The values of an enum or set. Some list a null as well, for a column that may be empty: that is no text to pick. */
export const enumTexts = (c: ColumnMetadata): string[] => ((c.enum ?? []) as unknown[]).filter((v) => v !== null && v !== undefined).map(String);

/** One element of a PostgreSQL array, from its text to what a column of its type is shown as. */
function arrayElement(c: ColumnMetadata, text: string): unknown {
  const { name, group } = columnType(c);
  if (group === "json" && name !== "hstore") return readJson(text);
  if (group === "boolean") return /^t/i.test(text);
  if (group === "binary" && text.startsWith("\\x")) return Buffer.from(text.slice(2), "hex");
  if (group === "datetime") return name === "date" ? text : pgMoment(text);
  if (group === "numeric" && !/money/.test(name)) {
    const n = Number(text);
    return /float|double|real/.test(name) || String(n) === text && Number.isSafeInteger(Math.trunc(n)) && !/bigint|int8/.test(name) ? n : text;
  }
  if (name === "point") {
    const m = /^\(([^,]+),([^)]+)\)$/.exec(text);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : text;
  }
  return (c.enum as unknown[] | undefined)?.includes(Number(text)) ? Number(text) : text;
}

/** The moment at which a clock in UTC shows what the server's own clock shows at `d`. */
const sameClockInUtc = (d: Date) => Object.assign(new Date(d.getTime() - d.getTimezoneOffset() * 60_000), { nanosecondDelta: (d as MssqlTime).nanosecondDelta });

/** SQL Server's driver adds this many seconds to a time: a Date holds no more than milliseconds. */
type MssqlTime = Date & { nanosecondDelta?: number };

/** A time as text (13:30, 13:30:15.1234567) as SQL Server's driver takes it. */
function mssqlTime(text: string): MssqlTime | undefined {
  const m = /^\s*(?:\d{4}-\d{2}-\d{2}[ T])?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*$/.exec(text);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) return undefined;
  const part = (m[4] ?? "").padEnd(7, "0");
  return Object.assign(new Date(1970, 0, 1, Number(m[1]), Number(m[2]), Number(m[3] ?? 0), Number(part.slice(0, 3))), { nanosecondDelta: Number(part.slice(3, 7)) / 1e7 });
}

/** 13:30:15.1200000 as 13:30:15.12, and 13:30:00.0000000 as 13:30:00 */
const shortTime = (text: string) => text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

/** Whether a JavaScript number holds this decimal as it is written, 0.10 included. */
function fitsNumber(text: string): boolean {
  const plain = (s: string) => {
    const m = /^([-+]?)(\d*)(?:\.(\d*))?$/.exec(s.trim());
    return m ? `${m[1] === "-" ? "-" : ""}${m[2].replace(/^0+/, "") || "0"}.${trimEndOf(m[3] ?? "", "0")}` : s;
  };
  return plain(String(Number(text))) === plain(text);
}

/** A decimal with every digit after the first `n` made 0: rounding could go past the largest value a column takes. */
function firstDigits(text: string, n: number): number {
  let seen = 0;
  return Number(text.replace(/\d/g, (d) => (seen || d !== "0" ? (++seen > n ? "0" : d) : d)));
}

/** MySQL's drivers return a BIT as bytes. A single 0 or 1 is false or true; others stay what they are. */
function bitAsBoolean(v: unknown): unknown {
  const bytes = v instanceof Uint8Array ? v : sentBinary(v)?.data;
  return bytes?.length === 1 && bytes[0] <= 1 ? bytes[0] === 1 : (bytes ?? v);
}

/** MySQL's BIT(n) of more than one bit. */
const isMysqlBits = (c: ColumnMetadata, driver: string) =>
  /mysql|mariadb/.test(driver) && typeName(c) === "bit" && Number((c as { width?: number }).width ?? (c.length || 1)) > 1; // TypeORM 1.0 dropped `width`

/** SQL Server's rowversion, also called timestamp: a number the database gives each change. */
const isRowVersion = (type: string, driver: string) => driver === "mssql" && /^(rowversion|timestamp)$/.test(type);

/** Same idea as Prisma Studio's datatype→group table, but over TypeORM's type vocabulary. */
/** The types of MySQL, MariaDB, SQL Server and PostGIS that hold geometry. */
const SPATIAL = /^(geometry|geography|point|linestring|polygon|multipoint|multilinestring|multipolygon|geometrycollection|geomcollection)$/;

/**
 * How a geometry column is read and written, the same way TypeORM does it: as GeoJSON in PostGIS and
 * as WKT, such as POINT(1 2), elsewhere. PostgreSQL's own point and polygon are not geometry.
 */
function spatialAs(type: string, driver: string): "geojson" | "wkt" | undefined {
  if (/postgres|cockroach/.test(driver)) return /^(geometry|geography)$/.test(type) ? "geojson" : undefined;
  return /mysql|mariadb|mssql/.test(driver) && SPATIAL.test(type) ? "wkt" : undefined;
}

export function typeGroup(type: string, column: ColumnMetadata): DataTypeGroup {
  if (type === "set") return "string"; // MySQL's: any number of its values, a list for TypeORM
  if (column.enum && column.enum.length) return "enum";
  const of = column.entityMetadata as unknown as { dataSource?: DataSource; connection?: DataSource } | undefined;
  const driver = String((of?.dataSource ?? of?.connection)?.options?.type ?? "");
  // PostgreSQL's bits are text ("1010"), and MySQL's bytes, true or false only when there is one
  if (type === "bit" && /postgres|cockroach/.test(driver)) return "string";
  if (type === "bit" && isMysqlBits(column, driver)) return "binary";
  if (isRowVersion(type, driver)) return "binary";
  if (/^(bool|boolean|bit)$/.test(type)) return "boolean";
  if (/(json|simple-json|hstore)/.test(type)) return "json";
  if (/^(date|datetime|datetime2|datetimeoffset|timestamp|timestamptz|timestamp with(out| local)? time zone|smalldatetime)$/.test(type))
    return "datetime";
  if (/^(time|timetz|time with(out)? time zone)$/.test(type)) return "time";
  const spatial = spatialAs(type, driver);
  if (spatial) return spatial === "geojson" ? "json" : "raw"; // not text, as "linestring" would be below
  // names that only contain "int": interval, point, int4range…
  if (type === "interval" || type.startsWith("interval ")) return "string";
  if (/point|range$/.test(type)) return "raw";
  if (/(int|integer|number|numeric|decimal|float|double|real|money|serial|dec|fixed)/.test(type)) return "numeric";
  if (/(blob|bytea|binary|varbinary|image|raw)|^bytes$/.test(type)) return "binary"; // "bytes" is CockroachDB's
  if (/(char|text|string|uuid|clob|citext|nvarchar|simple-array|simple-enum|enum|set|xml|cidr|inet|macaddr)/.test(type))
    return type.includes("enum") ? "enum" : "string";
  return "raw";
}

export function stringifyDefault(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "function") {
    try {
      return String((value as () => unknown)());
    } catch {
      return "fn()";
    }
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** typeName/typeGroup are regex-heavy and metadata is immutable, so classify each column once. */
/**
 * A filter value that is only a date (`2026-01-31`) on a datetime column: the local day it names,
 * from midnight to the next midnight. Date-only columns and full timestamps return undefined.
 */
export function wholeDay(type: { name: string; group: DataTypeGroup }, value: unknown): { start: Date; end: Date } | undefined {
  if (type.group !== "datetime" || type.name === "date" || typeof value !== "string") return undefined;
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(value);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const real = new Date(Date.UTC(y, mo, d));
  if (real.getUTCMonth() !== mo || real.getUTCDate() !== d) return undefined; // 2026-02-31: left to the database to reject
  return { start: dayStart(y, mo, d), end: dayStart(y, mo, d + 1) };
}

const TRUE_WORDS = new Set(["true", "t", "1", "yes", "y", "on"]);
const FALSE_WORDS = new Set(["false", "f", "0", "no", "n", "off", ""]);
/**
 * Text typed, pasted or imported for a boolean column, in any letter case: true/false, t/f
 * (PostgreSQL), 1/0, yes/no, y/n, on/off. Spreadsheets export TRUE/FALSE. Anything else is an
 * error rather than a silent false. An empty string stays false, as before.
 */
export function parseBoolean(v: string, column: string): boolean {
  const s = v.trim().toLowerCase();
  if (TRUE_WORDS.has(s)) return true;
  if (FALSE_WORDS.has(s)) return false;
  throw new StudioError(`"${v}" is not true or false (${column})`);
}

/** A PostgreSQL point ({x, y}) or circle ({x, y, radius}) as the text it is stored from; other values unchanged. */
function shapeText(v: unknown): unknown {
  const { x, y, radius } = (v ?? {}) as { x?: unknown; y?: unknown; radius?: unknown };
  if (x === undefined || y === undefined) return v;
  return radius === undefined ? `(${x},${y})` : `<(${x},${y}),${radius}>`;
}

const columnTypes = new WeakMap<ColumnMetadata, { name: string; group: DataTypeGroup }>();
function columnType(c: ColumnMetadata): { name: string; group: DataTypeGroup } {
  let t = columnTypes.get(c);
  if (!t) {
    const name = typeName(c);
    t = { name, group: typeGroup(name, c) };
    columnTypes.set(c, t);
  }
  return t;
}

function joinPairs(columns: ColumnMetadata[]) {
  return columns.map((c) => ({
    column: c.databaseName,
    referencedColumn: c.referencedColumn?.databaseName ?? "",
  }));
}

/** A list as PostgreSQL's own array text, as its driver sends one: {1,NULL,"a \\"b\\""}. */
function pgArrayText(list: unknown[]): string {
  const item = (x: unknown): string => {
    if (x === null || x === undefined) return "NULL";
    if (Array.isArray(x)) return pgArrayText(x);
    const text = x instanceof Date ? x.toISOString() : Buffer.isBuffer(x) ? `\\x${x.toString("hex")}` : typeof x === "object" ? JSON.stringify(x) : String(x);
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  };
  return `{${list.map(item).join(",")}}`;
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export class TypeormStudioAdapter {
  private introspected?: IntrospectResult;
  private schemaCache?: ReturnType<TypeormStudioAdapter["buildSqlSchema"]>;
  private entityIds?: EntityIds;

  private get ids(): EntityIds {
    return (this.entityIds ??= new EntityIds(this.dataSource));
  }

  constructor(private readonly dataSource: DataSource) {}

  /* ---------- introspection (entity metadata, not catalog) ---------- */

  /** Entity metadata is fixed once the DataSource is initialised, so this is computed once. */
  introspect(): IntrospectResult {
    return (this.introspected ??= this.buildIntrospection());
  }

  private buildIntrospection(): IntrospectResult {
    const ds = this.dataSource;
    const tables = ds.entityMetadatas
      .map((m) => this.describe(m))
      .sort((a, b) => a.id.localeCompare(b.id));
    return {
      driver: ds.options.type,
      database: databaseName(ds),
      connection: connectionId(ds),
      tables,
      filterOperators: FILTER_OPERATORS,
    };
  }

  private describe(m: EntityMetadata): StudioTable {
    const kind: StudioTable["kind"] =
      m.tableType === "view" ? "view" : m.isJunction ? "junction" : m.tableType === "closure-junction" ? "closure" : "entity";
    return {
      id: this.ids.of(m),
      tableName: m.tableName,
      schema: m.schema ?? null,
      ...(m.database ? { database: m.database } : {}),
      kind,
      readOnly: kind === "view" || m.primaryColumns.length === 0,
      comment: m.comment || null,
      primaryKeys: m.primaryColumns.map((c) => c.databaseName),
      columns: m.columns.map((c) => (c === m.discriminatorColumn ? this.describeTypeColumn(m, c) : this.describeColumn(c))),
      relations: m.relations.filter(joined).map((r) => this.describeRelation(r)),
    };
  }

  /** With table inheritance, one column says which entity a row is: a choice of their names in it. */
  private describeTypeColumn(m: EntityMetadata, c: ColumnMetadata): StudioColumn {
    const kinds = this.kindsOf(m);
    if (kinds.length < 2) return this.describeColumn(c);
    return {
      ...this.describeColumn(c),
      group: "enum",
      enumValues: kinds.map((k) => String(k.discriminatorValue)),
      entities: Object.fromEntries(kinds.map((k) => [String(k.discriminatorValue), this.ids.of(k)])),
    };
  }

  /** The entities that share a table by inheritance, the one they extend first. */
  private kindsOf(m: EntityMetadata): EntityMetadata[] {
    let root = m;
    while (root.parentEntityMetadata?.discriminatorColumn) root = root.parentEntityMetadata;
    return [root, ...root.childEntityMetadatas.filter((x) => x !== root)].filter((x) => x.discriminatorColumn && x.discriminatorValue !== undefined && x.discriminatorValue !== null);
  }

  private describeColumn(c: ColumnMetadata): StudioColumn {
    const { name: type, group } = columnType(c);
    const rel = c.relationMetadata;
    // a junction table's rows have a key to each side
    const parts = [rel?.joinColumns, rel?.inverseJoinColumns].find((cols) => cols?.includes(c));
    const rowVersion = isRowVersion(type, this.dataSource.options.type);
    const byDatabase = c.isGenerated || rowVersion;
    return {
      name: c.databaseName,
      propertyPath: c.propertyPath,
      type,
      dbType: this.dbType(c),
      group,
      isArray: c.isArray || type === "simple-array" || type === "set",
      nullable: c.isNullable,
      isPrimary: c.isPrimary,
      isGenerated: byDatabase,
      generationStrategy: c.generationStrategy ?? null,
      isManaged: c.isCreateDate || c.isUpdateDate || c.isDeleteDate || c.isVersion || byDatabase,
      isDeleteDate: c.isDeleteDate,
      isInsertable: c.isInsert && !c.generatedType && !rowVersion,
      isUpdatable: c.isUpdate && !c.generatedType && !rowVersion,
      isMasked: !c.isSelect,
      ...(c.transformer ? { hasTransformer: true, ...(this.shownAsText(c) ? { shownAsText: true } : {}) } : {}),
      defaultValue: stringifyDefault(c.default),
      enumValues: this.shownEnum(c),
      length: c.length ? String(c.length) : null,
      ...(c.precision ? { precision: c.precision, scale: c.scale } : {}),
      comment: c.comment || null,
      fk:
        rel && c.referencedColumn
          ? {
              // referencedColumn's owner is right for both plain FKs and junction columns
              entity: this.ids.of(c.referencedColumn.entityMetadata),
              column: c.referencedColumn.databaseName,
              relation: rel.propertyPath,
              ...(parts && parts.length > 1 ? { key: parts.map((p) => ({ column: p.databaseName, references: p.referencedColumn!.databaseName })) } : {}),
            }
          : this.keyWithoutRelation(c),
    };
  }

  /** A foreign key that is declared by itself, with `@ForeignKey()`; also those of a closure table. The shortest that has the column. */
  private keyWithoutRelation(c: ColumnMetadata): StudioColumn["fk"] {
    const at = (key: EntityMetadata["foreignKeys"][number]) => key.columns.findIndex((x) => x.databaseName === c.databaseName);
    const [key] = c.entityMetadata.foreignKeys.filter((k) => at(k) >= 0).sort((a, b) => a.columns.length - b.columns.length);
    if (!key) return null;
    const pairs = key.columns.map((x, i) => ({ column: x.databaseName, references: key.referencedColumns[i].databaseName }));
    return { entity: this.ids.of(key.referencedEntityMetadata), column: pairs[at(key)].references, relation: null, ...(pairs.length > 1 ? { key: pairs } : {}) };
  }

  /**
   * A column as something SQL Server can compare and sort. Its legacy text, ntext and xml types (also what
   * simple-array and simple-json become there) and its vectors refuse =, <, IN and ORDER BY; nvarchar(max) takes them all.
   * Everything else is returned as it is.
   */
  private comparable({ col, ref }: ColumnRef): string {
    // as it is read: a geometry's own bytes also hold its SRID, and SQL Server's can't be compared
    if (this.spatial(col)) return this.spatial(col) === "geojson" ? `CAST(${this.readAs(col, ref)} AS jsonb)` : this.readAs(col, ref);
    if (this.byText(col)) return this.textCast(ref);
    if (this.sqliteJsonb(col)) return this.readAs(col, ref);
    // PostgreSQL can't compare or sort json, only jsonb
    if (/postgres|cockroach/.test(this.dataSource.options.type) && columnType(col).name === "json" && !col.isArray) return `CAST(${ref} AS jsonb)`;
    if (this.dataSource.options.type === "oracle") {
      if (this.oracleLob(col)) return `DBMS_LOB.SUBSTR(${ref}, 1000, 1)`; // enough to sort by
      return columnType(col).name === "date" ? `TRUNC(${ref})` : ref; // shown without the time it can hold
    }
    if (this.dataSource.options.type !== "mssql") return ref;
    let t: string;
    try {
      t = String(this.dataSource.driver.normalizeType(col)).toLowerCase();
    } catch {
      return ref;
    }
    if (t === "text" || t === "ntext" || t === "xml" || t === "vector") return `CAST(${ref} AS NVARCHAR(MAX))`;
    if (t === "image") return `CAST(${ref} AS VARBINARY(MAX))`;
    return ref;
  }

  /** Short database type name (Postgres udt-style abbreviations, like Prisma Studio shows). */
  private dbType(c: ColumnMetadata): string {
    let t: string;
    try {
      t = String(this.dataSource.driver.normalizeType(c)).toLowerCase();
    } catch {
      return typeName(c);
    }
    const pg: Record<string, string> = {
      integer: "int4", int: "int4", smallint: "int2", bigint: "int8", "character varying": "varchar", character: "bpchar",
      boolean: "bool", "double precision": "float8", real: "float4",
      "timestamp without time zone": "timestamp", "timestamp with time zone": "timestamptz",
      "time without time zone": "time", "time with time zone": "timetz",
    };
    const d = this.dataSource.options.type;
    if (d === "postgres" || d === "cockroachdb" || d === "aurora-postgres") {
      if (t === "enum" || t === "simple-enum") return c.enumName || `${c.entityMetadata.tableName}_${c.databaseName}_enum`;
      return pg[t] ?? t;
    }
    return t;
  }

  private describeRelation(r: RelationMetadata): StudioRelation {
    const inverse = r.inverseRelation;
    return {
      name: r.propertyPath,
      kind: r.relationType,
      target: this.ids.of(r.inverseEntityMetadata),
      joinColumns: r.isOwning && !r.isManyToMany ? joinPairs(r.joinColumns) : [],
      inverseJoinColumns: !r.isOwning && inverse && !r.isManyToMany ? joinPairs(inverse.joinColumns) : [],
      junction: r.isManyToMany
        ? (() => {
            const owner = r.isOwning ? r : inverse!;
            const ownerCols = joinPairs(owner.joinColumns);
            const invCols = joinPairs(owner.inverseJoinColumns);
            return {
              entity: this.ids.of(owner.junctionEntityMetadata!),
              ownerColumns: r.isOwning ? ownerCols : invCols,
              inverseColumns: r.isOwning ? invCols : ownerCols,
            };
          })()
        : null,
    };
  }

  /* ---------- helpers ---------- */

  private meta(entity: string): EntityMetadata {
    return this.ids.find(entity);
  }

  private column(m: EntityMetadata, name: string): ColumnMetadata {
    const c = m.findColumnWithDatabaseName(name);
    if (!c) throw new StudioError(`Unknown column "${name}" on ${m.name}`);
    return c;
  }

  private esc(name: string) {
    return this.dataSource.driver.escape(name);
  }

  private ref(c: ColumnMetadata) {
    return columnRef(c, ALIAS, (n) => this.esc(n));
  }

  /**
   * Counts, nulls, distinct values, range and most common values of one column, under the same
   * filter and search as the table view, within the search time limit.
   */
  async columnStats(d: { table: string; column: string; filter?: FilterGroup; search?: string; withDeleted?: boolean }): Promise<ColumnStats> {
    const m = this.meta(d.table);
    const col = this.column(m, d.column);
    // SQL Server can't count or group by a query
    if (col.isVirtualProperty) throw new StudioError(`${col.propertyPath} is not in the table: a query of the entity reads it for each row, so there are no statistics on it`);
    const { group } = columnType(col);
    const ref = this.ref(col);
    const scoped = (runner?: QueryRunner) => {
      const counter = { n: 0 };
      const plan = new JoinPlan(m, (n) => this.esc(n));
      let qb = this.reader().from(m.target, ALIAS).setOption(NO_ORDER);
      if (d.withDeleted === true) qb.withDeleted();
      if (runner) qb.setQueryRunner(runner);
      if (d.filter && d.filter.filters.length) qb.andWhere(new Brackets((w) => this.applyFilter(m, w, d.filter!, counter, plan)));
      if (d.search) this.applySearch(m, qb, d.search, counter, plan, []);
      qb = plan.apply(qb);
      return qb;
    };
    // what every supported database can group (GROUP BY, COUNT DISTINCT) and order (MIN, MAX)
    const typeName = columnType(col).name.toLowerCase();
    const legacyText = this.dataSource.options.type === "mssql" && /^(text|ntext|image|xml)$/.test(typeName);
    const groupable = !col.isArray && !["json", "binary", "raw"].includes(group) && !legacyText && !/^(xml|clob|nclob|simple-array)$/.test(typeName);
    const comparable = groupable && (["numeric", "datetime", "time"].includes(group)
      || (group === "string" && /^(varchar|character varying|char|character|nvarchar|nchar|citext|string|text|tinytext|mediumtext|longtext|varchar2|nvarchar2)$/.test(typeName)));
    const run = (whole: boolean) => async (runner?: QueryRunner) => {
      // not COUNT(col): SQL Server refuses it for ntext and image columns
      const q = scoped(runner).select("COUNT(*)", "rows").addSelect(`SUM(CASE WHEN ${ref} IS NULL THEN 0 ELSE 1 END)`, "nonnull");
      if (groupable && whole) q.addSelect(`COUNT(DISTINCT ${ref})`, "distinct");
      if (comparable) q.addSelect(this.readAs(col, `MIN(${ref})`), "min").addSelect(this.readAs(col, `MAX(${ref})`), "max");
      const s = (await q.getRawOne<Record<string, unknown>>()) ?? {};
      let top: { value: unknown; count: number }[] = [];
      if (groupable && whole) {
        const raw = await scoped(runner)
          .select(this.readAs(col, ref), "value")
          .addSelect("COUNT(*)", "n")
          .andWhere(`${ref} IS NOT NULL`)
          .groupBy(ref)
          .orderBy("COUNT(*)", "DESC")
          .addOrderBy(ref, "ASC")
          .limit(10)
          .getRawMany<{ value: unknown; n: unknown }>();
        top = raw.map((r) => ({ value: r.value, count: Number(r.n) }));
      }
      return { s, top };
    };
    // sorting the values takes long on a large table: then only what one pass over the rows gives
    const tooLong = (e: unknown) => (e as Error).message === SEARCH_TIMEOUT_MESSAGE;
    let partial = false;
    const { s, top } = await this.guarded(run(true)).catch((e) => {
      if (!groupable || !tooLong(e)) throw e;
      partial = true;
      return this.guarded(run(false));
    }).catch((e) => { throw tooLong(e) ? new StudioError(STATS_TIMEOUT_MESSAGE) : e; });
    // values as the grid shows them (dates, booleans, numbers the driver returns as text)
    const value = (v: unknown) => {
      if (v === null || v === undefined) return null;
      try {
        return this.hydrated(v, col);
      } catch {
        return v;
      }
    };
    const rows = Number(s.rows ?? 0);
    return {
      rows,
      nulls: rows - Number(s.nonnull ?? 0),
      distinct: groupable && !partial ? Number(s.distinct ?? 0) : null,
      ...(comparable ? { min: value(s.min), max: value(s.max) } : {}),
      top: top.map((t) => ({ value: value(t.value), count: t.count })),
      ...(partial ? { partial: true as const } : {}),
    };
  }

  /** Raw (non-hydrating) select of every column keyed by its database name. */
  private baseSelect(m: EntityMetadata, start: SelectQueryBuilder<ObjectLiteral> = this.reader(), read: (c: ColumnMetadata, ref: string) => string = (c, ref) => this.readAs(c, ref)): SelectQueryBuilder<ObjectLiteral> {
    const qb = start.from(m.target, ALIAS).cache(false);
    m.columns.forEach((c, i) => {
      const sel = read(c, this.ref(c));
      if (i === 0) qb.select(sel, c.databaseName);
      else qb.addSelect(sel, c.databaseName);
    });
    return qb;
  }

  /* ---------- filtering (FilterGroup tree → Brackets) ---------- */

  private applyFilter(m: EntityMetadata, qb: WhereExpressionBuilder, group: FilterGroup, counter: { n: number }, plan = new JoinPlan(m, (n) => this.esc(n))) {
    let first = true;
    group.filters.forEach((f, idx) => {
      if (f.kind === "FilterGroup" && f.filters.length === 0) return;
      if (f.kind === "SqlFilter" && !f.sql.trim()) return;
      // `after` on the *previous* item joins it to this one (Prisma Studio semantics).
      const joiner = first ? "and" : group.filters[idx - 1].after;
      first = false;
      const add = (cond: string | OwnBrackets, params?: ObjectLiteral) =>
        joiner === "or" ? qb.orWhere(cond as string, params) : qb.andWhere(cond as string, params);
      if (f.kind === "FilterGroup") add(new Brackets((inner) => this.applyFilter(m, inner, f, counter, plan)));
      else if (f.kind === "SqlFilter") {
        const sql = trimEndOf((f as SqlFilter).sql.trim(), ";");
        if (!sql) return;
        // Strict on purpose: string-escaping rules differ between databases, so any ";" is refused.
        if (sql.includes(";")) throw new StudioError("A SQL filter must be a single expression without ';'");
        // Comments would swallow the parenthesis Studio wraps the expression in.
        if (/--|\/\*|#/.test(sql.replace(/'(?:[^']|'')*'/g, "''"))) throw new StudioError("A SQL filter can't contain comments");
        add(`(${sql})`);
      } else {
        const [sql, params] = this.condition(plan.resolve(f.column), f, counter);
        add(`(${sql})`, params);
      }
    });
  }

  /** Compile one column filter to a parameterised SQL fragment. Column names are validated against metadata. */
  private condition(cr: ColumnRef, f: ColumnFilter, counter: { n: number }): [string, ObjectLiteral] {
    const { col, ref } = cr;
    const p = `p${counter.n++}`;
    const value = f.value;
    const str = value === null || value === undefined ? "" : String(value);
    // SQL Server also treats [...] as a character class in LIKE patterns.
    const special = this.dataSource.options.type === "mssql" ? /[\\%_[]/g : /[\\%_]/g;
    const likeEsc = (s: string) => s.replace(special, (ch) => "\\" + ch);
    const ilike = (pattern: string): [string, ObjectLiteral] => [
      `LOWER(${this.asText(col, ref)}) LIKE LOWER(:${p})${this.escapeClause()}`,
      { [p]: pattern },
    ];
    switch (f.operator) {
      case "is null":
        return [`${ref} IS NULL`, {}];
      case "is not null":
        return [`${ref} IS NOT NULL`, {}];
      // text: NULL or ''. Other types have no empty value, so it's the same as IS NULL.
      case "is empty":
      case "is not empty": {
        const empty = columnType(col).group === "string" || this.nativeArray(col) ? this.emptyText(col, ref) : null;
        if (f.operator === "is empty") return [empty ? `${ref} IS NULL OR ${empty}` : `${ref} IS NULL`, {}];
        return [empty ? `${ref} IS NOT NULL AND NOT (${empty})` : `${ref} IS NOT NULL`, {}];
      }
      case "contains":
        return ilike(`%${likeEsc(str)}%`);
      case "not contains": {
        const [sql, params] = ilike(`%${likeEsc(str)}%`);
        return [`${ref} IS NULL OR NOT (${sql})`, params];
      }
      case "starts with":
        return ilike(`${likeEsc(str)}%`);
      case "ends with":
        return ilike(`%${likeEsc(str)}`);
      case "like":
        return [`${this.asText(col, ref)} LIKE :${p}`, { [p]: str }];
      case "in":
      case "not in": {
        const list = Array.isArray(value) ? value : str.split(",").map((s) => s.trim()).filter(Boolean);
        const not = f.operator === "not in";
        if (!list.length) return [not ? "1 = 1" : "1 = 0", {}];
        if (this.parameter(col, p) !== `:${p}` || this.singleFloat(col) || list.some((v) => this.wide(col, v) || this.zeroDate(col, v)) || (this.dataSource.options.type === "oracle" && columnType(col).name === "json")) {
          // MySQL and Oracle have no IN for JSON, and MySQL 9's leaves out the 0 that 0000-00-00 is there
          const wide = list.map((v) => this.wide(col, v));
          const params = Object.fromEntries(list.map((v, i) => [`${p}i${i}`, wide[i]?.value ?? this.compared(col, v)]));
          const any = Object.keys(params).map((k, i) => (wide[i] ? `${ref} = CAST(:${k} AS ${wide[i].type})` : this.comparison(cr, "=", k))).join(" OR ");
          return [not ? `${ref} IS NULL OR NOT (${any})` : any, params];
        }
        // as with "=": a date on a datetime column is that whole day, and a moment its millisecond
        const spans = list.map((v) => wholeDay(columnType(col), relativeDay(v) ?? v) ?? this.millisecond(col, this.coerce(col, this.relative(col, v))));
        if (spans.some(Boolean)) {
          const params = Object.fromEntries(spans.flatMap((s, i) => s
            ? [[`${p}a${i}`, this.edge(col, s.start)], [`${p}b${i}`, this.edge(col, s.end)]]
            : [[`${p}a${i}`, this.persist(col, this.coerce(col, this.relative(col, list[i])))]]));
          const any = spans.map((s, i) => (s ? `${ref} >= :${p}a${i} AND ${ref} < :${p}b${i}` : `${ref} = :${p}a${i}`)).join(" OR ");
          return [not ? `${ref} IS NULL OR NOT (${any})` : any, params];
        }
        if (this.nativeArray(col) && this.dataSource.options.type === "cockroachdb") {
          // it has no IN for lists, and compares them one by one
          const each = Object.fromEntries(list.map((v, i) => [`${p}i${i}`, this.compared(col, v)]));
          const any = Object.keys(each).map((k) => `${this.comparable(cr)} = :${k}`).join(" OR ");
          return [not ? `${ref} IS NULL OR NOT (${any})` : any, each];
        }
        const params = { [p]: list.map((v) => this.compared(col, v)) };
        // like "not contains", NULLs count as "not one of these" (SQL's NOT IN alone would drop them)
        return [not ? `${ref} IS NULL OR ${this.comparable(cr)} NOT IN (:...${p})` : `${this.comparable(cr)} IN (:...${p})`, params];
      }
      case "between": {
        const [lo, hi] = rangeBounds(value);
        // the same as >= and <=, so whole days and relative dates work here too
        const ends: [string, ObjectLiteral][] = [];
        if (lo !== null) ends.push(this.condition(cr, { ...f, operator: ">=", value: lo }, counter));
        if (hi !== null) ends.push(this.condition(cr, { ...f, operator: "<=", value: hi }, counter));
        return [ends.map(([sql]) => sql).join(" AND "), Object.assign({}, ...ends.map(([, params]) => params))];
      }
      case "=":
      case "!=":
      case ">":
      case ">=":
      case "<":
      case "<=": {
        const day = wholeDay(columnType(col), relativeDay(value) ?? value) ?? this.millisecond(col, this.coerce(col, this.relative(col, value)));
        if (day) {
          // a date on a datetime column means that whole (local) day, as the grid shows it, and a moment its millisecond
          const [a, b] = [`${p}a`, `${p}b`];
          const params = { [a]: this.edge(col, day.start), [b]: this.edge(col, day.end) };
          const sql = {
            "=": `${ref} >= :${a} AND ${ref} < :${b}`,
            "!=": `${ref} < :${a} OR ${ref} >= :${b}`,
            ">": `${ref} >= :${b}`,
            ">=": `${ref} >= :${a}`,
            "<": `${ref} < :${a}`,
            "<=": `${ref} < :${b}`,
          }[f.operator];
          return [sql, params];
        }
        const wide = this.wide(col, value);
        if (wide) return [`${ref} ${f.operator === "!=" ? "<>" : f.operator} CAST(:${p} AS ${wide.type})`, { [p]: wide.value }];
        return [this.comparison(cr, f.operator, p), { [p]: this.compared(col, value) }];
      }
      default:
        throw new StudioError(`Unsupported operator "${(f as ColumnFilter).operator}"`);
    }
  }

  /** A filter value such as `today-7d` on a date or datetime column, as the moment it names; other values unchanged. */
  private relative(c: ColumnMetadata, v: unknown): unknown {
    const { name, group } = columnType(c);
    if (group !== "datetime") return v;
    try {
      return relativeDate(v, name === "date") ?? v;
    } catch (e) {
      throw new StudioError(`${(e as Error).message} (${c.databaseName})`);
    }
  }

  /** MySQL/MariaDB already use backslash as the LIKE escape and treat '\\' specially in literals. */
  private escapeClause(): string {
    const t = this.dataSource.options.type;
    return t === "mysql" || t === "mariadb" || t === "aurora-mysql" ? "" : " ESCAPE '\\'";
  }

  /** A filter's value as the parameter it is compared as. */
  private compared(c: ColumnMetadata, value: unknown): unknown {
    const v = this.persist(c, this.coerce(c, this.relative(c, value)));
    // SQL Server's driver sends a whole number as a bigint, and refuses 1e20 as one
    return this.dataSource.options.type === "mssql" && typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v) ? String(v) : v;
  }

  /**
   * A number that the column's own type can't hold, such as 1.5 for an integer, and the type to compare it as.
   * PostgreSQL refuses it otherwise, and SQL Server rounds it: 2.999 would be 3.00.
   */
  private wide(c: ColumnMetadata, value: unknown): { value: string; type: string } | undefined {
    const t = this.dataSource.options.type;
    if (!/^(postgres|aurora-postgres|cockroachdb|mssql)$/.test(t) || c.isArray) return;
    const type = this.dataSource.driver.normalizeType(c);
    const bits = { tinyint: 8, smallint: 16, int2: 16, int: 32, int4: 32, integer: 32, bigint: 64, int8: 64 }[type];
    // PostgreSQL compares its numeric columns with any number as it is
    const exact = t === "mssql" && /^(decimal|numeric|dec|money|smallmoney)$/.test(type);
    if (!bits && !exact) return;
    const v = this.compared(c, value);
    const text = typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? plainNumber(String(v)) : undefined;
    if (text === undefined) return;
    const [whole, fraction = ""] = text.replace("-", "").split(".");
    if (text === String(v).trim()) {
      const scale = /money/.test(type) ? 4 : c.scale ?? 0;
      const digits = type === "money" ? 14 : type === "smallmoney" ? 5 : (c.precision ?? 18) - scale;
      if (bits ? !fraction && BigInt(text) === BigInt.asIntN(bits === 8 ? 16 : bits, BigInt(text)) : whole.length <= digits && fraction.length <= scale) return;
    }
    if (t !== "mssql") return { value: text, type: "numeric" };
    return whole.length + fraction.length > 38 ? undefined : { value: text, type: `decimal(38, ${fraction.length})` };
  }

  /** A column compared with the parameter `p`. */
  private comparison(cr: ColumnRef, operator: "=" | "!=" | ">" | ">=" | "<" | "<=", p: string): string {
    if (this.singleFloat(cr.col)) {
      // 386.56 in a FLOAT is 386.55999755859375, which equals no 386.56: as MySQL writes it, it does.
      // As numbers, for a FLOAT(5,2) writes 1 as 1.00.
      const same = `${this.textCast(cr.ref)} + 0e0 = :${p} + 0e0`;
      if (operator === "=") return same;
      if (operator === "!=") return `NOT (${same})`;
      return operator.length === 2 ? `(${cr.ref} ${operator[0]} :${p} OR ${same})` : `(${cr.ref} ${operator} :${p} AND NOT (${same}))`;
    }
    const sign = operator === "!=" ? "<>" : operator;
    if (this.oracleLob(cr.col)) return `DBMS_LOB.COMPARE(${cr.ref}, ${this.parameter(cr.col, p)}) ${sign} 0`;
    if (this.dataSource.options.type === "oracle" && columnType(cr.col).name === "json" && /^!?=$/.test(operator)) return `${operator === "=" ? "" : "NOT "}JSON_EQUAL(${cr.ref}, :${p})`;
    return `${this.comparable(cr)} ${sign} ${this.parameter(cr.col, p)}`;
  }

  /** The parameter `p` as something to compare with `comparable()`. */
  private parameter(c: ColumnMetadata, p: string): string {
    const t = this.dataSource.options.type, { name } = columnType(c);
    // MySQL compares a JSON column with text as a JSON string, which never equals an object
    if (t === "mysql" && name === "json") return `CAST(:${p} AS JSON)`;
    if (t === "oracle") {
      if (this.oracleLob(c)) return `TO_${this.oracleLob(c)}(:${p})`;
      return name === "date" ? `TO_DATE(:${p}, 'YYYY-MM-DD')` : `:${p}`;
    }
    if (this.spatial(c) === "wkt") return this.wktParameter(c, p);
    // written the way the database writes it: (1, 2) is (1,2)
    if (this.byText(c)) return this.textCast(`CAST(:${p} AS ${name}${c.isArray ? "[]" : ""})`);
    if (t === "mssql" && name === "hierarchyid") return `hierarchyid::Parse(:${p})`;
    // written the way the database writes it: [1.0000000e+000]
    if (t === "mssql" && name === "vector") return `CAST(CAST(:${p} AS vector(${Number(c.length) || 255})) AS NVARCHAR(MAX))`;
    return `:${p}`;
  }

  /**
   * PostgreSQL's types that have no `=`, `<` or ORDER BY, or whose `=` means something else: two boxes or
   * circles of the same size are "equal", and so are two paths with as many points. They're compared as text.
   */
  private byText(c: ColumnMetadata): boolean {
    const { name } = columnType(c);
    return /postgres|cockroach/.test(this.dataSource.options.type) && (/^(xml|point|line|lseg|box|path|polygon|circle)$/.test(name) || (name === "json" && !!c.isArray));
  }

  /** SQLite's jsonb: bytes of its own, not text, which only its functions can read. */
  private sqliteJsonb(c: ColumnMetadata): boolean {
    return SQLITE.test(String(this.dataSource.options.type)) && columnType(c).name === "jsonb";
  }

  /** MySQL's FLOAT keeps some 7 digits and shows 6. */
  private singleFloat(c: ColumnMetadata): boolean {
    return /mysql|mariadb/.test(this.dataSource.options.type) && columnType(c).name === "float" && !(Number(c.precision ?? 0) > 24);
  }

  /**
   * `ref = ''`. Plain text types compare directly (so an index still helps); the other "string" types
   * (uuid, xml, inet, …) are cast first, since Postgres rejects '' for them, and so are all types on
   * SQL Server, whose legacy text/ntext can't be compared with =.
   */
  private emptyText(col: ColumnMetadata, ref: string): string {
    if (this.nativeArray(col)) return `${ref} = '{}'`;
    // '' is NULL there, except in a CLOB
    if (this.dataSource.options.type === "oracle") return /CLOB/.test(this.oracleLob(col) ?? "") ? `DBMS_LOB.GETLENGTH(${ref}) = 0` : "1 = 0";
    const plain = this.dataSource.options.type !== "mssql" && /(char|text|string|clob|simple-array)/.test(columnType(col).name) && !/^(xml|uuid)$/.test(columnType(col).name);
    return `${plain ? ref : this.textCast(ref)} = ''`;
  }

  private spatial(c: ColumnMetadata) {
    return c.isArray ? undefined : spatialAs(columnType(c).name, String(this.dataSource.options.type));
  }

  /** A geometry given as WKT, written the way the database writes it: `point(1.0  2)` is `POINT(1 2)`. */
  private wktParameter(c: ColumnMetadata, name: string): string {
    if (this.dataSource.options.type !== "mssql") return `ST_AsText(ST_GeomFromText(:${name}))`;
    const { name: type } = columnType(c);
    return `${type}::STGeomFromText(:${name}, ${type === "geography" ? 4326 : 0}).ToString()`;
  }

  /**
   * Whether the application had its driver read big whole numbers, or decimals, as JavaScript numbers: TypeORM's
   * `parseInt8`, a type parser of node-postgres, `supportBigNumbers: false` or `decimalNumbers` of the MySQL drivers.
   * A key read like that can be another row's. Asked each time: node-postgres's parsers are global.
   */
  private rounds(kind: "integer" | "decimal"): boolean {
    type Types = { getTypeParser?(oid: number, format: string): (text: string) => unknown };
    type Options = { type: string; supportBigNumbers?: boolean; extra?: { supportBigNumbers?: boolean; decimalNumbers?: boolean; types?: Types } };
    const o = this.dataSource.options as unknown as Options;
    if (/mysql|mariadb/.test(o.type)) return kind === "integer" ? (o.extra?.supportBigNumbers ?? o.supportBigNumbers) === false : o.extra?.decimalNumbers === true;
    if (!/postgres|cockroach/.test(o.type)) return false;
    const types = o.extra?.types ?? (this.dataSource.driver as unknown as { postgres?: { types?: Types } }).postgres?.types;
    try {
      return typeof types?.getTypeParser?.(kind === "integer" ? 20 : 1700, "text")("1") === "number";
    } catch {
      return false;
    }
  }

  /** A whole number that has to be read as text, because the driver would round it. */
  private bigInteger(c: ColumnMetadata): boolean {
    const big = this.dataSource.options.type === "cockroachdb" ? /^(int|integer|int8|int64|bigint|serial)$/ : /^(bigint|int8)$/;
    return !c.isArray && big.test(columnType(c).name) && this.rounds("integer");
  }

  /** SQL Server's and Oracle's drivers read decimals as JavaScript numbers, which keep about 15 digits; others do when told to. */
  private exactDecimal(c: ColumnMetadata): boolean {
    if (/postgres|cockroach|mysql|mariadb/.test(this.dataSource.options.type)) {
      return !c.isArray && /^(decimal|numeric|dec|fixed)$/.test(columnType(c).name) && !(Number(c.precision ?? 38) <= 15) && this.rounds("decimal");
    }
    if (this.dataSource.options.type === "oracle") return /^(number|numeric|decimal|dec)$/.test(columnType(c).name) && !(Number(c.precision ?? 38) <= 15);
    return this.dataSource.options.type === "mssql" && !c.isArray && DECIMAL.test(columnType(c).name) && !(Number(c.precision ?? 18) <= 15);
  }

  /** Set columns of one row with plain SQL: no listeners, and not one more version of the row. */
  private async writeColumns(em: { query(sql: string, params: unknown[]): Promise<unknown> }, m: EntityMetadata, row: Record<string, unknown>, set: { column: ColumnMetadata; sql: string }[], params: ObjectLiteral, by = this.keyCondition(m, row, (c) => this.esc(c.databaseName))) {
    const [where, key] = by;
    const driver = this.dataSource.driver as unknown as { escapeQueryWithParameters(sql: string, params: ObjectLiteral, native: ObjectLiteral): [string, unknown[]] };
    const [sql, values] = driver.escapeQueryWithParameters(`UPDATE ${this.tableSql(m)} SET ${set.map((s) => `${this.esc(s.column.databaseName)} = ${s.sql}`).join(", ")} WHERE ${where}`, { ...key, ...params }, {});
    await em.query(sql, values);
  }

  private tableSql(m: EntityMetadata): string {
    return m.tablePath.split(".").map((p) => this.esc(p)).join(".");
  }

  private decimalText(c: ColumnMetadata, ref: string): string {
    if (this.dataSource.options.type === "oracle") return `TO_CHAR(${ref}, 'TM9', 'NLS_NUMERIC_CHARACTERS=''.,''')`;
    if (this.dataSource.options.type !== "mssql") return this.textCast(ref);
    return /money$/.test(columnType(c).name) ? `CONVERT(VARCHAR(41), ${ref}, 2)` : `CAST(${ref} AS VARCHAR(41))`;
  }

  /** The columns whose new value the SQL Server driver would round or refuse, with SQL that keeps it and a value nearby that it takes. */
  private exactlySaved(m: EntityMetadata, values: Record<string, unknown>, edit = false): { column: ColumnMetadata; sql: string; params: ObjectLiteral; near: unknown }[] {
    // TypeORM writes a list for a json[] column as one JSON value. {} is what it makes of an empty array.
    const lists = m.columns.filter((c) => c.databaseName in values && this.nativeArray(c) && /^jsonb?$/.test(columnType(c).name)).flatMap((c, i) => {
      const text = this.persist(c, this.coerce(c, values[c.databaseName]));
      return typeof text === "string" ? [{ column: c, sql: `CAST(:list${i} AS ${columnType(c).name}[])`, params: { [`list${i}`]: text }, near: {} }] : [];
    });
    // JSON with digits that TypeORM's JSON.stringify would not write
    const documents: { column: ColumnMetadata; sql: string; params: ObjectLiteral; near: unknown }[] = m.columns.filter((c) => c.databaseName in values && this.jsonText(c)).flatMap((c, i) => {
      const v = this.coerce(c, values[c.databaseName]);
      if (!(v instanceof ExactJson)) return [];
      const { name } = columnType(c);
      const type = name === "simple-json" || this.dataSource.options.type === "mariadb" ? null : name;
      return [{ column: c, sql: type ? `CAST(:json${i} AS ${type})` : `:json${i}`, params: { [`json${i}`]: v.text }, near: JSON.parse(v.text) as unknown }];
    });
    m.columns.forEach((c, i) => {
      const text = this.zeroDate(c, values[c.databaseName]); // the driver would not take it for a date
      if (text) documents.push({ column: c, sql: `:zero${i}`, params: { [`zero${i}`]: text }, near: () => `'${text}'` });
    });
    documents.push(...this.exactMoments(m, values), ...this.placedShapes(m, values, edit));
    // an update of TypeORM looks for the related entity's key in a UserId, and writes NULL
    if (edit) m.columns.forEach((c, i) => {
      if (!c.transformer || !c.referencedColumn || !(c.databaseName in values)) return;
      const v = this.coerce(c, values[c.databaseName]);
      if (this.classKey(c, v)) documents.push({ column: c, sql: `:own${i}`, params: { [`own${i}`]: this.persist(c, v) }, near: v });
    });
    if (this.dataSource.options.type !== "mssql") return [...lists, ...documents];
    return m.columns.flatMap((c, i) => {
      if (!(c.databaseName in values)) return [];
      if (c.transformer && this.otherClock(c)) {
        const given = this.coerce(c, values[c.databaseName]);
        const at = given === null || given === undefined ? given : this.driverDate(c, given);
        if (!(at instanceof Date) || Number.isNaN(at.getTime())) return [];
        const { name } = columnType(c), text = this.wallClock(at);
        return [{ column: c, sql: `CAST(:clock${i} AS ${name})`, params: { [`clock${i}`]: name === "date" ? text.slice(0, 10) : text.slice(11) }, near: given }];
      }
      if (!this.exactDecimal(c)) return [];
      const v = this.persist(c, this.coerce(c, values[c.databaseName]));
      const text = typeof v === "number" || typeof v === "string" ? String(v).trim() : "";
      if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return [];
      // earlier versions of the driver also refuse more than 64 bits, which 123.5 needs in a decimal(38, 18)
      const most = Number.MAX_SAFE_INTEGER / 10 ** Number(c.scale ?? 0);
      if (fitsNumber(text) && Math.abs(Number(text)) <= most) return [];
      const { name } = columnType(c);
      const type = /money$/.test(name) ? name : `decimal(${Number(c.precision ?? 18)}, ${Number(c.scale ?? 0)})`;
      return [{ column: c, sql: `CAST(:exact${i} AS ${type})`, params: { [`exact${i}`]: text }, near: Math.sign(Number(text)) * Math.min(most, Math.abs(firstDigits(text, 15))) as unknown }];
    }).concat(documents);
  }

  /**
   * Geometry in its coordinate system: the one that is given (SRID=4326;POINT(1 2)), or else, in an edit, the one
   * that the row has. TypeORM writes the column's `srid`, or 0 without one, which SQL Server's geography refuses.
   */
  private placedShapes(m: EntityMetadata, values: Record<string, unknown>, edit: boolean) {
    return m.columns.flatMap((c, i) => {
      const as = this.spatial(c), v = values[c.databaseName];
      if (!as || c.transformer || v === null || v === undefined) return [];
      const near = this.coerce(c, v), text = this.persist(c, near), ref = this.esc(c.databaseName), own = this.ownSrid(c);
      if (typeof text !== "string") return [];
      const params = { [`shape${i}`]: text };
      if (as === "geojson") {
        // GeoJSON names its system, unless it is 4326 or none
        if (!edit || columnType(c).name !== "geometry" || /"crs"/.test(text)) return [];
        return [{ column: c, sql: `ST_SetSRID(ST_GeomFromGeoJSON(:shape${i}), COALESCE(ST_SRID(${ref}), ${c.srid ?? 4326}))`, params, near }];
      }
      const given = typeof v === "string" ? SRID.exec(v)?.[1] : undefined;
      if (!given && !edit && own === (c.srid ?? 0)) return [];
      const ms = this.dataSource.options.type === "mssql";
      const srid = given ?? (edit ? `COALESCE(${ms ? `${ref}.STSrid` : `ST_SRID(${ref})`}, ${own})` : own);
      // TypeORM's own insert, before this is written, has to pass too
      const first = !edit && own !== (c.srid ?? 0) ? (c.isNullable ? null : () => "geography::STGeomFromText('POINT(0 0)', 4326)") : near;
      return [{ column: c, sql: `${ms ? `${columnType(c).name}::STGeomFromText` : "ST_GeomFromText"}(:shape${i}, ${srid})`, params, near: first }];
    });
  }

  /** The coordinate system that a geometry gets when nothing says which. */
  private ownSrid(c: ColumnMetadata): number {
    return c.srid ?? (columnType(c).name === "geography" ? 4326 : 0);
  }

  /** Moments given with more digits than the milliseconds of a Date, for columns that keep them, or with an offset that SQL Server keeps. */
  private exactMoments(m: EntityMetadata, values: Record<string, unknown>, name = "moment") {
    const t = this.dataSource.options.type;
    if (t === "oracle" || SQLITE.test(t)) return [];
    return m.columns.flatMap((c, i) => {
      const text = String(values[c.databaseName] ?? "");
      const digits = /:\d\d[.,]\d{3}(\d{1,6})/.exec(text)?.[1] ?? "0";
      const offset = columnType(c).name === "datetimeoffset" ? /:\d\d(?:[.,]\d+)?\s*([+-](?:0\d|1[0-4]):[0-5]\d)\s*$/.exec(text)?.[1] : undefined;
      if ((!Number(digits) && !offset) || c.transformer) return [];
      const near = this.coerce(c, values[c.databaseName]);
      if (!this.millisecond(c, near)) return [];
      const nanoseconds = Number(digits.padEnd(6, "0")), at = `:${name}${i}`, micro = Math.floor(nanoseconds / 1000);
      const exact = nanoseconds ? `DATEADD(ns, ${nanoseconds}, ${at})` : at;
      const sql = t === "mssql" ? (offset ? `SWITCHOFFSET(${exact}, '${offset}')` : exact)
        : /mysql|mariadb/.test(t) ? `DATE_ADD(${at}, INTERVAL ${micro} MICROSECOND)`
        : `CAST(${at} AS ${columnType(c).name}) + INTERVAL '${micro} microseconds'`;
      return [{ column: c, sql, params: { [`${name}${i}`]: this.persist(c, near) }, near }];
    });
  }

  /** The columns whose shown value can be less than what is stored: digits after the milliseconds, a time zone, a coordinate system. */
  private abridged(m: EntityMetadata): ColumnMetadata[] {
    const t = this.dataSource.options.type;
    return t === "oracle" || SQLITE.test(t) ? [] : m.columns.filter((c) => !c.transformer && !c.isVirtualProperty && (this.spatial(c) === "wkt" || this.millisecond(c, new Date(0)) !== undefined));
  }

  /** The columns that files are stored in. The key is left alone: rows are found by it. */
  private files(m: EntityMetadata): ColumnMetadata[] {
    return m.columns.filter((c) => !c.transformer && !c.isVirtualProperty && !c.isArray && !c.isPrimary && /^(bytea|bytes|blob|mediumblob|longblob|varbinary)$/.test(columnType(c).name.toLowerCase()));
  }

  private bytesOf(ref: string): string {
    const t = this.dataSource.options.type;
    return `${/postgres|cockroach/.test(t) ? "octet_length" : t === "mssql" ? "DATALENGTH" : "LENGTH"}(${ref})`;
  }

  /** A value that came without its content can't be saved: it would replace the file by nothing. */
  private refuseLarge(m: EntityMetadata, rows: (Record<string, unknown> | undefined)[]) {
    for (const c of this.files(m)) {
      if (rows.some((r) => typeof (r?.[c.databaseName] as { $studioLarge?: unknown } | null | undefined)?.$studioLarge === "number")) {
        throw new StudioError(`Nothing was saved: the content of ${c.propertyPath} wasn't loaded. Reload the page and try again.`);
      }
    }
  }

  /** Reads the rest of what these columns hold, for wholeValue(). */
  private selectRest(columns: ColumnMetadata[], ref: (c: ColumnMetadata) => string, add: (sql: string, as: string) => void) {
    const t = this.dataSource.options.type;
    const digits = (of: string) => (t === "mssql" ? `DATEPART(ns, ${of})` : /mysql|mariadb/.test(t) ? `DATE_FORMAT(${of}, '%f')` : `CAST(EXTRACT(microseconds FROM ${of}) AS bigint) % 1000000`);
    columns.forEach((c, i) => {
      if (this.spatial(c)) return add(t === "mssql" ? `${ref(c)}.STSrid` : `ST_SRID(${ref(c)})`, `studio_srid${i}`);
      add(digits(ref(c)), `studio_digits${i}`);
      if (columnType(c).name === "datetimeoffset") add(`DATEPART(tz, ${ref(c)})`, `studio_offset${i}`);
    });
  }

  /** All of what the i-th of these columns holds, as text that can be saved again, or undefined where `shown` is all. */
  private wholeValue(c: ColumnMetadata, i: number, shown: unknown, row: Record<string, unknown>): string | undefined {
    if (this.spatial(c)) {
      const srid = row[`studio_srid${i}`];
      return srid === null || srid === undefined || Number(srid) === this.ownSrid(c) ? undefined : `SRID=${Number(srid)};${String(shown)}`;
    }
    const fraction = String(row[`studio_digits${i}`] ?? "").padStart(this.dataSource.options.type === "mssql" ? 9 : 6, "0").replace(/0+$/, "");
    // +00:00 too: what is sent without an offset gets that of the machine Studio runs on
    const zoned = columnType(c).name === "datetimeoffset", offset = Number(row[`studio_offset${i}`] ?? 0);
    if (!(shown instanceof Date) || (fraction.length <= 3 && !zoned)) return undefined;
    const two = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
    const clock = new Date(shown.getTime() + offset * 60_000).toISOString().slice(0, 20);
    return `${clock}${fraction.padEnd(3, "0")}${zoned ? `${offset < 0 ? "-" : "+"}${two(offset / 60)}:${two(offset % 60)}` : "Z"}`;
  }

  /** What the changed columns of each row hold now, where that is more than is shown: undoing an edit puts it back. */
  private async formerValues(em: EntityManager, m: EntityMetadata, updates: NonNullable<SaveDetails["updates"]>): Promise<Record<string, string>[] | undefined> {
    const abridged = this.abridged(m);
    const out: Record<string, string>[] = [];
    for (const u of updates) {
      const former: Record<string, string> = {};
      const columns = abridged.filter((c) => c.databaseName in u.changes);
      const now = columns.length ? await this.lockedRow(em, m, u.row) : undefined;
      if (now) {
        const qb = em.createQueryBuilder().from(m.target, ALIAS).withDeleted().cache(false).select([]);
        this.selectRest(columns, (c) => `${ALIAS}.${this.esc(c.databaseName)}`, (sql, as) => void qb.addSelect(sql, as));
        const row = (await qb.where(...this.keyCondition(m, u.row)).getRawOne<Record<string, unknown>>()) ?? {};
        columns.forEach((c, i) => {
          const whole = this.wholeValue(c, i, now[c.databaseName], row);
          if (whole !== undefined) former[c.databaseName] = whole;
        });
      }
      out.push(former);
    }
    return out.some((x) => Object.keys(x).length) ? out : undefined;
  }

  /**
   * The dates of MySQL and MariaDB are read as text: their driver makes 0000-00-00, which old databases have for
   * no date, 1899-11-30 or nothing, and 0001-01-01 a day in 1901 or 2001.
   */
  private mysqlDate(c: ColumnMetadata): boolean {
    return /mysql|mariadb/.test(this.dataSource.options.type) && !c.isArray && /^(date|datetime|timestamp)$/.test(columnType(c).name);
  }

  /** A date of MySQL or MariaDB that isn't one, such as 0000-00-00 or 2026-03-00, written as they do. */
  private zeroDate(c: ColumnMetadata, v: unknown): string | undefined {
    if (typeof v !== "string" || c.transformer || !this.mysqlDate(c)) return undefined;
    const m = /^\s*(\d{4}-(?:00-\d\d|\d\d-00))(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?))?\s*$/.exec(v);
    return m ? (columnType(c).name === "date" || !m[2] ? m[1] : `${m[1]} ${m[2]}`) : undefined;
  }

  /** A column as Studio reads it. Everything but geometry and SQLite's big integers comes as it is. */
  private readAs(c: ColumnMetadata, ref: string): string {
    if (c.isVirtualProperty) return ref; // its query may be slow: not twice
    if (this.nativeArray(c)) return `CAST(${ref} AS text)`;
    if (this.jsonText(c)) return columnType(c).name === "simple-json" ? ref : this.textCast(ref);
    if (this.exactDecimal(c)) return this.decimalText(c, ref);
    if (columnType(c).name === "hierarchyid" && this.dataSource.options.type === "mssql") return `${ref}.ToString()`;
    if (columnType(c).name === "time" && this.dataSource.options.type === "mssql") return `CONVERT(VARCHAR(16), ${ref}, 114)`; // with every digit
    if (this.mysqlDate(c)) return this.textCast(ref);
    if (this.sqliteJsonb(c)) return `CASE WHEN typeof(${ref}) = 'blob' THEN json(${ref}) ELSE ${ref} END`;
    const spatial = this.spatial(c);
    if (!spatial) return this.exactInteger(c, ref);
    if (spatial === "wkt") return this.dataSource.options.type === "mssql" ? `${ref}.ToString()` : `ST_AsText(${ref})`;
    // GeoJSON has no curves or surfaces, and asking for them fails the whole query: those are shown as text
    const g = `CAST(${ref} AS geometry)`;
    return `CASE WHEN UPPER(GeometryType(${g})) IN ('POINT', 'LINESTRING', 'POLYGON', 'MULTIPOINT', 'MULTILINESTRING', 'MULTIPOLYGON', 'GEOMETRYCOLLECTION') THEN CAST(ST_AsGeoJSON(${ref}, 15) AS json) ELSE to_json(ST_AsEWKT(${ref})) END`;
  }

  /** MariaDB turns WKT that it can't read into NULL without a word, and the value would be gone. */
  private async assertGeometry(em: { query(sql: string, params: unknown[]): Promise<unknown> }, m: EntityMetadata, rows: Record<string, unknown>[]) {
    if (this.dataSource.options.type !== "mariadb") return;
    for (const c of m.columns) {
      if (!this.spatial(c)) continue;
      for (const row of rows) {
        const v = this.persist(c, this.coerce(c, row[c.databaseName]));
        if (typeof v !== "string") continue;
        const [r] = (await em.query("SELECT ST_GeomFromText(?) IS NULL AS bad", [v])) as { bad: unknown }[];
        if (Number(r.bad)) throw new StudioError(`"${v}" is not a ${columnType(c).name} (${c.databaseName})`);
      }
    }
  }

  /** Cast to text so LIKE works on non-text columns (numbers, uuids, dates). */
  private textCast(ref: string): string {
    const t = this.dataSource.options.type;
    if (t === "postgres" || t === "cockroachdb" || t === "aurora-postgres") return `CAST(${ref} AS TEXT)`;
    if (t === "mysql" || t === "mariadb" || t === "aurora-mysql") return `CAST(${ref} AS CHAR)`;
    if (t === "mssql") return `CAST(${ref} AS NVARCHAR(MAX))`;
    if (t === "oracle") return `TO_CHAR(${ref})`;
    return ref; // sqlite & friends compare loosely already
  }

  /** A column as the text that "contains" and the others look in. */
  private asText(c: ColumnMetadata, ref: string): string {
    if (this.dataSource.options.type !== "oracle") return this.textCast(this.readAs(c, ref));
    const { name, group } = columnType(c);
    const lob = this.oracleLob(c);
    if (lob === "BLOB") return `RAWTOHEX(DBMS_LOB.SUBSTR(${ref}, 2000, 1))`;
    if (lob) return ref; // TO_CHAR refuses more than 4000 bytes
    if (name === "raw") return `RAWTOHEX(${ref})`;
    if (name === "json") return `JSON_SERIALIZE(${ref})`;
    // not in the session's own format, 05-MAR-26
    if (group === "datetime") return name === "date" ? `TO_CHAR(${ref}, 'YYYY-MM-DD')` : `TO_CHAR(${ref}, 'YYYY-MM-DD HH24:MI:SS.FF3')`;
    return this.textCast(this.readAs(c, ref));
  }

  /** Oracle's large objects, which take no =, IN, ORDER BY or GROUP BY. simple-json and simple-array are CLOBs too. */
  private oracleLob(c: ColumnMetadata): "CLOB" | "NCLOB" | "BLOB" | undefined {
    if (this.dataSource.options.type !== "oracle") return undefined;
    let t: string;
    try {
      t = String(this.dataSource.driver.normalizeType(c)).toUpperCase();
    } catch {
      return undefined;
    }
    return t === "CLOB" || t === "NCLOB" || t === "BLOB" ? t : undefined;
  }

  /** What the transformer of a column shows for a value of the database, as the UI gets it. */
  private sample(c: ColumnMetadata, value: unknown): unknown {
    try {
      const shown = this.hydrated(value, c);
      return shown === undefined ? null : JSON.parse(JSON.stringify(shown, jsonReplacer));
    } catch {
      return null; // it takes other values than this one
    }
  }

  /** Whether the transformer of a boolean, date or time column shows it as something else, which no checkbox or calendar can edit. */
  private shownAsText(c: ColumnMetadata): boolean {
    if (c.isArray) return false;
    const { group, name } = columnType(c);
    const looks = (value: unknown, like: RegExp) => {
      const shown = this.sample(c, value);
      return shown === null || (typeof shown === "string" && like.test(shown));
    };
    if (group === "boolean") return [true, false].some((v) => !["boolean", "object"].includes(typeof this.sample(c, v)));
    if (group === "datetime") return !looks(name === "date" ? "2024-01-31" : new Date(Date.UTC(2024, 0, 31, 10, 30)), /^\d{4}-\d\d-\d\d([T ]\d\d:\d\d|$)/);
    if (group === "time") return !looks("10:30:00", /^\d\d:\d\d/);
    return false;
  }

  /** The values of an enum, as its transformer shows them. */
  private shownEnum(c: ColumnMetadata): string[] {
    const stored = enumTexts(c);
    if (!c.transformer || c.isArray || columnType(c).group !== "enum") return stored;
    const shown = stored.map((v) => this.sample(c, v));
    return shown.every((v) => typeof v === "string") && new Set(shown).size === stored.length ? (shown as string[]) : stored;
  }

  /** Whether a column with a transformer shows some value as just this text. */
  private shownAs(c: ColumnMetadata, text: string): boolean {
    if (!c.transformer || c.isArray || columnType(c).group === "json") return false;
    try {
      const stored = this.persist(c, this.coerce(c, text));
      return stored !== null && stored !== undefined && typeof stored !== "object" && String(this.hydrated(stored, c)) === text;
    } catch {
      return false;
    }
  }

  /** Full-table search: OR of `contains` over text-like columns (cf. Prisma's text-like predicates). */
  private applySearch(m: EntityMetadata, qb: SelectQueryBuilder<ObjectLiteral>, term: string, counter: { n: number }, plan: JoinPlan, joined: ColumnRef[] = []) {
    const needle = term.trim();
    if (needle.length < 1) return;
    const searchable = (c: ColumnMetadata) => {
      if (c.isVirtualProperty) return false; // that would run its query for every row of the table
      const g = columnType(c).group;
      return g === "string" || g === "enum" || (g === "numeric" && /^-?\d+(\.\d+)?$/.test(needle)) || g === "json";
    };
    // the table's own columns, then the joined columns on screen
    const cols = [...m.columns.filter(searchable).map((c) => plan.resolve(c.databaseName)), ...joined.filter((j) => searchable(j.col))].slice(0, 64);
    // stored as something else than it is shown (usr_12 for a 12), a value is found by the whole of what is shown
    const shown = [...m.columns.map((c) => (c.transformer && !c.isVirtualProperty ? plan.resolve(c.databaseName) : undefined)), ...joined]
      .filter((c): c is ColumnRef => !!c && this.shownAs(c.col, needle))
      .slice(0, 64);
    if (!cols.length && !shown.length) return void qb.andWhere("1 = 0"); // nothing in it can match: not every row
    qb.andWhere(
      new Brackets((inner) => {
        for (const [list, operator] of [[cols, "contains"], [shown, "="]] as const) {
          for (const c of list) {
            const [sql, params] = this.condition(c, { kind: "ColumnFilter", id: "", column: c.col.databaseName, operator, value: needle, after: "or" }, counter);
            inner.orWhere(`(${sql})`, params);
          }
        }
      }),
    );
  }

  /* ---------- reading ---------- */

  /**
   * One page of rows plus the number of rows matching the filter. `count: false` skips the
   * count (filteredRowCount is then -1), for callers that page through a result they already counted.
   */
  /**
   * The SELECT behind a table view (filters, search, sort, joins and the page), with its parameters
   * written in as literals so it runs as it stands in the SQL view. Nothing is executed.
   */
  async viewSql(d: QueryDetails): Promise<{ sql: string }> {
    let sql = "";
    await this.query(d, { count: false, plan: (qb) => (sql = this.inlineParameters(...qb.getQueryAndParameters())) });
    return { sql };
  }

  /** How many minutes the clock that the driver reads and writes dates by is ahead of UTC (its `timezone` or `useUTC` option), or null for the server's own. */
  private driverOffset(): number | null {
    const o = this.dataSource.options as { type: string; timezone?: unknown; options?: { useUTC?: boolean } };
    return /mysql|mariadb/.test(o.type) ? mysqlOffset(o.timezone) : o.type === "mssql" && o.options?.useUTC === true ? 0 : null;
  }

  /** A moment as the database driver writes it into a column without a time zone: 2026-01-05 13:30:00.000, in local time unless its options say otherwise. */
  private wallClock(d: Date): string {
    const o = this.dataSource.options;
    const offset = this.driverOffset();
    const at = new Date(d.getTime() + (offset ?? -d.getTimezoneOffset()) * 60_000).toISOString().replace("Z", "");
    return o.type === "mssql" ? at : at.replace("T", " "); // with the T, SQL Server reads it the same in every language
  }

  /** A query parameter as a SQL literal in this database's dialect. */
  private parameterLiteral(v: unknown): string {
    // SQL Server's typed parameters (see persist)
    let type = "";
    if (v && typeof v === "object" && (v as { "@instanceof"?: symbol })["@instanceof"] === Symbol.for("MssqlParameter")) ({ value: v, type } = v as unknown as { value: unknown; type: string });
    const t = this.dataSource.options.type;
    const mysql = t === "mysql" || t === "mariadb" || t === "aurora-mysql";
    const quote = (s: string) => `${t === "mssql" ? "N" : ""}'${(mysql ? s.replace(/\\/g, "\\\\") : s).replace(/'/g, "''")}'`;
    if (v === null || v === undefined) return "NULL";
    // Postgres gets parameters as untyped text, so `published = 1` works as a parameter but not as a
    // bare number: write numbers as quoted literals there, which Postgres types from the column the same way
    if (typeof v === "number" || typeof v === "bigint") return t === "postgres" || t === "cockroachdb" || t === "aurora-postgres" ? `'${v}'` : String(v);
    if (typeof v === "boolean") return t === "postgres" || t === "cockroachdb" || t === "aurora-postgres" ? String(v).toUpperCase() : v ? "1" : "0";
    if (v instanceof Date) {
      if (type === "datetimeoffset") return quote(v.toISOString());
      if (t === "oracle") return `TIMESTAMP '${v.toISOString().replace("T", " ").replace("Z", " +00:00")}'`;
      const at = this.wallClock(v);
      if (type === "time") return quote(shortTime(at.slice(at.indexOf("T") + 1) + String(Math.round(((v as MssqlTime).nanosecondDelta ?? 0) * 1e7)).padStart(4, "0")));
      if (!/postgres|cockroach/.test(t)) return quote(at);
      // with the offset, right for columns with and without a time zone
      const zone = -v.getTimezoneOffset(), two = (n: number) => String(n).padStart(2, "0");
      return quote(`${at}${zone < 0 ? "-" : "+"}${two(Math.floor(Math.abs(zone) / 60))}:${two(Math.abs(zone) % 60)}`);
    }
    if (Array.isArray(v) && /postgres|cockroach/.test(t)) return quote(pgArrayText(v));
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) v = Buffer.from(v);
    if (Buffer.isBuffer(v)) return t === "postgres" || t === "cockroachdb" ? `'\\x${v.toString("hex")}'` : t === "mssql" ? `0x${v.toString("hex")}` : t === "oracle" ? `HEXTORAW('${v.toString("hex")}')` : `X'${v.toString("hex")}'`;
    if (typeof v === "object") return quote(JSON.stringify(v));
    return quote(String(v));
  }

  /** Puts parameters into a query built by TypeORM: $1 (Postgres), @0 (SQL Server), :1 (Oracle), else ?. */
  private inlineParameters(sql: string, params: unknown[]): string {
    const t = this.dataSource.options.type;
    // skip quoted names and string literals: a placeholder character inside them is text
    const re =
      t === "postgres" || t === "cockroachdb" || t === "aurora-postgres"
        ? /("(?:[^"]|"")*"|'(?:[^']|'')*')|\$(\d+)/g
        : t === "mssql"
          ? /(\[[^\]]*(?:\]|$)|'(?:[^']|'')*')|@(\d+)/g
          : t === "oracle"
            ? /("(?:[^"]|"")*"|'(?:[^']|'')*')|:(\d+)/g
            : /(`(?:[^`]|``)*`|"(?:[^"]|"")*"|'(?:[^']|'')*')|(\?)/g;
    let next = 0;
    return sql.replace(re, (all, quoted: string | undefined, n: string | undefined) => {
      if (quoted) return all;
      const i = n === "?" ? next++ : t === "postgres" || t === "cockroachdb" || t === "aurora-postgres" || t === "oracle" ? Number(n) - 1 : Number(n);
      return i < params.length ? this.parameterLiteral(params[i]) : all;
    });
  }

  async query(d: QueryDetails, { count = d.count !== false, plan: onPlan, limit, whole, budget }: { count?: boolean; plan?: (qb: SelectQueryBuilder<ObjectLiteral>) => void; limit?: number; whole?: boolean; budget?: Budget } = {}): Promise<QueryResult> {
    const m = this.meta(d.table);
    const { pageSize, offset } = pageOf(d, limit);
    const joinKeys = [...new Set((d.joins ?? []).map(String))];
    if (joinKeys.length > MAX_JOINED_COLUMNS) throw new StudioError(`At most ${MAX_JOINED_COLUMNS} joined columns can be shown at once`);
    for (const k of joinKeys) {
      if (!k.includes(".") || m.findColumnWithDatabaseName(k)) throw new StudioError(`"${k}" is not a related column (use relation.column)`);
    }
    const counter = { n: 0 };
    let joined: { key: string; as: string; ref: ColumnRef }[] = [];

    const where = (qb: SelectQueryBuilder<ObjectLiteral>, plan: JoinPlan, searchJoined: ColumnRef[]) => {
      if (d.filter && d.filter.filters.length) {
        qb.andWhere(new Brackets((w) => this.applyFilter(m, w, d.filter!, counter, plan)));
      }
      if (d.search) this.applySearch(m, qb, d.search, counter, plan, searchJoined);
    };
    const order = (plan: JoinPlan) => {
      const terms = sortTerms(d.sortOrder).map((s) => ({ ref: this.comparable(plan.resolve(s.column)), dir: s.direction === "desc" ? ("DESC" as const) : ("ASC" as const) }));
      // Stable pagination: primary keys break ties (and are the order when there is no sort),
      // so rows with equal sort values are never repeated or skipped between pages.
      const sorted = new Set((d.sortOrder ?? []).map((x) => x.column));
      for (const pk of m.primaryColumns) if (!sorted.has(pk.databaseName)) terms.push({ ref: this.ref(pk), dir: "ASC" });
      return terms;
    };

    // TypeORM adds "deleted date IS NULL" by itself unless told otherwise
    const abridged = whole ? this.abridged(m) : []; // to export them as they are stored
    const over = Math.floor(Number(d.largeOver)) || 0;
    const files = over > 0 && !onPlan && this.dataSource.options.type !== "oracle" ? this.files(m) : [];
    /** Adds the sizes of the files, and returns the names they are read by. */
    const selectSizes = (to: SelectQueryBuilder<ObjectLiteral>) => files.map((c, i) => {
      to.addSelect(this.bytesOf(this.ref(c)), `studio_bytes${i}`);
      return `studio_bytes${i}`;
    });
    const rows = (start?: SelectQueryBuilder<ObjectLiteral>) => {
      // the SELECT that is shown to people (viewSql) has the columns themselves
      const select = this.baseSelect(m, start, onPlan ? (c, ref) => (this.mysqlDate(c) ? ref : this.readAs(c, ref))
        : (c, ref) => (files.includes(c) ? `CASE WHEN ${this.bytesOf(ref)} > ${over} THEN NULL ELSE ${this.readAs(c, ref)} END` : this.readAs(c, ref)));
      return d.withDeleted === true ? select.withDeleted() : select;
    };

    let qb: SelectQueryBuilder<ObjectLiteral>;
    if (!joinKeys.length) {
      const plan = new JoinPlan(m, (n) => this.esc(n));
      qb = rows();
      where(qb, plan, []);
      this.selectRest(abridged, (c) => this.ref(c), (sql, as) => void qb.addSelect(sql, as));
      selectSizes(qb);
      for (const o of order(plan)) qb.addOrderBy(o.ref, o.dir);
      qb = plan.apply(qb).offset(offset).limit(pageSize);
    } else {
      // Page first, then join: an inner query picks the page (joining only what its filter,
      // search or sort needs) and the outer query joins the shown columns to those rows alone.
      // Joining before the OFFSET would join every skipped row too (~1 s at offset 500k).
      // The sort keys travel out of the subquery as sk0, sk1… to order the outer rows.
      const R = "r";
      const outerPlan = new JoinPlan(m, (n) => this.esc(n), R);
      joined = joinKeys.map((key, i) => ({ key, as: `jc${i}`, ref: outerPlan.resolve(key) }));
      let terms: { ref: string; dir: "ASC" | "DESC" }[] = [];
      const rest: string[] = [];
      qb = this.reader().from((sub) => {
        const plan = new JoinPlan(m, (n) => this.esc(n));
        const inner = rows(sub);
        where(inner, plan, d.search ? joinKeys.map((k) => plan.resolve(k)) : []);
        this.selectRest(abridged, (c) => this.ref(c), (sql, as) => { inner.addSelect(sql, as); rest.push(as); });
        rest.push(...selectSizes(inner));
        terms = order(plan);
        terms.forEach((o, i) => inner.addSelect(o.ref, `sk${i}`).addOrderBy(o.ref, o.dir));
        return plan.apply(inner).offset(offset).limit(pageSize);
      }, R);
      m.columns.forEach((c, i) => {
        const sel = `${this.esc(R)}.${this.esc(c.databaseName)}`;
        if (i === 0) qb.select(sel, c.databaseName);
        else qb.addSelect(sel, c.databaseName);
      });
      for (const as of rest) qb.addSelect(`${this.esc(R)}.${this.esc(as)}`, as);
      for (const j of joined) qb.addSelect(this.readAs(j.ref.col, j.ref.ref), j.as);
      terms.forEach((o, i) => qb.addOrderBy(`${this.esc(R)}.${this.esc(`sk${i}`)}`, o.dir));
      qb = outerPlan.apply(qb);
    }
    const shown = joined;
    if (onPlan) {
      // only the statement is wanted (viewSql): nothing runs
      onPlan(qb);
      return { rows: [], filteredRowCount: -1, sql: qb.getQuery(), durationMs: 0 };
    }

    // The count joins only what its WHERE needs: a LEFT JOIN on a to-one relation never changes
    // the count, and SQLite or MySQL would otherwise join every row just to count them.
    const counting = () => {
      const plan = new JoinPlan(m, (n) => this.esc(n));
      const cq = rows();
      where(cq, plan, d.search ? joinKeys.map((k) => plan.resolve(k)) : []);
      return plan.apply(cq).select("COUNT(*)", "count").setOption(NO_ORDER);
    };
    const countQb = count ? counting() : null;

    const countWithin = canDrop(this.dataSource) ? Math.min(Number(d.countWithin) || 0, 60_000) : 0;
    const started = Date.now();
    try {
      const read = (r: QueryRunner) => (budget ? heldRows(this.dataSource, r, qb, budget) : qb.setQueryRunner(r).getRawMany());
      const run = async (runner?: QueryRunner) => {
        if (runner) {
          qb.setQueryRunner(runner);
          countQb?.setQueryRunner(runner);
          // one connection: run sequentially
          const rows = await read(runner);
          return [rows, await countQb?.getRawOne<{ count: string | number }>()] as const;
        }
        if (countQb && countWithin > 0) {
          const page = this.primary(read); // first: Studio's share may be one connection
          const counted = this.droppable((r) => countQb.setQueryRunner(r).getRawOne<{ count: string | number }>());
          const rows = await page.catch((e) => { counted.drop(); throw e; });
          return [rows, await counted.within(countWithin)] as const;
        }
        return Promise.all([
          this.primary(read),
          countQb ? this.primary((r) => countQb.setQueryRunner(r).getRawOne<{ count: string | number }>()) : undefined,
        ]);
      };
      const search = !!d.search?.trim();
      if (d.rows === false && countQb) {
        const only = (r?: QueryRunner) => (r ? countQb.setQueryRunner(r) : countQb).getRawOne<{ count: string | number }>();
        const got = await (search ? this.guarded(only) : this.primary(only));
        return { rows: [], filteredRowCount: Number(got?.count ?? 0), sql: countQb.getQuery(), durationMs: Date.now() - started };
      }
      const [rows, countRow] = search ? await this.guarded(run) : await run();
      const late = !search && countRow === null;
      return {
        rows: await inTurns(rows, (r) => {
          const row = this.hydrate(m, r);
          abridged.forEach((c, i) => { row[c.databaseName] = this.wholeValue(c, i, row[c.databaseName], r) ?? row[c.databaseName]; });
          files.forEach((c, i) => { const bytes = Number(r[`studio_bytes${i}`] ?? 0); if (bytes > over) row[c.databaseName] = { $studioLarge: bytes }; });
          return this.withJoined(row, r, shown);
        }),
        filteredRowCount: countQb && !late ? Number(countRow?.count ?? 0) : -1,
        ...(late ? { counting: true as const } : {}),
        sql: qb.getQuery(),
        durationMs: Date.now() - started,
      };
    } catch (e) {
      throw new StudioError((e as Error).message, qb.getQuery());
    }
  }

  /**
   * A query that reads the table itself. With TypeORM's cache always on (`cache: { alwaysEnabled: true }`)
   * it would return rows as they were before the last save, and store what Studio reads in the cache.
   */
  private reader(): SelectQueryBuilder<ObjectLiteral> {
    return this.dataSource.createQueryBuilder().cache(false);
  }

  /**
   * Run a query on the primary server. TypeORM sends reads to a replica where there are any, which can
   * be behind: a save would show the old values, and a new row would not be there yet.
   */
  private primary<T>(fn: (runner: QueryRunner) => Promise<T>): Promise<T> {
    return inShare(this.dataSource, async () => {
      const runner = this.dataSource.createQueryRunner("master");
      try {
        return await whileWaited(this.dataSource, runner, () => fn(runner));
      } finally {
        await runner.release();
      }
    });
  }

  /** A query that can be dropped, by which it is cancelled. It is listed with the others of its request only if it isn't. */
  private droppable<T>(fn: (runner: QueryRunner) => Promise<T>) {
    const dropped = new AbortController(), log: CapturedQuery[] = [];
    const outer = reader.getStore(), request = studioContext.getStore();
    const drop = () => dropped.abort(new StudioError("Dropped"));
    if (outer?.aborted) drop();
    outer?.addEventListener("abort", drop, { once: true });
    const work = studioContext.run({ studio: true, log }, () => reader.run(dropped.signal, () => this.primary(fn))).finally(() => outer?.removeEventListener("abort", drop));
    work.catch(() => undefined);
    return {
      drop,
      /** What it gives, or null if that takes longer than this many milliseconds from now: it is dropped then. */
      within: async (ms: number): Promise<T | null> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
        const got = await Promise.race([work, late]).finally(() => clearTimeout(timer));
        if (got === null) drop();
        else request?.log?.push(...log);
        return got;
      },
    };
  }

  /**
   * Full-table search guardrails (cf. Prisma's statement_timeout / lock_timeout):
   * Postgres gets SET LOCAL timeouts inside a read transaction, MySQL gets
   * MAX_EXECUTION_TIME, everything else a client-side deadline.
   */
  private async guarded<T>(fn: (runner?: QueryRunner) => Promise<T>): Promise<T> {
    const t = this.dataSource.options.type;
    const timeoutError = (e: unknown) => {
      const msg = (e as Error).message ?? "";
      if (/statement timeout|lock timeout|max_execution_time|max_statement_time|maximum statement execution time|canceling statement/i.test(msg)) {
        return new StudioError(SEARCH_TIMEOUT_MESSAGE);
      }
      return e;
    };
    if (t === "postgres" || t === "cockroachdb") return inShare(this.dataSource, async () => {
      const runner = this.dataSource.createQueryRunner("master");
      await runner.connect();
      try {
        await runner.startTransaction();
        await runner.query(`SET LOCAL statement_timeout = ${SEARCH_TIMEOUT_MS}`);
        await runner.query(`SET LOCAL lock_timeout = ${SEARCH_LOCK_TIMEOUT_MS}`);
        const out = await whileWaited(this.dataSource, runner, () => fn(runner));
        await runner.commitTransaction();
        return out;
      } catch (e) {
        if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
        throw timeoutError(e);
      } finally {
        await runner.release();
      }
    });
    if (t === "mysql" || t === "mariadb" || t === "aurora-mysql") return inShare(this.dataSource, async () => {
      const runner = this.dataSource.createQueryRunner("master");
      await runner.connect();
      // MySQL knows max_execution_time (ms), MariaDB max_statement_time (s). The connection goes back to
      // the application's pool, so it gets its own limit back, which need not be none.
      const own = (await runner.query("SHOW SESSION VARIABLES WHERE Variable_name IN ('max_execution_time', 'max_statement_time')")) as Record<string, string>[];
      const set = async (on: boolean) => {
        for (const v of own) {
          const name = v.Variable_name.toLowerCase();
          const limit = on ? (name === "max_execution_time" ? SEARCH_TIMEOUT_MS : SEARCH_TIMEOUT_MS / 1000) : Number(v.Value) || 0;
          await runner.query(`SET SESSION ${name} = ${limit}`).catch(() => undefined);
        }
      };
      try {
        await set(true);
        return await whileWaited(this.dataSource, runner, () => fn(runner));
      } catch (e) {
        throw timeoutError(e);
      } finally {
        await set(false);
        await runner.release();
      }
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.primary(fn),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new StudioError(SEARCH_TIMEOUT_MESSAGE)), SEARCH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A PostgreSQL array, which is read and written as text: see pg-array.ts. A transformer gets what TypeORM gives it. */
  private nativeArray(c: ColumnMetadata): boolean {
    return c.isArray && !c.transformer && /postgres|cockroach/.test(this.dataSource.options.type) && columnType(c).name !== "cube";
  }

  /** A JSON column that is read as text, see exact-json.ts. */
  private jsonText(c: ColumnMetadata): boolean {
    if (c.isArray || c.transformer || this.spatial(c)) return false;
    const { name } = columnType(c);
    return name === "simple-json" || (/^jsonb?$/.test(name) && /postgres|cockroach|mysql|mariadb/.test(this.dataSource.options.type));
  }

  /** The classes, by column, whose values are always shown as they are stored: see hydrated(). */
  private shownStored = new WeakMap<ColumnMetadata, WeakSet<object>>();

  private hydrated(v: unknown, c: ColumnMetadata): unknown {
    if (typeof v === "string" && this.jsonText(c)) {
      try {
        return readJson(v);
      } catch {
        // not JSON: as TypeORM takes it
      }
    }
    // read as text, see exactDecimal: a number again, as TypeORM gives it, unless that rounds
    if (typeof v === "string" && (this.exactDecimal(c) || this.bigInteger(c)) && fitsNumber(v)) v = Number(v);
    if (this.zeroDate(c, v)) return v;
    if (typeof v === "string" && /^(datetime|timestamp)$/.test(columnType(c).name) && /mysql|mariadb/.test(this.dataSource.options.type)) v = mysqlMoment(v, this.driverOffset());
    if (typeof v === "string" && this.nativeArray(c)) return parsePgArray(v, (x) => arrayElement(c, x), columnType(c).name === "box" ? ";" : ",") ?? v;
    if (typeof v === "string" && columnType(c).name === "time" && this.dataSource.options.type === "mssql") v = shortTime(v);
    // TypeORM takes the day of a date, and the hour of a time, by the server's clock, whichever the driver used
    if (v instanceof Date && !Number.isNaN(v.getTime()) && this.dataSource.options.type !== "oracle") {
      const { name } = columnType(c);
      if (name === "date") v = dateOnly(this.driverOffset())(v);
      else if (name === "time" && this.driverOffset() === 0) v = v.toISOString().slice(11, 19);
    }
    // for a property of type Number, TypeORM would cut the decimals off
    if (this.dataSource.options.type === "oracle" && this.exactDecimal(c) && !c.transformer) return v;
    // SQLite stores the 19.99 of a property of type Number, whose column is an integer. TypeORM reads 19, and rounds what exactInteger() gives as text.
    if (c.type === Number && !c.transformer && SQLITE.test(String(this.dataSource.options.type)) && (typeof v === "number" || (typeof v === "string" && /^-?\d{16,}$/.test(v)))) return v;
    let value: unknown = this.dataSource.driver.prepareHydratedValue(intervalText(v), c);
    if (c.transformer && value && typeof value === "object" && !isPlain(value)) {
      // of a class that only the application can make, such as an id of its own, what is stored is shown: that can be sent back,
      // and for a key it is what the foreign keys to it hold. Asked once for a class that never can be: that is slow.
      const known = this.shownStored.get(c), kind = Object.getPrototypeOf(value) as object;
      const stored = (): unknown => this.dataSource.driver.prepareHydratedValue(intervalText(v), Object.create(c, { transformer: { value: undefined } }) as ColumnMetadata);
      if (known?.has(kind)) value = stored();
      else {
        const x = stored();
        const back = readsBack(c, value, x, c.isPrimary || !!c.referencedColumn);
        if (back !== true) value = x;
        if (back === "never") {
          if (known) known.add(kind);
          else this.shownStored.set(c, new WeakSet([kind]));
        }
      }
    }
    return columnType(c).name === "bit" && columnType(c).group === "boolean" ? bitAsBoolean(value) : value;
  }

  /**
   * Convert a raw driver row into typed values the same way TypeORM hydrates
   * entities (booleans, simple-json/array, dates, column transformers).
   * Rows stay keyed by database column name.
   */
  private hydrate(m: EntityMetadata, raw: Record<string, unknown> | undefined): Record<string, unknown> {
    if (!raw) return raw as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const c of m.columns) {
      const v = raw[c.databaseName];
      try {
        out[c.databaseName] = this.hydrated(v, c);
      } catch {
        out[c.databaseName] = v;
      }
    }
    return out;
  }

  /** Add joined columns to a hydrated row, typed by the related entity's column, keyed by their path. */
  private withJoined(row: Record<string, unknown>, raw: Record<string, unknown>, shown: { key: string; as: string; ref: ColumnRef }[]) {
    for (const j of shown) {
      const v = raw[j.as];
      try {
        row[j.key] = v === null || v === undefined ? null : this.hydrated(v, j.ref.col);
      } catch {
        row[j.key] = v;
      }
    }
    return row;
  }

  async count(tables?: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    const metas = this.dataSource.entityMetadatas.filter((m) => !tables || tables.includes(this.ids.of(m)));
    const next = metas.values();
    // two at a time: the application needs connections too
    const work = async () => {
      for (const m of next) {
        try {
          out[this.ids.of(m)] = await this.primary((runner) => this.reader().setQueryRunner(runner).from(m.target, ALIAS).getCount());
        } catch {
          out[this.ids.of(m)] = -1;
        }
      }
    };
    await Promise.all([work(), work()]);
    return out;
  }

  /**
   * Rows per table from the database catalog, without scanning: PostgreSQL's planner estimate
   * (or the live-tuple count before the first ANALYZE), InnoDB's table_rows, SQL Server's
   * partition row counts. SQLite has no such statistics and is small enough to count.
   * Left out: views, tables the catalog doesn't list, and
   * entities that extend another one in its table, whose rows are some of the table's.
   */
  async rowEstimates(): Promise<RowEstimates> {
    const t: string = this.dataSource.options.type;
    const metas = this.dataSource.entityMetadatas.filter((m) => m.tableType !== "view");
    if (/sqlite|sqljs|capacitor|cordova|expo|react-native|nativescript/.test(t)) {
      return { rows: await this.count(metas.map((m) => this.ids.of(m))), exact: true };
    }
    const whole = metas.filter((m) => m.tableType !== "entity-child"); // those are some of the rows of their parent's table
    let sql: string;
    if (t === "cockroachdb") {
      sql = `SELECT schema_name AS "schema", table_name AS "name", current_schema() AS "current", estimated_row_count AS "rows" FROM [SHOW TABLES] WHERE type = 'table'`;
    } else if (t === "postgres") {
      // a partitioned table's rows are in its partitions, and one that others inherit from shows theirs too (TimescaleDB)
      sql = `WITH RECURSIVE part AS (
          SELECT oid AS whole, oid FROM pg_class WHERE relhassubclass AND relkind IN ('r', 'p')
          UNION SELECT part.whole, i.inhrelid FROM part JOIN pg_inherits i ON i.inhparent = part.oid
        ), own AS (
          SELECT oid, CASE WHEN relkind = 'p' THEN 0 WHEN reltuples < 0 THEN pg_stat_get_live_tuples(oid) ELSE reltuples END AS n
          FROM pg_class WHERE relkind IN ('r', 'p', 'm', 'f')
        )
        SELECT n.nspname AS "schema", c.relname AS "name", current_schema() AS "current", COALESCE(w.n, own.n)::bigint AS "rows"
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN own ON own.oid = c.oid
        LEFT JOIN (SELECT whole, SUM(own.n) AS n FROM part JOIN own ON own.oid = part.oid GROUP BY whole) w ON w.whole = c.oid
        WHERE c.relkind IN ('r', 'p', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')`;
    } else if (t === "mysql" || t === "mariadb" || t === "aurora-mysql") {
      sql = "SELECT TABLE_SCHEMA AS `schema`, TABLE_NAME AS `name`, DATABASE() AS `current`, TABLE_ROWS AS `rows` FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE'";
    } else if (t === "mssql") {
      sql = `SELECT s.name AS [schema], o.name AS [name], SCHEMA_NAME() AS [current], SUM(p.rows) AS [rows]
        FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
        JOIN sys.partitions p ON p.object_id = o.object_id AND p.index_id IN (0, 1)
        WHERE o.type = 'U' GROUP BY s.name, o.name`;
    } else {
      // no catalog query known for this driver: count exactly
      return { rows: await this.count(metas.map((m) => this.ids.of(m))), exact: true };
    }
    const found = (await this.dataSource.query(sql)) as { schema: string; name: string; current: string; rows: string | number | null }[];
    const key = (schema: string, name: string) => `${schema}\u0000${name}`.toLowerCase();
    const byKey = new Map(found.map((r) => [key(r.schema, r.name), Number(r.rows ?? 0)]));
    const current = found[0]?.current ?? "";
    const rows: Record<string, number> = {};
    for (const m of whole) {
      if (t === "mssql" && m.database && m.database !== this.dataSource.driver.database) continue; // not in this catalog
      // MySQL's "schema" is the database
      const schema = (t === "mysql" || t === "mariadb" || t === "aurora-mysql" ? m.database : m.schema) || current;
      const n = byKey.get(key(schema, m.tableName));
      if (n !== undefined && Number.isFinite(n)) rows[this.ids.of(m)] = Math.max(0, n);
    }
    return { rows, exact: false };
  }

  /* ---------- writing (through TypeORM so subscribers/transformers run) ---------- */

  /** Turn UI input (JSON) into a value the driver/entity expects. */
  private coerce(c: ColumnMetadata, v: unknown): unknown {
    if (v === null || v === undefined) return v;
    // native arrays (Postgres int[], text[]…): each element is coerced like a value of the column's type
    if (c.isArray) {
      try {
        const list = this.parseArray(c, v);
        if (/^jsonb?$/.test(columnType(c).name)) return list; // its elements are values already
        const each = (x: unknown): unknown => (x === null ? null : Array.isArray(x) ? x.map(each) : typeof x === "string" && isExactMoment(x) ? x : this.coerceValue(c, x));
        return list.map(each);
      } catch (e) {
        // no list, but it may be what the transformer makes of one: {"x":1,"y":2}
        const made = c.transformer ? shownFor(c, typeof v === "string" ? (tryJson(v) ?? v) : v) : undefined;
        if (!made) throw e;
        return made.value;
      }
    }
    if (c.transformer && typeof v === "boolean" && columnType(c).group === "boolean") v = String(v); // a true for the "yes" of its transformer
    if (c.transformer && (typeof v === "string" || typeof v === "number") && columnType(c).group !== "json" && !(typeof v === "number" && takes(c, v))) v = String(v);
    if (c.transformer && typeof v === "string" && columnType(c).group !== "json") return readTransformed(c, v, (x) => this.coerceValue(c, x));
    const out = this.coerceValue(c, v);
    if (c.transformer && columnType(c).group === "json" && !(columnType(c).name === "hstore" && typeof out === "string")) return jsonFor(c, out);
    // TypeORM sets the milliseconds of what it stores in a `datetime` of SQL Server to 0, in the Date itself
    if (out instanceof Date && this.dataSource.options.type === "mssql" && columnType(c).name === "datetime") Object.defineProperty(out, "setUTCMilliseconds", { value: () => out.getTime(), configurable: true });
    // and it makes 0001-01-01 for a `date` there a day in 1901
    if (typeof out === "string" && /^00\d\d-/.test(out) && this.dataSource.options.type === "mssql" && columnType(c).name === "date") return new Date(`${out.slice(0, 10)}T00:00:00`);
    return out;
  }

  /** An array column's input: a JSON array (["a","b"]), a Postgres literal ({1,2}) or a comma list (1, 2). */
  private parseArray(c: ColumnMetadata, v: unknown): unknown[] {
    if (Array.isArray(v)) return v;
    const s = String(v).trim();
    const { name } = columnType(c);
    const json = /^jsonb?$/.test(name);
    if (s === "" || s === "{}" || s === "[]") return [];
    if (s.startsWith("[")) {
      let list: unknown;
      try {
        list = JSON.parse(/bigint|int8|decimal|numeric|money/.test(name) ? quoteNumbers(s) : s);
      } catch {
        throw new StudioError(`Invalid array for ${c.databaseName}: write it as JSON, like [1, 2] or ["a", "b"]`);
      }
      if (!Array.isArray(list)) throw new StudioError(`Invalid array for ${c.databaseName}`);
      return list;
    }
    // {a,"b, c",NULL}: quoted elements may hold commas; a bare NULL is null
    const list = parsePgArray(s.startsWith("{") ? s : `{${s}}`, json ? (x) => { try { return JSON.parse(x) as unknown; } catch { throw new StudioError(`Invalid JSON for ${c.databaseName}`); } } : (x) => x);
    if (!list) throw new StudioError(`Invalid array for ${c.databaseName}: write it as JSON, like [1, 2] or ["a", "b"]`);
    return list;
  }

  private coerceValue(c: ColumnMetadata, v: unknown): unknown {
    if (v === null || v === undefined) return v;
    const { name: t, group: g } = columnType(c);
    // before anything else: TypeORM takes an object for a foreign key as the related entity, and stores NULL
    if (this.spatial(c) === "wkt") {
      if (typeof v !== "string") throw new StudioError(`Write ${c.databaseName} as text, such as POINT(1 2)`);
      const shape = v.replace(SRID, "").trim(); // see placedShapes()
      return shape === "" && c.isNullable ? null : shape;
    }
    const zero = this.zeroDate(c, v);
    if (zero) return zero; // the server says if it takes none
    if (t === "bit" && g === "boolean") v = bitAsBoolean(v);
    if (g === "json") v = sentJson(v) ?? v;
    if (g === "binary") {
      const data = sentBinary(v)?.data;
      if (!isMysqlBits(c, this.dataSource.options.type)) return data ?? v;
      // a number is compared as the bits on MySQL and MariaDB alike, bytes only on MySQL
      const n = data ? BigInt(`0x${data.toString("hex") || "0"}`) : typeof v === "string" && /^\s*\d+\s*$/.test(v) ? BigInt(v.trim()) : null;
      return n === null ? v : n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
    }
    if (typeof v === "string") {
      // PostgreSQL's dates and floats can be infinite, and its floats NaN
      const special = /postgres|cockroach/.test(this.dataSource.options.type) && /^\s*(?:([-+]?)infinity|nan)\s*$/i.exec(v);
      if (special && (g === "datetime" || (g === "numeric" && !/int|serial/.test(t)))) {
        const n = special[1] === undefined ? NaN : special[1] === "-" ? -Infinity : Infinity;
        if (g === "numeric" || !Number.isNaN(n)) return t === "date" || /decimal|numeric/.test(t) ? String(n) : n;
      }
      if (g === "numeric") {
        if (/bigint|int8|decimal|numeric|money/.test(t)) {
          // PostgreSQL says so itself, and takes more. SQL Server's driver stores the 1 of "1,234.50", and SQLite the text.
          if (!/postgres|cockroach/.test(this.dataSource.options.type) && !/^\s*[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?\s*$/i.test(v)) throw new StudioError(`"${v}" is not a number (${c.databaseName})`);
          return v.trim();
        }
        const n = Number(v);
        if (v.trim() === "" || Number.isNaN(n)) throw new StudioError(`"${v}" is not a number (${c.databaseName})`);
        if (this.exactDecimal(c) && !fitsNumber(v)) return v.trim(); // Oracle reads the number from the text, with every digit
        if (SQLITE.test(String(this.dataSource.options.type)) && /int|number/.test(t) && !Number.isSafeInteger(n) && /^\s*[-+]?\d+\s*$/.test(v)) return v.trim(); // so does SQLite
        return n;
      }
      if (g === "boolean") return parseBoolean(v, c.databaseName);
      if (g === "datetime") {
        // PostgreSQL's dates go back to 4713 BC and on to the year 5874897, and it says itself if there is no such day
        const far = t === "date" && /postgres|cockroach/.test(this.dataSource.options.type) && /^\s*(\d{5,7}-\d\d-\d\d|\d{4}-\d\d-\d\d\s+BC)\s*$/i.exec(v);
        const d = far ? far[1] : t === "date" ? readDay(v) : readMoment(v);
        if (d === undefined || (d instanceof Date && Number.isNaN(d.getTime()))) throw new StudioError(`"${v}" is not a valid date (${c.databaseName})`);
        return d;
      }
      // A string for a JSON column is JSON text. TypeORM encodes the value it is given, so it gets the
      // value the text stands for: given the text, it would store one long quoted string.
      if (g === "json") {
        try {
          return this.jsonText(c) ? readJson(v) : JSON.parse(v);
        } catch {
          if (t === "hstore") return v; // hstore's own notation: "a"=>"1"
          throw new StudioError(`Invalid JSON for ${c.databaseName}`);
        }
      }
      // Given text, TypeORM's SQL Server driver adds the current milliseconds to it: 12:34:56 is stored
      // as 12:34:56.203 and never found again. Given a date, it uses its time as it is.
      if (g === "time") {
        const half = /^\s*(0?[1-9]|1[0-2])((?::\d{2}){0,2}(?:\.\d+)?)\s*([ap])\.?m\.?\s*$/i.exec(v); // 1:30 PM, which not every database reads
        if (half) v = `${String((Number(half[1]) % 12) + (/p/i.test(half[3]) ? 12 : 0)).padStart(2, "0")}${half[2] || ":00"}`;
        if (this.dataSource.options.type !== "mssql") return v;
        const at = mssqlTime(v as string);
        if (!at) throw new StudioError(`"${v as string}" is not a valid time (${c.databaseName})`);
        return at;
      }
      // PostgreSQL's point and circle are read as {x, y}, and shown and edited as that
      if (/^(point|circle)$/.test(t) && v.trim().startsWith("{")) {
        try {
          return shapeText(JSON.parse(v));
        } catch {
          throw new StudioError(`"${v}" is not a ${t} (${c.databaseName})`);
        }
      }
      if (t === "simple-array") {
        // shown and exported as ["a","b"]; typed as a,b too
        const list = /^\s*\[/.test(v) ? tryJson(v) : undefined;
        const split = Array.isArray(list) ? list.map(String).find((x) => x.includes(",")) : undefined;
        if (split !== undefined) throw new StudioError(`"${split}" can't be one element of ${c.databaseName}: a simple-array is stored with commas between its elements`);
        return Array.isArray(list) ? list.map(String) : v.split(",");
      }
      // MySQL takes a number for the position of a value in the list: 1 for the first
      if (g === "enum" && /mysql|mariadb/.test(this.dataSource.options.type) && /^\s*\d+\s*$/.test(v) && c.enum?.length && !enumTexts(c).includes(v)) {
        throw new StudioError(`"${v}" is not one of ${enumTexts(c).join(", ")} (${c.databaseName})`);
      }
      if (t === "set") {
        const list = /^\s*\[/.test(v) ? tryJson(v) : undefined;
        const given = Array.isArray(list) ? list.map(String) : v.split(",").map((x) => x.trim()).filter((x) => x !== "");
        // as MySQL keeps it: each once, in the order of the column's own list
        const all = enumTexts(c);
        const wrong = given.find((x) => !all.includes(x));
        if (all.length && wrong !== undefined) throw new StudioError(`"${wrong}" is not one of ${all.join(", ")} (${c.databaseName})`);
        return all.length ? all.filter((x) => given.includes(x)) : given;
      }
    }
    // written out here, because TypeORM 0.3 doesn't
    if (/^(point|circle)$/.test(t) && typeof v === "object") return shapeText(v);
    return v;
  }

  /** Whether TypeORM would store a day or a time by another clock than the one SQL Server's driver writes it by. */
  private otherClock(c: ColumnMetadata): boolean {
    if (this.dataSource.options.type !== "mssql") return false;
    const { name } = columnType(c);
    return (name === "date" && c.utc) || (/^(date|time)$/.test(name) && this.driverOffset() !== null);
  }

  /** The Date that SQL Server's driver writes as the given day or time. */
  private driverDate(c: ColumnMetadata, v: unknown): unknown {
    const at: unknown = this.dataSource.driver.preparePersistentValue(v, Object.create(c, { utc: { value: false } }) as ColumnMetadata);
    return at instanceof Date && this.driverOffset() === 0 ? sameClockInUtc(at) : at;
  }

  /** Entity-space value -> driver storage format (dates, booleans, transformers), for raw query parameters. */
  private persist(c: ColumnMetadata, v: unknown): unknown {
    if (v === null || v === undefined) return v;
    let out: unknown;
    if (v instanceof ExactJson) return v.text;
    const zero = this.zeroDate(c, v);
    if (zero) {
      // to compare with, a strict server takes the number of a date that isn't one, but not its text
      const digits = zero.replace(/[^\d.]/g, "");
      const n = Number(zero.length > 10 ? digits.replace(/^\d{12}$/, "$&00") : digits);
      return n === 0 || !zero.startsWith("0000") ? n : zero;
    }
    if (Array.isArray(v) && this.nativeArray(c) && /^jsonb?$/.test(columnType(c).name)) return jsonArrayText(v);
    try {
      out = this.otherClock(c) ? this.driverDate(c, v) : this.dataSource.driver.preparePersistentValue(v, c);
    } catch {
      return v;
    }
    // Oracle's "date" is given as SQL, TO_DATE('2026-03-04', …): see parameter()
    if (typeof out === "function" && this.dataSource.options.type === "oracle") return /'([^']*)'/.exec(String((out as () => unknown)()))?.[1] ?? v;
    if (out instanceof Date && this.dataSource.options.type === "mssql") {
      // an untyped date goes to SQL Server as `datetime`, which rounds to 1/300 s: 23:59:59.999
      // becomes the next day, and which can't be compared with a `time` at all. The precision is left
      // out, so nothing is rounded to the column's.
      const driver = this.dataSource.driver as unknown as { parametrizeValue(c: { type: unknown }, v: unknown): unknown };
      // `datetime` begins in 1753
      if (/^(datetime2|datetimeoffset|time)$/.test(columnType(c).name) || (columnType(c).name === "date" && out.getFullYear() < 1753)) return driver.parametrizeValue({ type: c.type }, out);
    }
    return out;
  }

  /** The object that has the relation's property: the entity, or one embedded in it. (setEntityValue() of a lazy relation writes another property, which updates don't know.) */
  private holder(entity: ObjectLiteral, rel: RelationMetadata): ObjectLiteral {
    let at = entity;
    for (const e of rel.embeddedMetadata?.embeddedMetadataTree ?? []) at = at[e.propertyName] ??= e.create();
    return at;
  }

  /** Whether `v` is a class of the application, a UserId, in the property of a foreign key: TypeORM takes any object there for the related entity. */
  private classKey(c: ColumnMetadata, v: unknown): boolean {
    return !c.isVirtual && !!c.relationMetadata && !!c.referencedColumn && typeof v === "object" && v !== null && !(v instanceof Date) && !(v instanceof Uint8Array);
  }

  /** For SET: the value that the column has. YugabyteDB, through PostgreSQL's driver, makes `SET a = a` of one row NULL. */
  private asItIs(c: ColumnMetadata): string {
    const name = this.esc(c.databaseName);
    return this.dataSource.options.type === "postgres" ? `COALESCE(${name}, ${name})` : name;
  }

  /** As the column's setEntityValue(), which leaves out that the other entity's key may itself be embedded (`unit.key.code`). */
  private setValue(entity: ObjectLiteral, c: ColumnMetadata, v: unknown): void {
    const rel = c.isVirtual && !c.entityMetadata.isJunction && c.referencedColumn ? c.relationMetadata : undefined;
    if (!rel && this.classKey(c, v)) {
      const at = this.holder(entity, c.relationMetadata!);
      return this.setValue((at[c.relationMetadata!.propertyName] ??= {}), c.referencedColumn!, v);
    }
    if (typeof v === "function" && !c.isVirtual && c.relationMetadata) delete this.holder(entity, c.relationMetadata)[c.relationMetadata.propertyName]; // which TypeORM would take first
    if (!rel) return c.setEntityValue(entity, v);
    const at = this.holder(entity, rel);
    this.setValue((at[rel.propertyName] ??= {}), c.referencedColumn!, v);
  }

  /**
   * TypeORM's update() finds the columns of a key by the related entity's properties. That needs all of them, none
   * empty or 0, where the key is embedded there, is a foreign key itself, or shares a column with this entity's own;
   * and emptying one column of a key empties the others. In these cases each column of the key is given, those not
   * changed as they are, and as expressions, which count as given whatever they hold.
   */
  private wholeKeys(m: EntityMetadata, set: ObjectLiteral, changes: Record<string, unknown>): ObjectLiteral {
    const params: ObjectLiteral = {};
    if (m.isJunction) return params;
    for (const rel of m.relations) {
      // for a column that two keys share, TypeORM gives the second a copy, which would set it twice
      const cols = rel.joinColumns.filter((c) => m.columns.includes(c));
      const given = cols.filter((c) => c.databaseName in changes);
      if (!given.some((c) => c.isVirtual)) continue;
      if (cols.length < rel.joinColumns.length) {
        const part = (this.holder(set, rel)[rel.propertyName] = {});
        for (const c of given) this.setValue(part, c.referencedColumn!, this.coerce(c, changes[c.databaseName]) ?? null);
        continue;
      }
      const values = given.map((c) => this.coerce(c, changes[c.databaseName]) ?? null);
      const none = values.every((v) => v === null);
      if (given.length === cols.length && (none || values.every(Boolean))) continue;
      if (!values.includes(null) && cols.every((c) => c.isVirtual && !c.referencedColumn!.embeddedMetadata && !c.referencedColumn!.isVirtual)) continue;
      const key: ObjectLiteral = {};
      for (const c of cols) {
        const name = `key${Object.keys(params).length}`;
        const changed = c.databaseName in changes;
        if (changed) params[name] = this.persist(c, this.coerce(c, changes[c.databaseName]));
        this.setValue(key, c.referencedColumn!, () => (changed ? `:${name}` : this.asItIs(c)));
      }
      this.holder(set, rel)[rel.propertyName] = key;
    }
    return params;
  }

  /** Build an entity-shaped partial from a db-column keyed record. `isRow`: a new row, not some values of one. */
  private toEntity(m: EntityMetadata, values: Record<string, unknown>, isRow = false): ObjectLiteral {
    const entity: ObjectLiteral = {};
    const keys = new Set<RelationMetadata>();
    for (const [name, raw] of Object.entries(values)) {
      const c = this.column(m, name);
      let v = this.coerce(c, raw);
      // a transformer gets what was typed: see exactlySaved()
      if (v !== null && v !== undefined && !c.transformer && this.otherClock(c)) {
        v = this.driverDate(c, v);
        if (c.utc && columnType(c).name === "date" && v instanceof Date) v = sameClockInUtc(v); // TypeORM takes its UTC day
      }
      const rel = c.isVirtual && !m.isJunction ? c.relationMetadata : undefined;
      if (rel && rel.joinColumns.every((j) => (this.coerce(j, values[j.databaseName]) ?? null) === null)) {
        this.holder(entity, rel)[rel.propertyName] = null;
      } else {
        this.setValue(entity, c, v);
        if (rel) keys.add(rel);
      }
    }
    // TypeORM takes every column of a key from the related entity, also one that is a property of its own (a tenant
    // that several keys share), and none of the key where a part is left out
    for (const rel of keys) {
      const to = this.holder(entity, rel)[rel.propertyName] as ObjectLiteral;
      for (const j of rel.joinColumns) {
        const given = j.databaseName in values;
        if (given ? !j.isVirtual : isRow && typeof j.default !== "function") this.setValue(to, j.referencedColumn!, (given ? this.coerce(j, values[j.databaseName]) : j.default) ?? null);
      }
    }
    // A tree is kept up to date from the parent entity, so it is given even where the entity
    // also has a plain property for the parent's key.
    const parent = m.treeParentRelation;
    if (parent && parent.joinColumns.some((c) => c.databaseName in values)) {
      const keys = parent.joinColumns.map((c) => [c.referencedColumn!, this.coerce(c, values[c.databaseName] ?? null)] as const);
      const of: ObjectLiteral = {};
      for (const [key, v] of keys) key.setEntityValue(of, v);
      parent.setEntityValue(entity, keys.some(([, v]) => v === null) ? null : of);
    }
    return entity;
  }

  /** Refuse a parent that is the row itself or below it: its tree would become a loop. */
  /**
   * Writes the materialized paths of a moved row and of the rows below it, from their parents. TypeORM's
   * save() replaces the old path in them wherever it occurs: moving 1 also changes the "1." in 1.11.13.
   */
  private async writePaths(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral>; query(sql: string, params: unknown[]): Promise<unknown> }, m: EntityMetadata, moved: Record<string, unknown>) {
    const joins = m.treeParentRelation!.joinColumns;
    const path = m.materializedPathColumn!;
    const find = async (rows: Record<string, unknown>[], on: (c: ColumnMetadata) => [ColumnMetadata, ColumnMetadata]) => {
      const found: Record<string, unknown>[] = [];
      for (let from = 0; from < rows.length; from += 200) {
        const params: ObjectLiteral = {};
        const any = rows.slice(from, from + 200).map((row, r) => `(${joins.map((c, i) => {
          const [column, source] = on(c);
          params[`v${r}_${i}`] = this.persist(column, this.coerce(column, row[source.databaseName]));
          return `${this.ref(column)} = :v${r}_${i}`;
        }).join(" AND ")})`).join(" OR ");
        for (const raw of await this.baseSelect(m, em.createQueryBuilder()).withDeleted().andWhere(`(${any})`, params).getRawMany()) found.push(this.hydrate(m, raw));
      }
      return found;
    };
    const key = (row: Record<string, unknown>) => joins.map((c) => String(row[c.referencedColumn!.databaseName])).join("_");
    const row = await this.lockedRow(em, m, moved);
    if (!row) return;
    const [parent] = joins.every((c) => (row[c.databaseName] ?? null) !== null) ? await find([row], (c) => [c.referencedColumn!, c]) : [];
    let level = [{ row, above: parent ? String(parent[path.databaseName] ?? "") : "" }];
    const seen = new Set<string>();
    while (level.length) {
      const paths = new Map<string, string>();
      for (const { row, above } of level) {
        const own = `${above}${key(row)}.`;
        paths.set(key(row), own);
        seen.add(key(row));
        if (row[path.databaseName] !== own) await this.writeColumns(em, m, row, [{ column: path, sql: ":path" }], { path: own });
      }
      const below = await find(level.map((x) => x.row), (c) => [c, c.referencedColumn!]);
      level = below.filter((r) => !seen.has(key(r))).map((r) => ({ row: r, above: paths.get(joins.map((c) => String(r[c.databaseName])).join("_")) ?? "" }));
    }
  }

  /**
   * Moves a row, and the rows below it, to the end of its new parent in a nested set. TypeORM's save()
   * puts a row that moves to one above its parent outside that one, where no tree query finds it.
   */
  private async moveInNestedSet(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral>; query(sql: string): Promise<unknown> }, m: EntityMetadata, before: Record<string, unknown>) {
    const [lft, rgt] = [m.nestedSetLeftColumn!, m.nestedSetRightColumn!];
    const joins = m.treeParentRelation!.joinColumns;
    const now = await this.lockedRow(em, m, before);
    if (!now || joins.every((c) => String(now[c.databaseName]) === String(before[c.databaseName]))) return;
    const qb = this.baseSelect(m, em.createQueryBuilder()).withDeleted();
    joins.forEach((c, i) => qb.andWhere(`${this.ref(c.referencedColumn!)} = :up${i}`, { [`up${i}`]: this.persist(c.referencedColumn!, this.coerce(c, now[c.databaseName])) }));
    const parent = await qb.getRawOne<Record<string, unknown>>();
    const [from, to, end] = [Number(now[lft.databaseName]), Number(now[rgt.databaseName]), Number(parent?.[rgt.databaseName])];
    if (![from, to, end].every(Number.isSafeInteger)) throw new StudioError(`${describeKey(this.pkOnly(m, before))} or its new parent has no place in the tree`);
    if (end >= from && end <= to) return; // inside itself: a set that was broken before
    const size = to - from + 1;
    const shift = (c: ColumnMetadata) => {
      const x = this.esc(c.databaseName);
      const others = end > to ? `WHEN ${x} > ${to} AND ${x} < ${end} THEN ${x} - ${size}` : `WHEN ${x} >= ${end} AND ${x} < ${from} THEN ${x} + ${size}`;
      return `${x} = CASE WHEN ${x} BETWEEN ${from} AND ${to} THEN ${x} + (${end > to ? end - to - 1 : end - from}) ${others} ELSE ${x} END`;
    };
    await em.query(`UPDATE ${this.tableSql(m)} SET ${shift(lft)}, ${shift(rgt)} WHERE ${this.esc(rgt.databaseName)} >= ${Math.min(from, end)}`);
  }

  private async assertNoLoop(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral> }, m: EntityMetadata, row: Record<string, unknown>, parent: Record<string, unknown>) {
    const joins = m.treeParentRelation!.joinColumns;
    const key = (r: Record<string, unknown>, name: (c: ColumnMetadata) => string) => JSON.stringify(joins.map((c) => String(sentBinary(r[name(c)])?.data.toString("hex") ?? r[name(c)])));
    const own = key(row, (c) => c.referencedColumn!.databaseName);
    const seen = new Set<string>();
    for (let up: Record<string, unknown> | undefined = parent; up && joins.every((c) => (up![c.databaseName] ?? null) !== null); ) {
      const at = key(up, (c) => c.databaseName);
      if (at === own) throw new StudioError(`${describeKey(this.pkOnly(m, row))} can't be placed under itself or a row below it`);
      if (seen.has(at)) return; // a loop that is there already
      seen.add(at);
      const qb = this.baseSelect(m, em.createQueryBuilder()).withDeleted();
      joins.forEach((c, i) => qb.andWhere(`${this.ref(c.referencedColumn!)} = :up${i}`, { [`up${i}`]: this.persist(c.referencedColumn!, this.coerce(c, up![c.databaseName])) }));
      up = JSON.parse(JSON.stringify(this.hydrate(m, await qb.getRawOne()) ?? null, jsonReplacer)) ?? undefined;
    }
  }

  /** The entity to insert a row as: with single-table inheritance, the one its type column names. */
  private insertedAs(m: EntityMetadata, row: Record<string, unknown>): EntityMetadata {
    const type = m.discriminatorColumn && row[m.discriminatorColumn.databaseName];
    if (type === null || type === undefined || type === "") return m;
    const as = [m, ...m.childEntityMetadatas].find((x) => x.discriminatorColumn && String(x.discriminatorValue) === String(type));
    // TypeORM would store the entity's own value without a word
    if (!as) throw new StudioError(`${m.name} has no entity for ${m.discriminatorColumn!.databaseName} "${String(type).slice(0, 100)}"`);
    return as;
  }

  private pkWhere(m: EntityMetadata, row: Record<string, unknown>): ObjectLiteral {
    if (!m.primaryColumns.length) throw new StudioError(`${m.name} has no primary key; it is read-only in Studio`);
    const pk: Record<string, unknown> = {};
    for (const c of m.primaryColumns) {
      if (!(c.databaseName in row)) throw new StudioError(`Row is missing primary key ${c.databaseName}`);
      pk[c.databaseName] = row[c.databaseName];
    }
    return this.toEntity(m, pk);
  }

  /**
   * The condition that finds a row by its primary key. TypeORM's own compares a SQL Server datetime2
   * with a datetime, which is never equal, so update() and delete() would do nothing without a word.
   */
  private keyCondition(m: EntityMetadata, row: Record<string, unknown>, ref = (c: ColumnMetadata) => this.ref(c)): [string, ObjectLiteral] {
    const params: ObjectLiteral = {};
    const moments = this.exactMoments(m, this.pkOnly(m, row), "pkmoment");
    const parts = m.primaryColumns.map((c, i) => {
      const exact = moments.find((x) => x.column === c);
      if (exact) {
        Object.assign(params, exact.params);
        return `${ref(c)} = ${exact.sql}`;
      }
      const v = this.coerce(c, row[c.databaseName]);
      const span = this.millisecond(c, v);
      params[`pk${i}`] = span ? this.edge(c, span.start) : this.persist(c, v);
      if (!span) return this.dataSource.options.type === "oracle" || this.singleFloat(c) ? this.comparison({ col: c, ref: ref(c) }, "=", `pk${i}`) : `${ref(c)} = :pk${i}`;
      params[`pk${i}end`] = this.edge(c, span.end);
      return `${ref(c)} >= :pk${i} AND ${ref(c)} < :pk${i}end`;
    });
    return [parts.join(" AND "), params];
  }

  /**
   * The start or end of a span of time, to compare with >= or <. SQLite compares dates as text, and its own
   * datetime('now'), as in a @CreateDateColumn, writes no milliseconds: "10:11:12" comes before "10:11:12.000".
   */
  private edge(c: ColumnMetadata, at: Date): unknown {
    const v = this.persist(c, at);
    return typeof v === "string" && SQLITE.test(String(this.dataSource.options.type)) ? v.replace(/\.000$/, "") : v;
  }

  /**
   * The millisecond a moment stands for, in a column that keeps finer time: 10:11:12.123456 is read as
   * 10:11:12.123, which equals no row. Undefined where the value itself can be compared.
   */
  private millisecond(c: ColumnMetadata, v: unknown): { start: Date; end: Date } | undefined {
    if (!(v instanceof Date) || Number.isNaN(v.getTime()) || c.isArray) return undefined;
    const t = String(this.dataSource.options.type);
    const { name } = columnType(c);
    const finer = SQLITE.test(t) ? name === "datetime" : /postgres|cockroach|oracle/.test(t) ? /^timestamp/.test(name) : t === "mssql" ? /^(datetime2|datetimeoffset)$/.test(name) : /mysql|mariadb/.test(t) && /^(datetime|timestamp)$/.test(name) && Number(c.precision ?? 0) > 3;
    return finer ? { start: v, end: new Date(v.getTime() + 1) } : undefined;
  }

  /** Two rows whose keys differ by less than a millisecond look the same here: neither is touched. */
  private async assertOneRow(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral> }, m: EntityMetadata, row: Record<string, unknown>) {
    if (!m.primaryColumns.some((c) => this.millisecond(c, this.coerce(c, row[c.databaseName])))) return;
    const n = await em.createQueryBuilder().from(m.target, ALIAS).withDeleted().cache(false).where(...this.keyCondition(m, row)).select("COUNT(*)", "n").setOption(NO_ORDER).getRawOne<{ n: unknown }>();
    if (Number(n?.n) > 1) throw new StudioError(`${n?.n} rows of ${m.name} have the key ${describeKey(this.pkOnly(m, row))}: they differ by less than a millisecond, which Studio can't tell apart. Use the SQL view for them.`);
  }

  private pkOnly(m: EntityMetadata, row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(m.primaryColumns.map((c) => [c.databaseName, row[c.databaseName]]));
  }

  /** A row as the grid shows it, read inside a transaction and locked against other writers where the database can. */
  private async lockedRow(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral> }, m: EntityMetadata, pkRow: Record<string, unknown>) {
    this.pkWhere(m, pkRow); // says which key is missing
    const qb = this.baseSelect(m, em.createQueryBuilder()).withDeleted();
    qb.andWhere(...this.keyCondition(m, pkRow));
    if (/postgres|cockroach|mysql|mariadb|mssql|oracle/.test(this.dataSource.options.type)) qb.setLock("pessimistic_write");
    return this.hydrate(m, await qb.getRawOne());
  }

  /**
   * Work on many rows at once, or null if it failed: then it is undone, and can be tried row by row. An error that ended
   * the whole transaction, as a deadlock does, is thrown: what came after it would be saved without what came before.
   */
  private async inOne<T>(em: EntityManager, work: () => Promise<T>): Promise<T | null> {
    const ms = this.dataSource.options.type === "mssql";
    await em.query(ms ? "SAVE TRANSACTION studio_rows" : "SAVEPOINT studio_rows");
    try {
      const done = await work();
      if (!ms) await em.query("RELEASE SAVEPOINT studio_rows");
      return done;
    } catch (e) {
      await em.query(ms ? "ROLLBACK TRANSACTION studio_rows" : "ROLLBACK TO SAVEPOINT studio_rows").catch(() => { throw e; });
      return null;
    }
  }

  /** The same change to many rows, as a bulk edit makes it, in one statement. False, and nothing is changed, if they need to go one by one. */
  private async updateAlike(em: EntityManager, m: EntityMetadata, updates: NonNullable<SaveDetails["updates"]>, locked: Map<Record<string, unknown>, Record<string, unknown>>): Promise<boolean> {
    const [c] = m.primaryColumns;
    const { changes } = updates[0];
    const names = Object.keys(changes);
    if (updates.length < 2 || !names.length || names.some((k) => m.primaryColumns.some((p) => p.databaseName === k) || m.treeParentRelation?.joinColumns.some((j) => j.databaseName === k))) return false;
    const same = JSON.stringify(changes);
    if (!updates.every((u) => locked.has(u.row) && JSON.stringify(u.changes) === same)) return false;
    return (await this.inOne(em, async () => {
      for (let i = 0; i < updates.length; i += 200) {
        const set = this.toEntity(m, changes);
        const keys = this.wholeKeys(m, set, changes);
        const exact = this.exactlySaved(m, changes, true);
        for (const e of exact) this.setValue(set, e.column, () => e.sql);
        const some = updates.slice(i, i + 200);
        const pks = some.map((u) => this.persist(c, this.coerce(c, u.row[c.databaseName])));
        const res = await em.createQueryBuilder().update(m.target).set(set).where(`${this.esc(c.databaseName)} IN (:...pks)`, { pks }).setParameters(Object.assign(keys, ...exact.map((e) => e.params))).execute();
        // MySQL doesn't count a row that had the value already. Elsewhere, one that isn't counted was left as it is by a trigger
        if (!/mysql|mariadb/.test(this.dataSource.options.type) && res.affected !== some.length) throw new Error("fewer rows than sent");
      }
      return true;
    })) ?? false; // one by one, to find the row that can't be saved
  }

  /** Many rows at once, by the objects that name them; those that need more than a plain key aren't there. */
  private async lockedRows(em: EntityManager, m: EntityMetadata, rows: Record<string, unknown>[]) {
    const out = new Map<Record<string, unknown>, Record<string, unknown>>();
    const [c] = m.primaryColumns;
    if (rows.length < 2 || m.primaryColumns.length !== 1 || !BATCHES.test(this.dataSource.options.type)) return out;
    // of one kind: SQL Server would read text keys as numbers if one of them is a number
    const kind = typeof this.coerce(c, rows[0][c.databaseName]);
    const plain = ["number", "string", "bigint"].includes(kind) ? rows.filter((r) => { const v = this.coerce(c, r[c.databaseName]); return typeof v === kind && v !== ""; }) : [];
    for (let i = 0; i < plain.length; i += 200) {
      const some = plain.slice(i, i + 200);
      const qb = this.baseSelect(m, em.createQueryBuilder()).withDeleted().andWhere(`${this.ref(c)} IN (:...pks)`, { pks: some.map((r) => this.persist(c, this.coerce(c, r[c.databaseName]))) }).setLock("pessimistic_write");
      const found = new Map((await qb.getRawMany()).map((raw) => { const row = this.hydrate(m, raw)!; return [String(row[c.databaseName]), row]; }));
      for (const r of some) { const row = found.get(String(r[c.databaseName])); if (row) out.set(r, row); }
    }
    return out;
  }

  /**
   * Fill in the parts of a new row's key that the database makes by default, like (uuid()), where it doesn't
   * say which key it made: TypeORM's save() refuses such a row, and nobody could find it afterwards.
   */
  private async makeKeys(em: EntityManager, m: EntityMetadata, row: Record<string, unknown>) {
    const { driver } = this.dataSource;
    if (!/sqlite|sqljs|mysql|mariadb/.test(this.dataSource.options.type) || driver.isReturningSqlSupported("insert")) return;
    for (const c of m.primaryColumns) {
      if ((row[c.databaseName] ?? null) !== null || c.isGenerated || c.referencedColumn || c.default === undefined || c.default === null) continue;
      const [made] = await em.query(`SELECT ${driver.normalizeDefault(c)} AS ${this.esc("made")}`).catch(() => []); // one that needs the row's other columns
      if ((made?.made ?? null) !== null) row[c.databaseName] = made.made;
    }
  }

  /** Whether the table has a row with this primary key, deleted or not. A key the database fills in is not taken. */
  private async keyTaken(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral> }, m: EntityMetadata, row: Record<string, unknown>): Promise<boolean> {
    if (!m.primaryColumns.length || m.primaryColumns.some((c) => row[c.databaseName] === null || row[c.databaseName] === undefined)) return false;
    const qb = em.createQueryBuilder().select("1", "taken").from(m.target, ALIAS).withDeleted().cache(false);
    qb.where(...this.keyCondition(m, row));
    return (await qb.getRawOne()) !== undefined;
  }

  /** Whether it is certain which new row got which key when several are inserted by one statement. */
  private tellsKeys(m: EntityMetadata, rows: Record<string, unknown>[]): boolean {
    const t = this.dataSource.options.type;
    if (!m.primaryColumns.length || !BATCHES.test(t)) return false;
    if (rows.every((r) => m.primaryColumns.every((c) => (r[c.databaseName] ?? "") !== ""))) return true;
    // the rows that INSERT … RETURNING gives are in the order they were sent; nobody promises that for SQL Server's OUTPUT
    return t === "postgres" || (/mysql|mariadb/.test(t) && this.dataSource.driver.isReturningSqlSupported("insert"));
  }

  /** A key as text that is equal for all that a database may take for one key: "é", "E" and "e ". */
  private alike(key: unknown): string {
    return (key !== null && typeof key === "object" ? JSON.stringify(key) : String(key)).normalize("NFKD").replace(/[^\p{L}\p{N}\p{P}\p{S}]/gu, "").toLowerCase();
  }

  /**
   * True when no row of a batch can meet another one: a quick look, so that a large import isn't slowed
   * by one query per row. False only means that each row has to be checked.
   */
  private async keysFree(em: { createQueryBuilder(): SelectQueryBuilder<ObjectLiteral> }, m: EntityMetadata, rows: Record<string, unknown>[]): Promise<boolean> {
    if (m.primaryColumns.length !== 1) return false;
    const [c] = m.primaryColumns;
    if (this.millisecond(c, new Date(0))) return false;
    const keys = rows.map((r) => r[c.databaseName]).filter((v) => v !== null && v !== undefined && (v !== "" || columnType(c).group === "string")).map((v) => this.coerce(c, v));
    const alike = new Set(keys.map((k) => this.alike(k)));
    if (alike.size < keys.length) return false;
    for (let i = 0; i < keys.length; i += 500) {
      const pks = keys.slice(i, i + 500).map((k) => this.persist(c, k));
      const qb = em.createQueryBuilder().select("1", "taken").from(m.target, ALIAS).withDeleted().cache(false).where(`${this.ref(c)} IN (:...pks)`, { pks }).limit(1);
      if ((await qb.getRawOne()) !== undefined) return false;
    }
    return true;
  }

  /**
   * The rows just written, as they are now, in the order of `keys`. Read within the transaction that wrote
   * them: on its connection, so that the application doesn't have to wait for one, and before it is over, so
   * that a save never fails after it was stored.
   */
  private async readBack(em: EntityManager, m: EntityMetadata, keys: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    const read = () => this.baseSelect(m).withDeleted().setQueryRunner(em.queryRunner!);
    const found = new Map<string, Record<string, unknown>>();
    const [c] = m.primaryColumns;
    const text = (row: Record<string, unknown>) => String(row[c.databaseName]);
    if (m.primaryColumns.length === 1 && keys.length > 1) {
      // several at once where a key has one spelling; the others are read by themselves below
      const plain = keys.map((k) => this.coerce(c, k[c.databaseName])).filter((v) => typeof v === "number" || typeof v === "string" || typeof v === "bigint");
      for (let i = 0; i < plain.length; i += 500) {
        const qb = read().andWhere(`${this.ref(c)} IN (:...pks)`, { pks: plain.slice(i, i + 500).map((v) => this.persist(c, v)) });
        for (const raw of await qb.getRawMany()) {
          const row = this.hydrate(m, raw);
          found.set(text(row), row);
        }
      }
    }
    const out: Record<string, unknown>[] = [];
    for (const k of keys) out.push(found.get(text(k)) ?? this.hydrate(m, await read().andWhere(...this.keyCondition(m, k)).getRawOne()));
    return out;
  }

  private assertWritable(m: EntityMetadata) {
    if (m.tableType === "view") throw new StudioError(`${m.name} is a view and cannot be modified`);
  }

  async insert(table: string, rows: Record<string, unknown>[], existing?: "update") {
    return { rows: (await this.save(table, { rows, existing })).inserted };
  }

  /** New rows, edits and deletions in one transaction: all of them are stored, or none. */
  async save(table: string, { existing, asLoaded, largeOver, ...given }: SaveDetails) {
    const rows = given.rows ?? [], updates = given.updates ?? [], deletes = given.deletes ?? [];
    const m = this.meta(table);
    this.assertWritable(m);
    assertSaved(m.columns, rows, "insert");
    assertSaved(m.columns, updates.map((u) => u.changes), "update");
    const changes = updates.map((u) => u.changes);
    this.refuseLarge(m, [...rows, ...changes]);
    return namingRow(async (busy) => {
      this.assertFits(m, rows, "rows", busy);
      this.assertFits(m, changes, "updates", busy);
      const done = await this.transaction(async (em) => ({
        inserted: rows.length ? await this.assertKept(em, m, rows, await this.insertRows(em, m, rows, busy, existing), "rows", busy) : [],
        former: updates.length ? await this.formerValues(em, m, updates) : undefined,
        updated: updates.length ? await this.assertKept(em, m, changes, await this.updateRows(em, m, updates, busy), "updates", busy) : [],
        affected: deletes.length ? await this.deleteRows(em, m, deletes, asLoaded === true) : 0,
      }));
      if (!done.former) delete done.former;
      const over = Math.floor(Number(largeOver)) || 0;
      if (over > 0) for (const c of this.files(m)) for (const row of [...done.inserted, ...done.updated]) {
        const v = row?.[c.databaseName];
        if (v instanceof Uint8Array && v.byteLength > over) row[c.databaseName] = { $studioLarge: v.byteLength };
      }
      return done;
    });
  }

  /**
   * MySQL, MariaDB and SQL Server store 1.5 in a column for whole numbers as 2 or 1 without a word. For text that is
   * too long, SQL Server's driver sends what the server answers with "The incoming tabular data stream (TDS) … is incorrect".
   */
  private assertFits(m: EntityMetadata, rows: Record<string, unknown>[], sent: SentRow["in"], busy: { at?: SentRow }) {
    const { type } = this.dataSource.options;
    if (!rows.length || !/mysql|mariadb|mssql/.test(type)) return;
    const columns = m.columns.filter((c) => !c.transformer).map((c) => ({
      name: c.databaseName,
      whole: /^((tiny|small|medium|big)?int|integer)$/.test(this.dataSource.driver.normalizeType(c)),
      most: type === "mssql" && /^n?(var)?char$/.test(this.dataSource.driver.normalizeType(c)) ? Number(c.length || NaN) : NaN, // NaN for MAX too
    }));
    rows.forEach((row, index) => {
      busy.at = { in: sent, index };
      for (const { name, whole, most } of columns) {
        const v = row[name];
        if (typeof v !== "number" && typeof v !== "string") continue;
        if (whole && !Number.isInteger(Number(v)) && Number.isFinite(Number(v))) throw new StudioError(`"${v}" is not a whole number (${name})`);
        if (most > 0 && typeof v === "string" && v.length > most) throw new StudioError(`${v.length} characters are too many for ${name}, which takes ${most}`);
      }
    });
    busy.at = undefined;
  }

  /** Refuse what the database stores as something else without a word: see assertNotClipped() for MySQL. */
  private async assertKept(em: EntityManager, m: EntityMetadata, sent: Record<string, unknown>[], stored: Record<string, unknown>[], from: SentRow["in"], busy: { at?: SentRow }) {
    if (/mysql|mariadb/.test(this.dataSource.options.type)) await this.assertNotClipped(em, m, sent, stored, from, busy);
    if (this.dataSource.options.type !== "mssql") return stored;
    // SQL Server stores "?" for characters that aren't in the code page of a varchar column
    for (const c of m.columns) {
      if (c.transformer || !/^((var)?char|text)$/.test(columnType(c).name)) continue;
      sent.forEach((row, i) => {
        const v = row[c.databaseName];
        if (typeof v !== "string" || !/[^\x00-\x7f]/.test(v)) return;
        const now = stored[i]?.[c.databaseName];
        // a row that isn't found again has such a character in its key
        const lost = typeof now !== "string" ? (c.isPrimary && !stored[i] ? v.search(/[^\x00-\x7f]/) : -1) : Array.from({ length: v.length }, (_, k) => k).find((k) => v.charCodeAt(k) > 127 && now[k] === "?") ?? -1;
        if (lost < 0) return;
        busy.at = { in: from, index: i };
        throw new StudioError(`"${String.fromCodePoint(v.codePointAt(lost)!)}" can't be stored in ${c.databaseName}: its type, ${columnType(c).name}, has only the characters of one code page. An n${columnType(c).name} column has all.`);
      });
    }
    return stored;
  }

  /** A server that isn't in strict mode cuts text to the column's length, makes 300 a 127 in a TINYINT, and a value that an enum doesn't have empty. */
  private async assertNotClipped(em: EntityManager, m: EntityMetadata, sent: Record<string, unknown>[], stored: Record<string, unknown>[], from: SentRow["in"], busy: { at?: SentRow }) {
    let lax: boolean | undefined;
    for (const c of m.columns.filter((x) => !x.transformer)) {
      for (const [index, row] of sent.entries()) {
        const v = row[c.databaseName];
        const now = stored[index]?.[c.databaseName];
        if (v === undefined || v === null || !clipped(columnType(c), Number(c.scale ?? 0), v, now, c.isPrimary && !stored[index])) continue;
        // in strict mode the server refuses these itself: then a trigger or a listener of the application changed it
        lax ??= !/STRICT_(ALL|TRANS)_TABLES/.test(String(((await em.query("SELECT @@SESSION.sql_mode AS mode")) as { mode: string }[])[0]?.mode));
        if (!lax) return;
        busy.at = { in: from, index };
        const text = String(v), kept = now === undefined ? "something else" : `"${String(now).slice(0, 60)}"`;
        throw new StudioError(`"${text.length > 60 ? text.slice(0, 60) + "…" : text}" doesn't fit in ${c.databaseName}: this server, which is not in strict mode, stores ${kept}`);
      }
    }
  }

  /**
   * A transaction in which TypeORM reads the tables themselves. With its cache always on, its save() would
   * compare a row with what the cache has of it, and leave out a change that is one no more.
   */
  private transaction<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    const ds = this.dataSource;
    const { cache } = ds.options;
    if (typeof cache !== "object" || !cache.alwaysEnabled) return ds.transaction(work);
    return ds.transaction(async (em) => {
      const runner = em.queryRunner as { manager: EntityManager } & NonNullable<EntityManager["queryRunner"]>;
      const uncached = (Object.create(ds, { queryResultCache: { value: undefined } }) as DataSource).createEntityManager(runner);
      runner.manager = uncached; // what save() and the tree tables use; SQLite has one runner for all
      try {
        return await work(uncached);
      } finally {
        runner.manager = em;
      }
    });
  }

  private async insertRows(em: EntityManager, m: EntityMetadata, rows: Record<string, unknown>[], busy: { at?: SentRow }, existing?: "update") {
    const out: Record<string, unknown>[] = [];
    const taken: Record<string, unknown>[] = [];
    await this.assertGeometry(em, m, rows);
    const check = existing !== "update" && !(await this.keysFree(em, m, rows));
    // Rows that need nothing of their own go together: each statement is a way to the database and back
    // A key that an import has twice: the second row changes the first
    const twice = () => new Set(rows.map((r) => this.alike(m.primaryColumns.map((c) => r[c.databaseName])))).size < rows.length;
    const together = !check && rows.length > 1 && !m.treeType && this.tellsKeys(m, rows) && !(existing === "update" && twice());
    const keyOf = (row: Record<string, unknown>, saved: ObjectLiteral) =>
      Object.fromEntries(m.primaryColumns.map((c) => [c.databaseName, this.otherClock(c) && c.databaseName in row ? row[c.databaseName] : c.getEntityValue(saved)]));
    let batch: { index: number; row: Record<string, unknown>; entity: ObjectLiteral }[] = [];
    const flush = async () => {
      const sent = batch;
      batch = [];
      const repo = em.getRepository(m.target);
      if (sent.length > 1) {
        const keys = await this.inOne(em, async () => {
          const saved = await repo.save(sent.map((b) => repo.create(b.entity)));
          const all = sent.map((b, i) => keyOf(b.row, saved[i]));
          // a trigger that leaves a row out leaves the last ones without a key
          if (all.some((k) => Object.values(k).some((v) => v === null || v === undefined))) throw new Error("fewer rows than sent");
          return all;
        });
        if (keys) return void out.push(...keys);
        // one by one, to find the row that can't be saved
      }
      for (const b of sent) {
        busy.at = { in: "rows", index: b.index };
        out.push(keyOf(b.row, await repo.save(repo.create(b.entity))));
      }
    };
    try {
      for (const [index, given] of rows.entries()) {
        busy.at = { in: "rows", index };
        const as = this.insertedAs(m, given);
        const repo = em.getRepository(as.target);
        // the other types' columns are empty for this one
        const row = as === m ? given : Object.fromEntries(Object.entries(given).filter(([k, v]) => {
          if (as.columns.some((c) => c.databaseName === k)) return true;
          if (v !== null && v !== undefined && v !== "") throw new StudioError(`${k} is not a column of ${as.name}`);
          return false;
        }));
        // "" means "empty string" for text columns (as in Prisma Studio) and "not set" for everything else
        const clean = Object.fromEntries(
          Object.entries(row).filter(([k, v]) => v !== undefined && (v !== "" || columnType(this.column(m, k)).group === "string")),
        );
        await this.makeKeys(em, as, clean);
        // also finds a key given twice in `rows`
        if (check && (await this.keyTaken(em, m, clean))) {
          taken.push(this.pkOnly(m, clean));
          continue;
        }
        const entity = this.toEntity(as, clean, true);
        const exact = this.exactlySaved(as, clean);
        const rounded = exact.some((e) => e.column.isPrimary) || m.primaryColumns.some((c) => (this.exactDecimal(c) || this.bigInteger(c) || (SQLITE.test(String(this.dataSource.options.type)) && columnType(c).group === "numeric")) && !fitsNumber(String(clean[c.databaseName])));
        const misread = as.columns.some((c) => c.databaseName in clean && ((c.isPrimary && this.millisecond(c, new Date(0)) !== undefined) || (columnType(c).name === "date" && (c.utc || this.driverOffset() !== null)) || (columnType(c).name === "time" && this.dataSource.options.type === "mssql")
          || this.spatial(c) !== undefined || (c.type === Number && !c.isPrimary && SQLITE.test(String(this.dataSource.options.type))))); // 19.99 read as 19: see hydrated()
        if (existing === "update" && (rounded || misread) && (await this.keyTaken(em, m, clean))) {
          // save() would look for the rounded key, or compare with another day than the row has, or leave out a time's fraction
          const key = this.pkOnly(m, clean);
          await this.updateRows(em, m, [{ row: key, changes: Object.fromEntries(Object.entries(clean).filter(([k]) => !(k in key))) }], {});
          out.push(key);
          continue;
        }
        const params: ObjectLiteral = Object.assign({}, ...exact.map((e) => e.params));
        const junction = m.tableType === "junction";
        if (together && as === m && !junction && !exact.length && !(existing === "update" && (rounded || misread))) {
          const columns = Object.keys(clean).sort().join();
          if (batch.length && (batch.length >= Math.min(100, Math.floor(2000 / m.columns.length)) || Object.keys(batch[0].row).sort().join() !== columns)) await flush();
          batch.push({ index, row: clean, entity });
          continue;
        }
        await flush();
        busy.at = { in: "rows", index };
        for (const e of exact) this.setValue(entity, e.column, junction ? () => e.sql : e.near);
        // A many-to-many junction's columns are virtual relation columns, which repo.create()
        // drops, so the row would be inserted as NULLs; insert its values as they are.
        const saved = junction ? (await em.createQueryBuilder().insert().into(m.target).values(entity).setParameters(params).execute(), entity) : await repo.save(repo.create(entity));
        const pkRow: Record<string, unknown> = keyOf(clean, saved);
        // by table name, so that this isn't one more version of the row
        if (exact.length && !junction) {
          // the row as it was just written, and no other of the same millisecond
          const written = m.primaryColumns.some((c) => this.millisecond(c, new Date(0))) && m.primaryColumns.every((c) => c.databaseName in clean);
          const by: [string, ObjectLiteral] | undefined = written
            ? [m.primaryColumns.map((c, i) => `${this.esc(c.databaseName)} = :own${i}`).join(" AND "), Object.fromEntries(m.primaryColumns.map((c, i) => [`own${i}`, this.persist(c, this.coerce(c, pkRow[c.databaseName]))]))]
            : undefined;
          if (!written) await this.assertOneRow(em, m, pkRow);
          await this.writeColumns(em, m, pkRow, exact.map((e) => ({ column: e.column, sql: e.sql })), params, by);
        }
        for (const { column: c } of exact) if (c.isPrimary) pkRow[c.databaseName] = clean[c.databaseName];
        out.push(pkRow);
      }
    } catch (e) {
      // a row that is refused before it is sent: one of those that still wait may be wrong too, and comes first
      const { at } = busy;
      if (e instanceof StudioError) await flush();
      busy.at = at;
      throw e;
    }
    await flush();
    busy.at = undefined;
    if (taken.length) throw new RowExists(m.name, taken);
    return this.readBack(em, m, out);
  }

  /**
   * Save edits in one transaction. With `original` (the values the changed columns had when the
   * client loaded the row), each row is first read again, locked where the database can, and the
   * save is refused with an EditConflict if any of those columns changed since: nothing is saved.
   */
  async update(table: string, updates: { row: Record<string, unknown>; changes: Record<string, unknown>; original?: Record<string, unknown> }[]) {
    return { rows: (await this.save(table, { updates })).updated };
  }

  private async updateRows(em: EntityManager, m: EntityMetadata, updates: NonNullable<SaveDetails["updates"]>, busy: { at?: SentRow }) {
    const repo = em.getRepository(m.target);
    const conflicts: string[] = [];
    await this.assertGeometry(em, m, updates.map((u) => u.changes));
    const compared = updates.filter((u) => u.original && typeof u.original === "object" && Object.keys(u.changes).length);
    const locked = await this.lockedRows(em, m, compared.map((u) => u.row));
    for (const u of compared) {
      const now = locked.get(u.row) ?? (await this.lockedRow(em, m, u.row));
      if (!now) throw new StudioError(`Row no longer exists in ${m.name}`);
      const changed = Object.keys(u.changes).filter((k) => k in u.original! && !sameSentValue(now[k], u.original![k]));
      if (changed.length) conflicts.push(`${describeKey(this.pkOnly(m, u.row))} (${changed.join(", ")})`);
    }
    if (conflicts.length) {
      throw new EditConflict(
        `Not saved: ${conflicts.length === 1 ? "a row" : `${conflicts.length} rows`} of ${m.name} changed since you loaded ${conflicts.length === 1 ? "it" : "them"}: ${conflicts.join("; ")}.`,
      );
    }
    const done = await this.updateAlike(em, m, updates, locked);
    for (const [index, u] of done ? [] : updates.entries()) {
      busy.at = { in: "updates", index };
      if (!Object.keys(u.changes).length) continue;
      this.pkWhere(m, u.row); // says which key is missing
      await this.assertOneRow(em, m, u.row);
      let place: (() => Promise<void>) | undefined;
      const joins = m.treeParentRelation?.joinColumns.filter((c) => c.databaseName in u.changes) ?? [];
      if (joins.length) {
        // update() writes the parent's key alone; the row, and those below it, also have a place in the
        // closure table, path or nested set that TypeORM's tree queries read
        if (m.primaryColumns.some((c) => c.databaseName in u.changes)) throw new StudioError("Change the key and the parent of a row in two saves");
        const now = await this.lockedRow(em, m, u.row);
        if (!now) throw new StudioError(`Row no longer exists in ${m.name}`);
        await this.assertNoLoop(em, m, now, { ...now, ...u.changes });
        const root = joins.some((c) => (this.coerce(c, u.changes[c.databaseName]) ?? null) === null);
        if (m.materializedPathColumn) place = () => this.writePaths(em, m, u.row);
        else if (m.nestedSetLeftColumn && !root) place = () => this.moveInNestedSet(em, m, now);
        else {
          await repo.save(repo.create(this.toEntity(m, { ...this.pkOnly(m, u.row), ...u.changes })));
          continue;
        }
      }
      const set = this.toEntity(m, u.changes);
      // the parent's key as a column of its own is enough: together they would set it twice
      if (place && joins.every((c) => !c.isVirtual)) delete set[m.treeParentRelation!.propertyName];
      const keys = this.wholeKeys(m, set, u.changes);
      const exact = this.exactlySaved(m, u.changes, true);
      for (const e of exact) this.setValue(set, e.column, () => e.sql);
      const res = await em.createQueryBuilder().update(m.target).set(set).setParameters(Object.assign(keys, ...exact.map((e) => e.params))).where(...this.keyCondition(m, u.row, (c) => this.esc(c.databaseName))).execute();
      // MySQL reports 0 affected rows for no-op updates, so confirm before failing.
      if (res.affected === 0) {
        const now = await this.lockedRow(em, m, u.row);
        if (!now) throw new StudioError(`Row no longer exists in ${m.name}`);
        // PostgreSQL and SQLite count a row that is written as it was, so here a trigger or a rule took the change away.
        // A view with an INSTEAD OF trigger counts none either, but has the new values
        const t = String(this.dataSource.options.type);
        if ((t === "postgres" || SQLITE.test(t)) && u.original && Object.keys(u.changes).every((k) => k in u.original! && sameSentValue(now[k], u.original![k]) && !sameSentValue(now[k], u.changes[k]))) {
          throw new StudioError(`Not saved: the database left ${describeKey(this.pkOnly(m, u.row))} of ${m.name} as it is, without an error. A trigger or a rule on the table refuses the change.`);
        }
      }
      await place?.();
    }
    busy.at = undefined;
    const keys = updates.map((u) => {
      // primary key may itself have been edited
      const pk: Record<string, unknown> = {};
      for (const c of m.primaryColumns) pk[c.databaseName] = c.databaseName in u.changes ? u.changes[c.databaseName] : u.row[c.databaseName];
      return pk;
    });
    return this.readBack(em, m, keys);
  }

  async delete(table: string, rows: Record<string, unknown>[], asLoaded = false) {
    return { affected: (await this.save(table, { deletes: rows, asLoaded })).affected };
  }

  private async deleteRows(em: EntityManager, m: EntityMetadata, rows: Record<string, unknown>[], asLoaded: boolean) {
    let affected = 0;
    const conflicts: string[] = [];
    for (const row of asLoaded ? rows : []) {
      const changed = changedColumns(await this.lockedRow(em, m, row), row);
      if (changed) conflicts.push(`${describeKey(this.pkOnly(m, row))}${changed}`);
    }
    if (conflicts.length) throw notDeleted(m.name, conflicts);
    const [c] = m.primaryColumns;
    const key = (row: Record<string, unknown>) => this.coerce(c, row[c.databaseName]);
    // together where a key is a plain one: each statement is a way to the database and back
    if (rows.length > 1 && BATCHES.test(this.dataSource.options.type) && m.primaryColumns.length === 1 && !this.millisecond(c, new Date(0)) && !this.singleFloat(c) && ["number", "string"].includes(typeof key(rows[0])) && rows.every((r) => typeof key(r) === typeof key(rows[0]) && key(r) !== "")) {
      for (let i = 0; i < rows.length; i += 200) {
        const res = await em.createQueryBuilder().delete().from(m.target).where(`${this.esc(c.databaseName)} IN (:...pks)`, { pks: rows.slice(i, i + 200).map((r) => this.persist(c, key(r))) }).execute();
        affected += res.affected ?? 0;
      }
      return affected;
    }
    for (const row of rows) {
      this.pkWhere(m, row); // says which key is missing
      await this.assertOneRow(em, m, row);
      const res = await em.createQueryBuilder().delete().from(m.target).where(...this.keyCondition(m, row, (c) => this.esc(c.databaseName))).execute();
      affected += res.affected ?? 0;
    }
    return affected;
  }

  /**
   * INSERT statements that recreate the given rows (found by primary key), with the values
   * written as literals of this database's dialect, ready to paste into a script.
   */
  async rowsSql(table: string, rows: Record<string, unknown>[]): Promise<{ sql: string; rows: number }> {
    const m = this.meta(table);
    if (rows.length > 1000) throw new StudioError("Copy at most 1000 rows as SQL at a time");
    // Computed columns can't be written, and property-only columns aren't in the table.
    const cols = m.columns.filter((c) => !c.generatedType && !c.isVirtualProperty && !isRowVersion(typeName(c), this.dataSource.options.type));
    const target = this.tableSql(m);
    // PostgreSQL refuses a value for an identity column that is always generated unless told so
    const always = this.dataSource.options.type === "postgres" && cols.some((c) => c.generatedIdentity === "ALWAYS");
    const head = `INSERT INTO ${target} (${cols.map((c) => this.esc(c.databaseName)).join(", ")})${always ? " OVERRIDING SYSTEM VALUE" : ""} VALUES`;
    if (!m.primaryColumns.length) throw new StudioError(`${m.name} has no primary key`);
    for (const row of rows) for (const c of m.primaryColumns) if (!(c.databaseName in row)) throw new StudioError(`Row is missing primary key ${c.databaseName}`);
    const keyOf = (r: Record<string, unknown>) => JSON.stringify(m.primaryColumns.map((c) => { const v = r[c.databaseName]; return v instanceof Date ? v.toISOString() : String((v instanceof Uint8Array ? Buffer.from(v) : sentBinary(v)?.data)?.toString("hex") ?? (typeof v === "object" && v !== null ? JSON.stringify(v, jsonReplacer).replace(/^"|"$/g, "") : v)); }));
    // One query for a single-column key; a composite key, or one with a moment or a FLOAT in it, reads row by row.
    const single = m.primaryColumns.length === 1 && columnType(m.primaryColumns[0]).group !== "datetime" && !this.singleFloat(m.primaryColumns[0]);
    const found = new Map<string, Record<string, unknown>>();
    const batches = single ? [rows] : rows.map((r) => [r]);
    for (const batch of batches) {
      if (!batch.length) continue;
      const qb = this.baseSelect(m, undefined, (c, ref) => this.exactText(c, ref, single)).withDeleted();
      if (single) {
        const c = m.primaryColumns[0];
        qb.where(`${this.ref(c)} IN (:...pks)`, { pks: batch.map((r) => this.persist(c, this.coerce(c, r[c.databaseName]))) });
      } else {
        await this.assertOneRow(this.dataSource, m, batch[0]);
        qb.where(...this.keyCondition(m, batch[0]));
      }
      const got = await this.primary((r) => qb.setQueryRunner(r).getRawMany());
      if (single) for (const raw of got) found.set(keyOf(this.hydrate(m, raw)), raw);
      else if (got[0]) found.set(keyOf(batch[0]), got[0]);
    }
    const lines = rows.map((row) => {
      const raw = found.get(keyOf(row));
      if (!raw) throw new StudioError(`Row no longer exists in ${m.name}`);
      return `${head} (${cols.map((c) => this.literal(raw[c.databaseName], c)).join(", ")});`;
    });
    // SQL Server refuses explicit values for an identity column unless asked.
    if (this.dataSource.options.type === "mssql" && cols.some((c) => c.generationStrategy === "increment")) {
      lines.unshift(`SET IDENTITY_INSERT ${target} ON;`);
      lines.push(`SET IDENTITY_INSERT ${target} OFF;`);
    }
    return { sql: lines.join("\n"), rows: rows.length };
  }

  /**
   * A column read as the database's own text where the driver would change the value: JSON (parsed,
   * so 3.10 becomes 3.1 and a JSON string loses its quotes) and SQL Server's decimals (read as
   * JavaScript numbers, which hold about 15 digits). Key columns stay as they are: rows are matched by them.
   */
  private exactText(c: ColumnMetadata, ref: string, readsKey = true): string {
    const spatial = this.spatial(c);
    if (spatial === "geojson") return ref; // PostGIS gives and takes its own hexadecimal form, SRID included
    if (spatial) return `CASE WHEN ${ref} IS NULL THEN NULL ELSE CONCAT(${this.dataSource.options.type === "mssql" ? `${ref}.STSrid` : `ST_SRID(${ref})`}, ';', ${this.readAs(c, ref)}) END`;
    if (this.nativeArray(c)) return this.readAs(c, ref);
    if (this.mysqlDate(c)) return this.textCast(ref);
    if ((c.isPrimary && readsKey) || c.isArray) return this.exactInteger(c, ref);
    const t = String(this.dataSource.options.type);
    const { name, group } = columnType(c);
    // a moment as the database has it, with its microseconds
    if (group === "datetime" && name !== "date") {
      if (/postgres|cockroach|mysql|mariadb/.test(t)) return this.textCast(ref);
      if (t === "mssql" && /^(datetime2|datetimeoffset)$/.test(name)) return `CONVERT(VARCHAR(40), ${ref}, 126)`;
      if (t === "oracle") return `TO_CHAR(${/local/.test(name) ? `CAST(${ref} AS TIMESTAMP(9) WITH TIME ZONE)` : ref}, 'YYYY-MM-DD HH24:MI:SS.FF9${/zone/.test(name) ? " TZH:TZM" : ""}')`;
    }
    if (/^jsonb?$/.test(name) && /postgres|cockroach|mysql|mariadb/.test(t)) return this.textCast(ref);
    if (t === "mssql" && name === "time") return this.readAs(c, ref);
    if (t === "oracle" && name === "date") return `TO_CHAR(${ref}, 'YYYY-MM-DD HH24:MI:SS')`;
    if (t === "oracle" && name === "json") return `JSON_SERIALIZE(${ref} RETURNING CLOB)`;
    if ((t === "mssql" && DECIMAL.test(name)) || (t !== "mssql" && this.exactDecimal(c))) return this.decimalText(c, ref);
    return this.exactInteger(c, ref);
  }

  /**
   * SQLite's drivers read an integer as a JavaScript number, which rounds beyond 2^53. Such a one is
   * read as text, as the other databases do with a bigint; any number column of SQLite can hold it.
   */
  private exactInteger(c: ColumnMetadata, ref: string): string {
    if (this.bigInteger(c)) return this.textCast(ref);
    if (!SQLITE.test(String(this.dataSource.options.type))) return ref;
    if (columnType(c).group !== "numeric" || (c.transformer && !/^(bigint|int8|unsigned big int)$/.test(columnType(c).name))) return ref; // a transformer expects a number
    return `CASE WHEN typeof(${ref}) = 'integer' AND ${ref} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${ref} AS TEXT) ELSE ${ref} END`;
  }

  /** The same for Oracle: its literals hold 4000 bytes, and are read in the session's own formats unless they say what they are. */
  private oracleLiteral(v: unknown, c: ColumnMetadata): string {
    const { name, group } = columnType(c);
    if (typeof v === "boolean") return v ? "1" : "0";
    if (typeof v === "number" || typeof v === "bigint") return String(v);
    if (typeof v === "string" && group === "numeric" && v.trim() !== "" && Number.isFinite(Number(v))) return v;
    if (v instanceof Uint8Array) {
      const hex = Buffer.from(v).toString("hex");
      return `HEXTORAW('${hex}')`;
    }
    if (group === "datetime") {
      const text = v instanceof Date ? v.toISOString().replace("T", " ").replace("Z", " +00:00") : String(v); // see exactText
      return name === "date" && !(v instanceof Date) ? `TO_DATE('${text}', 'YYYY-MM-DD HH24:MI:SS')` : `TIMESTAMP '${text}'`;
    }
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    const n = /^n/.test(name) ? "N" : "";
    const quote = (x: string) => `${n}'${x.replace(/'/g, "''")}'`;
    if (s.length <= 1000) return quote(s);
    // by code points, so no character is cut in two
    const all = [...s];
    return Array.from({ length: Math.ceil(all.length / 1000) }, (_, i) => `TO_${n}CLOB(${quote(all.slice(i * 1000, (i + 1) * 1000).join(""))})`).join(" || ");
  }

  /** A value as it came from the driver, written as a SQL literal. */
  private literal(v: unknown, c: ColumnMetadata): string {
    const t = String(this.dataSource.options.type);
    const pg = /postgres|cockroach/.test(t);
    const my = /mysql|mariadb/.test(t);
    const ms = t === "mssql";
    const str = (s: string) => {
      let q = s.replace(/'/g, "''");
      if (my) q = q.replace(/\\/g, "\\\\");
      return `${ms ? "N" : ""}'${q}'`;
    };
    if (v === null || v === undefined) return "NULL";
    if (t === "oracle") return this.oracleLiteral(v, c);
    if (this.spatial(c) === "wkt") {
      const [srid, wkt] = String(v).split(/;(.*)/s); // see exactText
      return ms ? `${columnType(c).name}::STGeomFromText(${str(wkt)}, ${srid})` : `ST_GeomFromText(${str(wkt)}${srid === "0" ? "" : `, ${srid}`})`;
    }
    if (ms && typeof v === "string" && columnType(c).name === "time") return str(shortTime(v));
    if (typeof v === "boolean") return pg ? (v ? "TRUE" : "FALSE") : v ? "1" : "0";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : str(String(v));
    if (typeof v === "bigint") return String(v);
    // bytes would be read as text by MariaDB
    if (my && v instanceof Uint8Array && columnType(c).name === "bit") return String(BigInt(`0x${Buffer.from(v).toString("hex") || "0"}`));
    if (v instanceof Uint8Array) {
      const hex = Buffer.from(v).toString("hex");
      return pg ? `'\\x${hex}'::bytea` : ms ? `0x${hex}` : `X'${hex}'`;
    }
    if (v instanceof Date) {
      if (Number.isNaN(v.getTime())) return "NULL";
      // Zoned types take an instant; the others are read and written as local wall-clock time.
      if (/tz|zone|offset/i.test(String(c.type))) return str(v.toISOString());
      const at = this.wallClock(v);
      return str(String(c.type) === "date" ? at.slice(0, 10) : at);
    }
    if (Array.isArray(v) && pg && c.isArray) {
      const items = v.map((x) => (x === null ? "NULL" : this.literal(x, c)));
      return items.length ? `ARRAY[${items.join(", ")}]` : "'{}'";
    }
    if (typeof (v as { toPostgres?: unknown }).toPostgres === "function") return str(String(intervalText(v)));
    if (typeof v === "object" && /^(point|circle)$/.test(columnType(c).name)) return str(String(shapeText(v)));
    if (typeof v === "object") return str(JSON.stringify(v));
    return str(String(v));
  }

  /* ---------- raw SQL console ---------- */

  /**
   * Run SQL from the SQL view. A script runs statement by statement on one connection, so session
   * state (SET, variables, temporary tables) carries over, and every statement's result comes back.
   * SQL Server runs it as one batch, whose variables span its statements, and returns every result
   * set. A transaction the script leaves open is rolled back, so the connection goes back to the
   * pool clean. A single statement that fails throws; in a script, the results so far come back
   * with the failed statement's `error`, and nothing after it runs.
   * With `params`, `:name` placeholders are bound by the driver (see bindNamedParameters).
   * Aborting `signal` cancels the statement that is running, as if it had failed, on databases that can (see canStop).
   */
  async raw(sql: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<RawResult> {
    const started = Date.now();
    const t = this.dataSource.options.type;
    // a missing value is reported before anything runs, not halfway through a script
    if (params) bindNamedParameters(sql, params, t);
    if (t === "mssql") return this.mssqlRaw(sql, params, signal);
    // A MySQL routine's body holds statements of its own: without DELIMITER lines, such text goes as written.
    const parts = /mysql|mariadb/.test(t) && !hasDelimiter(sql) && definesRoutine(sql, t) ? [] : splitStatements(sql, t).filter((s) => hasCode(s.text, t));
    const statements = parts.length ? parts : [{ text: sql, from: 0, to: sql.length, leading: 0 }];
    const runner = this.dataSource.createQueryRunner();
    const budget = new Budget(2); // `rows` and `results`
    const results: RawStatementResult[] = [];
    let note: string | null = null;
    let close: (() => Promise<unknown>) | undefined;
    try {
      if (t === "oracle") close = await oracleSession(this.dataSource, runner);
      await runner.connect();
      const cancel = signal ? await canceller(this.dataSource, runner) : null;
      for (const s of statements) {
        const t0 = Date.now();
        const base = { statement: s.text.trim(), from: s.from + s.leading, to: s.to };
        try {
          const [text, values] = params ? bindNamedParameters(s.text, params, t) : [s.text, []];
          if (signal?.aborted) throw signal.reason;
          const done = whenStopped(signal, () => cancel?.(text));
          const sets = await runReadingColumns(this.dataSource, runner, text, values, budget).finally(done);
          const durationMs = Date.now() - t0;
          // a MySQL procedure can answer with several results
          for (const r of sets) results.push({ ...base, ...r, durationMs, error: null });
        } catch (e) {
          if (statements.length === 1) throw signal?.aborted ? signal.reason : new StudioError(databaseMessage(e), sql);
          results.push({ ...base, columns: [], rows: [], rowCount: 0, durationMs: Date.now() - t0, error: signal?.aborted ? signal.reason.message : databaseMessage(e) });
          break;
        }
      }
    } finally {
      note = await this.endOpenTransaction(runner, sql).catch(() => null);
      await endSession(this.dataSource, runner);
      await runner.release().catch(() => undefined);
      await close?.();
    }
    const last = results[results.length - 1];
    const failed = results.find((r) => r.error);
    return {
      columns: last.columns,
      rows: last.rows,
      rowCount: last.rowCount,
      truncated: last.truncated,
      durationMs: Date.now() - started,
      results,
      error: failed ? failed.error : null,
      note,
    };
  }

  /**
   * SQL Server: the script's batches (`GO` lines end them), each with every result set. TypeORM's
   * query() returns only the first, and its pool may give each batch another connection.
   */
  private async mssqlRaw(sql: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<RawResult> {
    const started = Date.now();
    const found = splitBatches(sql);
    const batches = found.length ? found : [{ text: sql, from: 0, to: sql.length, leading: 0, times: 1 }];
    const runs = batches.reduce((n, b) => n + b.times, 0);
    if (runs > MAX_BATCH_RUNS) throw new StudioError(`This script runs ${runs} batches, counting GO with a number. Studio runs at most ${MAX_BATCH_RUNS}.`);
    if (!runs) throw new StudioError("Nothing to run: every batch ends with GO 0");
    const session = await mssqlSession<{ recordsets?: MssqlRecordset[]; rowsAffected?: number[] }>(this.dataSource);
    const budget = new Budget(2); // `rows` and `results`
    const results: RawStatementResult[] = [];
    let note: string | null = null;
    try {
      for (const b of batches.flatMap((x) => Array.from({ length: x.times }, () => x))) {
        // one batch is the script: its results aren't of one statement
        const base = runs === 1 ? { statement: null, from: null, to: null } : { statement: b.text, from: b.from + b.leading, to: b.to };
        const t0 = Date.now();
        try {
          const request = session.request();
          request.arrayRowMode = true; // rows by position: two columns can have one name
          const [text, values] = params ? bindNamedParameters(b.text, params, "mssql") : [b.text, []];
          values.forEach((v, i) => request.input(String(i), v)); // @0, @1, …
          if (signal?.aborted) throw signal.reason;
          const read = mssqlSets(request, budget);
          const done = whenStopped(signal, () => request.cancel());
          const r = await (values.length ? request.query(text) : request.batch(text)).finally(done);
          const sets = read();
          const durationMs = Date.now() - t0;
          logStudioOperation(b.text, durationMs, null);
          if (sets.length) for (const set of sets) results.push({ ...base, ...mssqlTable(set, this.dataSource), durationMs, error: null });
          else results.push({ ...base, columns: [], rows: [], rowCount: (r.rowsAffected ?? []).reduce((n, x) => n + x, 0), durationMs, error: null });
        } catch (e) {
          const message = signal?.aborted ? signal.reason.message : mssqlMessage(e);
          logStudioOperation(b.text, Date.now() - t0, message);
          if (runs === 1) throw signal?.aborted ? signal.reason : new StudioError(message, sql);
          results.push({ ...base, columns: [], rows: [], rowCount: 0, durationMs: Date.now() - t0, error: message });
          break;
        }
      }
      const open = (await session.request().batch("SELECT @@TRANCOUNT AS n").catch(() => null))?.recordsets?.[0]?.[0] as { n?: number } | undefined;
      if (open?.n) note = LEFT_OPEN; // it ends with the session
    } finally {
      await session.close();
    }
    const last = results[results.length - 1];
    return { columns: last.columns, rows: last.rows, rowCount: last.rowCount, truncated: last.truncated, durationMs: Date.now() - started, results, error: last.error, note };
  }

  /**
   * Roll back what a script left open (BEGIN without COMMIT, a failed statement inside one, or
   * autocommit turned off), so the pooled connection doesn't carry it into the app's queries.
   * Says so when there was something to roll back.
   */
  private async endOpenTransaction(runner: QueryRunner, sql: string): Promise<string | null> {
    const t = this.dataSource.options.type;
    if (t === "postgres" && isOnlyConnection(this.dataSource, await runner.connect())) {
      // PGlite's clock counts milliseconds: too few for what is below
      const open = await runner.query("SAVEPOINT studio_end").then(() => true, (e: Error) => /aborted/.test(e.message));
      if (!open) return null;
      await runner.query("ROLLBACK");
      return LEFT_OPEN;
    }
    if (/postgres|cockroach/.test(t)) {
      // inside a transaction block now() is when it began; on its own a statement is its own transaction.
      // CockroachDB's two clocks never agree, but it has a statement that says it
      const open = await runner.query(t === "postgres" ? "SELECT now() <> statement_timestamp() AS open" : "SHOW TRANSACTION STATUS").then(
        ([row]: Record<string, unknown>[]) => (t === "postgres" ? row?.open === true : Object.values(row ?? {})[0] !== "NoTxn"),
        () => true, // "current transaction is aborted"
      );
      if (!open) return null;
      await runner.query("ROLLBACK");
      return LEFT_OPEN;
    }
    if (/sqlite|sqljs/.test(t)) {
      // one connection, kept by the driver
      const conn = (this.dataSource.driver as unknown as { databaseConnection?: { inTransaction?: boolean } }).databaseConnection;
      if (runner.isTransactionActive) return null;
      // only better-sqlite3 says whether one is open; with the others, ending one that isn't there fails
      if (typeof conn?.inTransaction !== "boolean" && !/\b(begin|savepoint)\b/i.test(sql)) return null;
      if (conn?.inTransaction === false) return null;
      return await runner.query("ROLLBACK").then(() => LEFT_OPEN, () => null);
    }
    if (/mysql|mariadb/.test(t)) {
      if (!/\b(begin|start\s+transaction|autocommit|xa)\b/i.test(sql)) return null;
      // the server status of an OK packet says whether a transaction is open (SERVER_STATUS_IN_TRANS)
      const ok = (await runner.query("DO 0").catch(() => null)) as { serverStatus?: number } | null;
      const open = typeof ok?.serverStatus === "number" ? (ok.serverStatus & 1) === 1 : true;
      await runner.query("ROLLBACK");
      return open ? LEFT_OPEN : null;
    }
    return null;
  }

  /**
   * The CREATE TABLE statement (plus its indexes and foreign keys) that TypeORM's schema
   * builder would run for this entity, in the database's own dialect. Built in "SQL memory"
   * mode: nothing is executed (a few drivers still read the catalog, e.g. Postgres for enums).
   */
  async tableDdl(table: string): Promise<{ statements: string[]; note: string | null }> {
    const m = this.meta(table);
    if (m.tableType === "view") {
      let expr: string | null = null;
      try {
        // as TypeORM does when it creates the view: a function returns a query builder
        expr = typeof m.expression === "function" ? m.expression(this.dataSource).getQuery() : (m.expression ?? null);
      } catch {
        expr = null;
      }
      return {
        statements: expr ? [`CREATE VIEW ${this.dataSource.driver.escape(m.tableName)} AS ${expr.trim()}`] : [],
        note: expr ? "From the @ViewEntity expression" : "This view's query could not be built",
      };
    }
    const { Table, TableForeignKey } = schemaClasses();
    const t = Table.create(m, this.dataSource.driver);
    t.foreignKeys = m.foreignKeys.map((fk) => TableForeignKey.create(fk, this.dataSource.driver));
    const runner = this.dataSource.createQueryRunner();
    try {
      runner.enableSqlMemory();
      await runner.createTable(t, false, true, true);
      const statements = runner.getMemorySql().upQueries.map((q) => q.query.trim()).filter(Boolean);
      return { statements, note: "What TypeORM would create from the entity; the live table may differ (see schema drift)" };
    } finally {
      runner.disableSqlMemory();
      await runner.release();
    }
  }

  /* ---------- SQL editor support ---------- */

  /** Tables and columns for editor autocomplete (cf. Prisma's sqlSchema / AdapterSqlSchemaResult). */
  /** Indexes, unique constraints and checks of an entity's table, read from the database catalog. */
  async structure(entity: string): Promise<TableStructure> {
    const m = this.meta(entity);
    const empty = (note: string): TableStructure => ({ primaryKey: [], indexes: [], uniques: [], checks: [], exclusions: [], note });
    if (m.tableType === "view") return empty("A view has no indexes or constraints of its own.");
    const runner = this.dataSource.createQueryRunner();
    try {
      const t = await runner.getTable(m.tablePath);
      if (!t) return empty(`The table ${m.tablePath} wasn't found in the database, or its user has no rights on it.`);
      const byName = <T extends { name?: string }>(list: T[]) => [...list].sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      const keys = await readIndexKeys(runner, { name: m.tableName, schema: m.schema, database: m.database }).catch(() => new Map<string, IndexKeys>());
      // those of nothing but expressions, which TypeORM leaves out on PostgreSQL
      const others = [...keys].filter(([name, k]) => !k.of && !t.indices.some((i) => i.name === name)).map(([name, k]) => ({ name, columnNames: k.columns, isUnique: k.unique, where: k.where, isFulltext: false, isSpatial: false }));
      return {
        primaryKey: [...keys.values()].find((k) => k.of === "primary")?.columns ?? t.columns.filter((c) => c.isPrimary).map((c) => c.name),
        indexes: byName<(typeof others)[number] | TableIndex>([...t.indices, ...others]).map((i) => ({
          name: i.name ?? "",
          columns: keys.get(i.name ?? "")?.columns ?? i.columnNames,
          ...(keys.get(i.name ?? "")?.include.length ? { include: keys.get(i.name!)!.include } : {}),
          unique: !!i.isUnique,
          ...(i.isFulltext ? { kind: "fulltext" as const } : i.isSpatial ? { kind: "spatial" as const } : {}),
          ...((i.where ||= keys.get(i.name ?? "")?.where) ? { where: i.where } : {}),
        })),
        uniques: byName(t.uniques).map((u) => ({ name: u.name ?? "", columns: keys.get(u.name ?? "")?.columns ?? u.columnNames })),
        checks: byName(t.checks).map((c) => ({ name: c.name ?? "", expression: c.expression ?? "" })),
        exclusions: byName(t.exclusions).map((x) => ({ name: x.name ?? "", expression: x.expression ?? "" })),
      };
    } catch (e) {
      throw new StudioError(`Couldn't read the structure of ${m.tablePath}: ${(e as Error).message}`);
    } finally {
      await runner.release();
    }
  }

  sqlSchema() {
    return (this.schemaCache ??= this.buildSqlSchema());
  }

  private buildSqlSchema() {
    const t = this.dataSource.options.type;
    const dialect = /postgres|cockroach/.test(t)
      ? "postgresql"
      : t === "mariadb"
        ? "mariadb"
        : /mysql/.test(t)
          ? "mysql"
          : /mssql/.test(t)
            ? "mssql"
            : /sqlite|sqljs|capacitor|cordova|expo|nativescript|react-native/.test(t)
              ? "sqlite"
              : t === "oracle"
                ? "oracle"
                : "standard";
    const namespace: Record<string, string[]> = {};
    for (const m of this.dataSource.entityMetadatas) {
      namespace[m.tablePath] = m.columns.filter((c) => !c.isVirtualProperty).map((c) => c.databaseName);
    }
    return { dialect, namespace, entities: Object.fromEntries(this.dataSource.entityMetadatas.map((m) => [this.ids.of(m), m.tablePath])) };
  }

  /**
   * Parse/plan diagnostics without executing anything: each statement is
   * EXPLAINed (Postgres/MySQL inside a rolled-back transaction; SQLite only
   * compiles it; SQL Server returns its estimated plan under SHOWPLAN_XML).
   * Non-DML statements (DDL, PRAGMA…) are skipped.
   */
  async lint(sql: string) {
    if (sql.length > 50_000) return { diagnostics: [] };
    const t = this.dataSource.options.type;
    const supported = /postgres|cockroach|mysql|mariadb|sqlite|sqljs|mssql|oracle/.test(t);
    if (!supported) return { diagnostics: [] };
    const diagnostics: { from: number; to: number; message: string; severity: "error" }[] = [];
    // A routine's body holds statements of its own, which would be checked without its parameters
    // and variables. (PostgreSQL bodies are quoted, so splitStatements keeps them whole.)
    if (!/postgres|cockroach/.test(t) && definesRoutine(sql, t)) return { diagnostics };
    const statements = splitStatements(sql, t).filter(
      // Never send text that could still hold a second statement (quoting rules differ per database).
      (s) => /^(select|with|insert|update|delete|values)\b/i.test(s.text.trim()) && !s.text.includes(";"),
    );
    if (!statements.length) return { diagnostics };
    const check = t === "mssql" ? await this.mssqlPlanner() : null;
    try {
      for (const stmt of statements) {
        const params = namedParameters(stmt.text, t);
        // MySQL/MariaDB and SQL Server can't plan a statement with placeholders (LIMIT NULL is a
        // syntax error there); it is checked when it runs, with its values
        if (params.length && (check || /mysql|mariadb|oracle/.test(t))) continue;
        try {
          if (check) await check.plan(stmt.text);
          else if (params.length) await this.explain(...nullParameters(stmt.text, params, t));
          else await this.explain(stmt.text, !/sqlite|sqljs/.test(t));
        } catch (e) {
          // Postgres can't type a placeholder with nothing around it (SELECT :a): not the person's mistake
          if (params.length && /could not determine data type of (parameter|placeholder)/i.test((e as Error).message)) continue;
          // the user may run the statement but not see its plan (SQL Server's SHOWPLAN right; MySQL's SHOW VIEW)
          if (/^SHOWPLAN permission denied|lacking privileges for underlying table/i.test(mssqlMessage(e))) continue;
          diagnostics.push(lintDiagnostic(sql, stmt, e, t));
        }
      }
    } finally {
      await check?.close();
    }
    return { diagnostics };
  }

  /** Whether Explain works here, and whether it can also analyze (run the statement, then roll back). */
  explainSupport(): "plan" | "analyze" | null {
    const t = this.dataSource.options.type;
    if (/postgres|cockroach|mysql|mariadb/.test(t)) return "analyze";
    if (/sqlite|sqljs|mssql|oracle/.test(t)) return "plan";
    return null;
  }

  /**
   * The plan of each statement in the text. Nothing runs: PostgreSQL, MySQL and MariaDB EXPLAIN
   * it in a transaction that is rolled back, SQLite asks for its query plan, and SQL Server
   * compiles it under SHOWPLAN_TEXT. With `analyze`, PostgreSQL, MySQL and MariaDB run it to
   * measure it, in a transaction that is rolled back.
   */
  async explainPlans(sql: string, analyze: boolean, signal?: AbortSignal): Promise<{ plans: SqlPlan[] }> {
    const support = this.explainSupport();
    if (!support) throw new StudioError(`Explain is not available for ${this.dataSource.options.type}`);
    if (analyze && support !== "analyze") throw new StudioError(`Explain can't analyze on ${this.dataSource.options.type}`);
    if (typeof sql !== "string" || !sql.trim()) throw new StudioError("Write a statement to explain");
    if (sql.length > 50_000) throw new StudioError("The text is too long to explain");
    const t = this.dataSource.options.type;
    const all = splitStatements(sql, t).filter((s) => hasCode(s.text, t));
    if (all.length > MAX_EXPLAIN_STATEMENTS) throw new StudioError(`Explain takes at most ${MAX_EXPLAIN_STATEMENTS} statements. Select the ones to explain.`);
    // a routine's body is not something to plan on its own (PostgreSQL bodies are quoted)
    const routine = !/postgres|cockroach/.test(t) && definesRoutine(sql, t);
    const planner = t === "mssql" ? await this.mssqlPlanner() : null;
    const plans: SqlPlan[] = [];
    try {
      for (const s of all) {
        const text = s.text.trim();
        const plan: SqlPlan = { statement: text, from: s.from + s.leading, to: s.to, text: null, rows: null, note: null, error: null };
        plans.push(plan);
        if (routine || !/^(select|with|insert|update|delete|values|table)\b/i.test(text)) {
          plan.error = "Only SELECT, INSERT, UPDATE and DELETE statements have a plan.";
          continue;
        }
        // never send text that could still hold a second statement (quoting rules differ per database)
        if (text.includes(";")) {
          plan.error = "Studio doesn't explain a statement with a semicolon in it.";
          continue;
        }
        try {
          if (planner) plan.text = await planner.showPlan(text);
          else Object.assign(plan, await this.explainOne(text, analyze, signal));
        } catch (e) {
          plan.error = databaseMessage(e);
        }
        if (signal?.aborted) {
          Object.assign(plan, { text: null, rows: null, note: null, error: signal.reason.message });
          break;
        }
      }
    } finally {
      await planner?.close();
    }
    return { plans };
  }

  private async explainOne(text: string, analyze: boolean, signal?: AbortSignal): Promise<Partial<Pick<SqlPlan, "text" | "rows" | "note">>> {
    const t = this.dataSource.options.type;
    const runner = this.dataSource.createQueryRunner();
    const sqlite = /sqlite|sqljs/.test(t);
    try {
      await runner.connect();
      if (!sqlite) await runner.startTransaction();
      try {
        const cancel = signal && analyze ? await canceller(this.dataSource, runner) : null;
        const run = (query: string) => {
          if (signal?.aborted) throw signal.reason;
          return runner.query(query).finally(whenStopped(signal, () => cancel?.(query))) as Promise<unknown>;
        };
        if (sqlite) return { text: sqlitePlanTree((await runner.query(`EXPLAIN QUERY PLAN ${text}`)) as Record<string, unknown>[]), rows: null };
        if (/postgres|cockroach/.test(t)) {
          const rows = (await run(`EXPLAIN ${!analyze ? "" : /cockroach/.test(t) ? "ANALYZE " : "(ANALYZE, BUFFERS) "}${text}`)) as Record<string, unknown>[];
          return { text: rows.map((r) => String(Object.values(r)[0])).join("\n"), rows: null };
        }
        if (t === "oracle") {
          await runner.query(ORACLE_EXPLAIN + text);
          const lines = (await runner.query("SELECT PLAN_TABLE_OUTPUT AS line FROM TABLE(DBMS_XPLAN.DISPLAY())")) as { LINE: string | null }[];
          return { text: lines.map((l) => l.LINE ?? "").join("\n").trim(), rows: null };
        }
        if (t === "mariadb") {
          // MariaDB has no tree format: its table, with the measured r_ columns when analyzed
          return { text: null, rows: (await run(`${analyze ? "ANALYZE" : "EXPLAIN"} ${text}`)) as Record<string, unknown>[] };
        }
        const rows = (await run(`EXPLAIN ${analyze ? "ANALYZE" : "FORMAT=TREE"} ${text}`).catch((e) => {
          // MySQL 5.7 knows neither, and 8.0 has them from 8.0.16 and 8.0.18 on. TiDB has no TREE
          if (!/Unknown EXPLAIN format|near 'ANALYZE\b|near "TREE\b/i.test(e.message)) throw e;
          return null;
        })) as Record<string, unknown>[] | null;
        // TiDB draws its tree in the first column of a table
        if (rows?.length && Object.keys(rows[0]).length > 1) return { text: null, rows };
        const tree = rows?.map((r) => String(Object.values(r)[0])).join("\n");
        // MySQL can't draw (or analyze) single-table UPDATE and DELETE as a tree: its table instead
        if (tree !== undefined && !/not executable by iterator executor/.test(tree)) return { text: tree, rows: null };
        return {
          text: null,
          rows: (await runner.query(`EXPLAIN FORMAT=TRADITIONAL ${text}`)) as Record<string, unknown>[], // from 9 on, a plain EXPLAIN is a tree
          note: !analyze ? null : !rows ? "This version of MySQL can't analyze, so this is the estimated plan. Nothing ran." : "MySQL analyzes only SELECT and multi-table UPDATE and DELETE statements, so this is the estimated plan. Nothing ran.",
        };
      } finally {
        if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
      }
    } finally {
      await runner.release().catch(() => undefined);
    }
  }

  private async explain(text: string, transactional: boolean, values?: unknown[]) {
    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      if (transactional) await runner.startTransaction();
      try {
        await runner.query(`${this.dataSource.options.type === "oracle" ? ORACLE_EXPLAIN : "EXPLAIN "}${text}`, values);
      } finally {
        if (transactional && runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
      }
    } finally {
      await runner.release().catch(() => undefined);
    }
  }

  /**
   * SQL Server has no EXPLAIN. Under SET SHOWPLAN_XML the server compiles each
   * batch (resolving tables and columns) and returns its plan instead of running it.
   * The setting has to be its own batch on one connection, but TypeORM sends every
   * query through sp_executesql, which resets session options. So this uses a
   * private one-connection pool, closed afterwards, so the app never gets a
   * connection that still has SHOWPLAN on. Each statement also runs inside a
   * transaction that is rolled back, as a second safeguard.
   */
  private async mssqlPlanner() {
    const session = await mssqlSession<{ recordsets?: Record<string, unknown>[][] }>(this.dataSource);
    return {
      plan: async (text: string) => {
        const tx = session.transaction();
        await tx.begin();
        try {
          await session.request(tx).batch("SET SHOWPLAN_XML ON");
          try {
            await session.request(tx).batch(text);
          } finally {
            await session.request(tx).batch("SET SHOWPLAN_XML OFF").catch(() => undefined);
          }
        } finally {
          await tx.rollback().catch(() => undefined);
        }
      },
      /** The estimated plan as text (SHOWPLAN_TEXT): one line per operator, indented by depth. */
      showPlan: async (text: string) => {
        const tx = session.transaction();
        await tx.begin();
        try {
          await session.request(tx).batch("SET SHOWPLAN_TEXT ON");
          try {
            const r = await session.request(tx).batch(text);
            // the first set repeats the statement, the others hold its plan
            const sets = (r.recordsets ?? []).slice(1);
            return sets.flatMap((set) => set.map((row) => String(row.StmtText ?? "").trimEnd())).join("\n");
          } finally {
            await session.request(tx).batch("SET SHOWPLAN_TEXT OFF").catch(() => undefined);
          }
        } finally {
          await tx.rollback().catch(() => undefined);
        }
      },
      close: session.close,
    };
  }
}

const LEFT_OPEN = "The script left a transaction open, so Studio rolled it back.";

/** Most batches one SQL Server script runs. */
const MAX_BATCH_RUNS = 1000;

/** SQL Server often says what is wrong in an error before the last one ("See previous errors."). */
function mssqlMessage(e: unknown): string {
  const err = e as Error & { precedingErrors?: Error[] };
  return [...new Set([...(err.precedingErrors ?? []), err].map((x) => x.message))].join("\n");
}

/** Most statements one Explain takes. */
const MAX_EXPLAIN_STATEMENTS = 20;

/** Puts the plan in a table of the session's own, and runs nothing. */
const ORACLE_EXPLAIN = "EXPLAIN PLAN FOR ";

/** SQLite's EXPLAIN QUERY PLAN rows (id, parent, detail) as an indented tree. */
function sqlitePlanTree(rows: Record<string, unknown>[]): string {
  const children = new Map<number, Record<string, unknown>[]>();
  for (const r of rows) {
    const parent = Number(r.parent ?? 0);
    children.set(parent, [...(children.get(parent) ?? []), r]);
  }
  const lines: string[] = [];
  const walk = (parent: number, depth: number) => {
    for (const r of children.get(parent) ?? []) {
      lines.push(`${"   ".repeat(depth)}${depth ? "└─ " : ""}${String(r.detail ?? "")}`);
      // id 0 is the root's parent; guard against a row that is its own parent
      if (Number(r.id) !== parent) walk(Number(r.id), depth + 1);
    }
  };
  walk(0, 0);
  return lines.join("\n");
}

/** Whether the text creates or alters a procedure, function, trigger or event. */
function definesRoutine(sql: string, driver: string): boolean {
  return codeOnly(sql, driver).split(/[;(]/).some((part) => {
    const verb = /\b(create|alter)\b/i.exec(part);
    return !!verb && /\b(proc|procedure|function|trigger|event)\b/i.test(part.slice(verb.index));
  });
}

/** Where `word` first stands by itself between two offsets, quoted or not, but not in a string or comment; or -1. */
function wordAt(sql: string, word: string, from: number, to: number, driver: string): number {
  const isWord = (at: number) => sql.slice(at, at + word.length).toLowerCase() === word.toLowerCase();
  const inName = (ch: string | undefined) => ch !== undefined && /[\w$]/.test(ch);
  for (let i = from; i < to; ) {
    if (isWord(i) && !inName(sql[i - 1]) && !inName(sql[i + word.length])) return i;
    const closing = { '"': '"', "`": "`", "[": "]" }[sql[i]];
    if (closing && isWord(i + 1) && sql[i + 1 + word.length] === closing) return i + 1;
    i = Math.max(skipToken(sql, i, driver), i + 1);
  }
  return -1;
}

/** Map a database error to an editor range: by character position, line number, or the token it names. */
function lintDiagnostic(sql: string, stmt: { text: string; from: number; to: number; leading: number }, e: unknown, driver: string) {
  const err = e as Error & { position?: string; lineNumber?: number; driverError?: { position?: string; lineNumber?: number } };
  const message = databaseMessage(err);
  const start = stmt.from + stmt.leading;
  let from = stmt.from;
  let to = stmt.to;
  const offset = driver === "oracle" ? (err as { offset?: number }).offset ?? (err.driverError as { offset?: number } | undefined)?.offset : undefined; // from 0
  const pos = offset === undefined ? Number(err.position ?? err.driverError?.position) : offset + 1 - ORACLE_EXPLAIN.length + "EXPLAIN ".length;
  if (pos > 0) {
    // Postgres positions are 1-based within "EXPLAIN <stmt>"
    from = start + Math.max(0, pos - 1 - "EXPLAIN ".length);
    const word = /^[\w"'`.]+/.exec(sql.slice(from));
    to = from + Math.max(1, word ? word[0].length : 1);
    return { from, to, message, severity: "error" as const };
  }
  // SQL Server reports a 1-based line within the statement: search for the token from there.
  const line = Number(err.lineNumber ?? err.driverError?.lineNumber);
  let searchFrom = stmt.from;
  if (line > 1) {
    const lines = stmt.text.split("\n");
    if (line <= lines.length) {
      searchFrom = start + lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
      from = searchFrom;
      to = searchFrom + lines[line - 1].length;
    }
  }
  const near = /near "([^"]+)"|near '([^']+)|object name '([^']+)'|column name '([^']+)'/.exec(message);
  const token = near?.[1] ?? near?.[2] ?? near?.[3] ?? near?.[4];
  if (token) {
    const first = token.split("\n")[0];
    const word = wordAt(sql, first, searchFrom, stmt.to, driver);
    const at = word >= 0 ? word : sql.indexOf(first, searchFrom);
    if (at >= 0 && at < stmt.to) {
      from = at;
      to = at + Math.max(1, Math.min(token.length, 40));
    }
    return { from, to, message, severity: "error" as const };
  }
  // the others name what they don't know: a column, a table (MySQL adds its database) or a function
  const unknown = [
    /^no such (?:column|table|function): "?([^"\s]+)/, /^Unknown column '([^']+)'/, /^Table '(?:[^'.]+\.)?([^']+)' doesn't exist/,
    /^FUNCTION (?:[^\s.]+\.)?(\S+) does not exist/, /^'([^']+)' is not a recognized/, /^(?:column|relation) "([^"]+)" does not exist/, /^unknown function: ([^\s()]+)/,
  ].map((re) => re.exec(message)?.[1]).find(Boolean);
  if (unknown) {
    // as a word of its own, outside strings and comments: "id" isn't in "valid"
    const at = wordAt(sql, unknown, from, to, driver);
    if (at >= 0) return { from: at, to: at + unknown.length, message, severity: "error" as const };
  }
  return { from, to, message, severity: "error" as const };
}

/**
 * `:name` placeholders in SQL, outside strings, quoted names, comments and `$$` blocks. Not `::type`
 * casts, `:=`, or `x:y` (an array slice, a time): the colon must not follow a name or number.
 * Offsets refer to the input; the same name can appear more than once.
 */
export function namedParameters(sql: string, driver = ""): { name: string; from: number; to: number }[] {
  const out: { name: string; from: number; to: number }[] = [];
  for (let i = 0; i < sql.length; ) {
    const end = skipToken(sql, i, driver);
    if (end > i) i = end;
    else if (sql.startsWith("::", i)) i += 2; // a cast
    else {
      const m = sql[i] === ":" && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "") && !(driver === "oracle" && /^:(new|old)\./i.test(sql.slice(i, i + 5))) ? /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i, i + 200)) : null;
      if (m) out.push({ name: m[1], from: i, to: i + m[0].length });
      i += m ? m[0].length : 1;
    }
  }
  return out;
}

/**
 * Replace `:name` placeholders with the driver's own (`$1`, `?`, `@0`, `:1`) and list the values in
 * that order, so values are bound by the driver and never pasted into the SQL text.
 */
export function bindNamedParameters(sql: string, params: Record<string, unknown>, driver: string): [string, unknown[]] {
  const found = namedParameters(sql, driver);
  const missing = [...new Set(found.map((p) => p.name).filter((n) => !Object.prototype.hasOwnProperty.call(params, n)))];
  if (missing.length) throw new StudioError(`No value for ${missing.map((n) => ":" + n).join(", ")}`);
  const placeholder = /postgres|cockroach/.test(driver)
    ? (n: number) => `$${n}`
    : driver === "mssql"
      ? (n: number) => `@${n - 1}`
      : driver === "oracle"
        ? (n: number) => `:${n}`
        : () => "?";
  const values: unknown[] = [];
  let out = "";
  let last = 0;
  for (const p of found) {
    values.push(params[p.name]);
    out += sql.slice(last, p.from) + placeholder(values.length);
    last = p.to;
  }
  return [out + sql.slice(last), values];
}

/**
 * For the live check: each placeholder becomes the driver's own, bound to NULL, padded to the same
 * length as `:name` so the positions in error messages still point at the person's text.
 */
function nullParameters(sql: string, params: { from: number; to: number }[], driver: string): [string, boolean, unknown[]] {
  let out = "";
  let last = 0;
  params.forEach((p, k) => {
    const mark = /postgres|cockroach/.test(driver) ? `$${k + 1}` : "?";
    out += sql.slice(last, p.from) + mark.padEnd(p.to - p.from, " ");
    last = p.to;
  });
  return [out + sql.slice(last), !/sqlite|sqljs/.test(driver), params.map(() => null)];
}

