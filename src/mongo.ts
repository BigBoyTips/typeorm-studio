import type { DataSource, EntityMetadata, ObjectLiteral } from "typeorm";
import { Budget } from "./raw-result";
import type { ColumnMetadata } from "./adapter";
import {
  describeKey,
  enumTexts,
  EditConflict,
  FILTER_OPERATORS,
  parseBoolean,
  SEARCH_TIMEOUT_MESSAGE,
  STATS_TIMEOUT_MESSAGE,
  SEARCH_TIMEOUT_MS,
  sameSentValue, sentBinary,
  StudioError,
  rangeBounds,
  stringifyDefault,
  typeGroup,
  typeName,
  wholeDay,
  assertSaved,
  namingRow,
  RowExists,
  inTurns,
  pageOf,
  sortTerms,
  changedColumns,
  notDeleted,
} from "./adapter";
import { connectionId } from "./connection-id";
import { EntityIds } from "./entity-id";
import { logStudioOperation } from "./insights";
import { nameFailedRules } from "./mongo-validation";
import { relativeDate, relativeDay } from "./relative-date";
import { readMoment } from "./zone";
import { EjsonLib, fromExtendedJson, toExtendedJson } from "./extended-json";
import { BsonFactory, parseShell, parseShellValue, ShellCommand, ShellParseError, shellCollection, shellStringify } from "./mongo-shell";
import type { ColumnFilter, DataTypeGroup, FilterGroup, IntrospectResult, QueryDetails, QueryResult, SqlFilter, StudioColumn, StudioTable, TableStructure, RowEstimates, ColumnStats, SaveDetails, SentRow } from "./types";

/* Minimal structural types for the parts of the `mongodb` driver Studio uses. */
type Doc = Record<string, unknown>;
interface Cursor<T = Doc> {
  sort(s: Doc): Cursor<T>;
  skip(n: number): Cursor<T>;
  limit(n: number): Cursor<T>;
  project(p: Doc): Cursor<T>;
  maxTimeMS(ms: number): Cursor<T>;
  toArray(): Promise<T[]>;
  [Symbol.asyncIterator](): AsyncIterator<T>;
  close(): Promise<void>;
}
/** Runs one document's save, so that it can be put back if a later one fails. */
type Write = <R>(id: unknown, save: () => Promise<R>, saved?: () => unknown) => Promise<R>;
interface Collection {
  find(filter: Doc, options?: Doc): Cursor;
  findOne(filter: Doc, options?: Doc): Promise<Doc | null>;
  aggregate(pipeline: Doc[], options?: Doc): Cursor;
  countDocuments(filter: Doc, options?: Doc): Promise<number>;
  indexes(): Promise<Doc[]>;
  estimatedDocumentCount(): Promise<number>;
  distinct(key: string, filter?: Doc): Promise<unknown[]>;
  deleteMany(filter: Doc): Promise<{ deletedCount: number }>;
  replaceOne(filter: Doc, doc: Doc): Promise<unknown>;
  [method: string]: unknown;
}
interface Db {
  collection(name: string): Collection;
  command(cmd: Doc): Promise<Doc>;
  listCollections(filter?: Doc, options?: Doc): { toArray(): Promise<{ name: string }[]> };
}
interface MongoLib {
  ObjectId: (new (hex?: string) => unknown) & { isValid(v: unknown): boolean };
  Decimal128: { fromString(s: string): unknown };
  Long: { fromString(s: string): unknown };
  Binary: new (data: Uint8Array, subType?: number) => unknown;
  BSON: { EJSON: EjsonLib };
}

/** Cursor-returning reads, write methods and scalar reads the console understands. */
const CURSOR_METHODS = new Set(["find", "aggregate"]);
const CHAIN_METHODS = new Set(["sort", "skip", "limit", "project", "projection", "maxTimeMS", "toArray", "pretty", "batchSize", "hint", "collation", "comment", "explain"]);
const COLLECTION_METHODS = new Set([
  "find", "findOne", "aggregate", "countDocuments", "estimatedDocumentCount", "distinct",
  "insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "deleteOne", "deleteMany",
  "findOneAndUpdate", "findOneAndReplace", "findOneAndDelete", "bulkWrite",
  "createIndex", "dropIndex", "indexes", "listIndexes", "drop", "rename",
]);
const DB_METHODS = new Set(["runCommand", "getCollectionNames", "getCollectionInfos", "getName", "stats", "createCollection", "adminCommand"]);
/** mongosh spellings that are other names for supported calls. */
const COLLECTION_ALIASES: Record<string, string> = { count: "countDocuments", getIndexes: "indexes" };
const MAX_RAW_ROWS = 1000;
/** The documents of a cursor that fit in the budget. */
async function keep(cursor: Cursor, budget: Budget): Promise<Doc[]> {
  const kept: Doc[] = [];
  for await (const doc of cursor) {
    if (!budget.keeps(kept.length, doc)) break; // which closes the cursor
    kept.push(doc);
  }
  return kept;
}
/** The server ended an operation that took longer than its maxTimeMS. */
const isTooLong = (e: unknown) => (e as { codeName?: string }).codeName === "MaxTimeMSExpired" || (e as { code?: number }).code === 50;
/** Server-side JavaScript is never accepted in filter-bar queries. */
const FORBIDDEN_OPERATORS = new Set(["$where", "$function", "$accumulator"]);

/** An integer in digits that fits MongoDB's 64-bit integer. */
function isLongText(s: string) {
  if (!/^\s*[+-]?\d+\s*$/.test(s)) return false;
  return BigInt.asIntN(64, BigInt(s.trim().replace(/^\+/, ""))) === BigInt(s.trim().replace(/^\+/, ""));
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** SQL LIKE pattern → anchored regex source (`\` escapes, `%` any run, `_` one char). */
function likeToRegex(pattern: string) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) out += escapeRegex(pattern[++i]);
    else if (ch === "%") out += ".*";
    else if (ch === "_") out += ".";
    else out += escapeRegex(ch);
  }
  return `^${out}$`;
}

/** The @ObjectIdColumn, or any reference field declared with `type: "objectId"`. */
function isOid(c: ColumnMetadata) {
  return c.isObjectId || typeName(c) === "objectid";
}

function getPath(doc: unknown, path: string): unknown {
  let cur = doc;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Doc)[part];
  }
  return cur;
}

/**
 * MongoDB counterpart of TypeormStudioAdapter: same procedures and wire
 * format, but collections are read with the native driver (TypeORM has no
 * query builder for MongoDB) and written through TypeORM's MongoRepository
 * so entity listeners and subscribers still run. A column's `transformer` does not: TypeORM leaves
 * it out on MongoDB, and the application reads and stores the value as it is.
 *
 * Rows are keyed by each column's dotted document path (`address.city` for
 * embedded documents), which is also what Mongo filters, sorts and $set use.
 */
export class MongoStudioAdapter {
  constructor(private readonly dataSource: DataSource) {}

  private entityIds?: EntityIds;

  private get ids(): EntityIds {
    return (this.entityIds ??= new EntityIds(this.dataSource));
  }

  private get lib(): MongoLib {
    return (this.dataSource.driver as unknown as { mongodb: MongoLib }).mongodb;
  }

  private get bson(): BsonFactory {
    const lib = this.lib;
    return {
      objectId: (hex) => (hex ? new lib.ObjectId(hex) : new lib.ObjectId()),
      decimal: (s) => lib.Decimal128.fromString(s),
      long: (s) => lib.Long.fromString(s),
      binary: (base64, subType) => new lib.Binary(Buffer.from(base64, "base64"), subType),
    };
  }

  private db(name?: string): Db {
    const driver = this.dataSource.driver as unknown as { database?: string; queryRunner?: { databaseConnection: { db(n?: string, options?: Doc): Db } } };
    if (!driver.queryRunner) throw new StudioError("The MongoDB connection is not initialized");
    // whatever the application has its own queries read
    return driver.queryRunner.databaseConnection.db(name ?? driver.database, { promoteValues: true, promoteLongs: true, promoteBuffers: false });
  }

  private collection(m: EntityMetadata): Collection {
    return this.db(m.database).collection(m.tableName);
  }

  /** Time an operation and show it in the Console view as a mongosh command. */
  private async track<T>(text: string, fn: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      const out = await fn();
      logStudioOperation(text, performance.now() - started, null);
      return out;
    } catch (e) {
      nameFailedRules(e);
      logStudioOperation(text, performance.now() - started, (e as Error).message);
      throw e;
    }
  }

  /* ---------- introspection ---------- */

  introspect(): IntrospectResult {
    const ds = this.dataSource;
    const tables = ds.entityMetadatas
      .map((m) => this.describe(m))
      .sort((a, b) => a.id.localeCompare(b.id));
    const driver = ds.driver as unknown as { database?: string };
    return {
      driver: ds.options.type,
      database: driver.database ?? null,
      connection: connectionId(ds),
      tables,
      filterOperators: FILTER_OPERATORS,
    };
  }

  private describe(m: EntityMetadata): StudioTable {
    const view = m.tableType === "view";
    return {
      id: this.ids.of(m),
      tableName: m.tableName,
      schema: m.database ?? null,
      kind: view ? "view" : "entity",
      readOnly: view || m.primaryColumns.length === 0,
      comment: m.comment || null,
      primaryKeys: m.primaryColumns.map((c) => c.databasePath),
      columns: m.columns.map((c) => this.describeColumn(c)),
      // TypeORM's MongoDB driver has no relations (embedded documents are columns).
      relations: [],
    };
  }

  private group(c: ColumnMetadata): DataTypeGroup {
    if (isOid(c)) return "string";
    const t = typeName(c);
    if (t === "array") return "json";
    if (t === "object") return "json";
    return typeGroup(t, c);
  }

  private describeColumn(c: ColumnMetadata): StudioColumn {
    const type = typeName(c);
    const generated = c.isObjectId || c.isGenerated;
    return {
      name: c.databasePath,
      propertyPath: c.propertyPath,
      // A BSON date is always a point in time. "date" (from `Date` or `type: "date"`) would read as a
      // date-only SQL column: shown as stored and edited with a day picker that drops the time.
      type: type === "date" ? "datetime" : type,
      dbType: isOid(c) ? "objectId" : this.dbType(type),
      group: this.group(c),
      isArray: c.isArray || type === "array",
      nullable: c.isNullable,
      isPrimary: c.isPrimary,
      isGenerated: generated,
      generationStrategy: c.isObjectId ? "objectId" : (c.generationStrategy ?? null),
      isManaged: generated || c.isCreateDate || c.isUpdateDate || c.isDeleteDate || c.isVersion,
      isDeleteDate: c.isDeleteDate,
      isInsertable: c.isInsert,
      isUpdatable: c.isUpdate,
      isMasked: !c.isSelect,
      defaultValue: stringifyDefault(c.default),
      enumValues: enumTexts(c),
      length: c.length ? String(c.length) : null,
      comment: c.comment || null,
      fk: null,
    };
  }

  /** BSON type names, as mongosh and Compass show them. */
  private dbType(type: string): string {
    const map: Record<string, string> = {
      string: "string", text: "string", varchar: "string", "simple-enum": "string", enum: "string",
      number: "double", int: "int", integer: "int", float: "double", double: "double", bigint: "long", decimal: "decimal",
      boolean: "bool", bool: "bool", date: "date", datetime: "date", timestamp: "date",
      array: "array", json: "object", object: "object", "simple-json": "string", "simple-array": "string",
    };
    return map[type] ?? type;
  }

  /* ---------- helpers ---------- */

  private meta(entity: string): EntityMetadata {
    return this.ids.find(entity);
  }

  private column(m: EntityMetadata, name: string): ColumnMetadata {
    const c = m.columns.find((x) => x.databasePath === name);
    if (!c) throw new StudioError(`Unknown column "${name}" on ${m.name}`);
    return c;
  }

  /** Turn UI input (JSON) into the value stored in the document. */
  /** One element of an array field typed in a filter: a number, boolean or other shell value if it parses as one, else the text. */
  private element(v: unknown): unknown {
    if (typeof v !== "string") return v;
    try {
      const x = parseShellValue(v, this.bson);
      return Array.isArray(x) || (x !== null && typeof x === "object" && !(x as { _bsontype?: string })._bsontype) ? v : x;
    } catch {
      return v;
    }
  }

  private coerce(c: ColumnMetadata, v: unknown): unknown {
    if (v === null || v === undefined) return v;
    if (isOid(c)) {
      if (typeof v === "object" && (v as { _bsontype?: string })._bsontype) return v;
      const s = String(v).trim();
      if (!/^[0-9a-f]{24}$/i.test(s)) throw new StudioError(`"${s}" is not a valid ObjectId (${c.databasePath})`);
      return new this.lib.ObjectId(s);
    }
    const g = this.group(c);
    const t = typeName(c);
    if (g === "binary") {
      const bytes = sentBinary(v);
      return bytes ? new this.lib.Binary(bytes.data, bytes.subType) : v;
    }
    if (typeof v === "string") {
      if (g === "numeric") {
        const n = Number(v);
        if (v.trim() === "" || Number.isNaN(n)) throw new StudioError(`"${v}" is not a number (${c.databasePath})`);
        if (/decimal|numeric/.test(t)) return this.lib.Decimal128.fromString(v.trim());
        return isLongText(v) && !Number.isSafeInteger(n) ? this.lib.Long.fromString(v.trim()) : n;
      }
      if (g === "boolean") return parseBoolean(v, c.databasePath);
      if (g === "datetime") {
        const d = readMoment(v);
        if (Number.isNaN(d.getTime())) throw new StudioError(`"${v}" is not a valid date (${c.databasePath})`);
        return d;
      }
      if (g === "json") {
        let x: unknown;
        try {
          x = parseShellValue(v, this.bson);
        } catch {
          if (t === "array") return v.split(",").map((s) => s.trim());
          throw new StudioError(`Invalid JSON for ${c.databasePath}`);
        }
        return this.typedJson(c, x);
      }
      if (t === "simple-array") {
        try {
          const x = JSON.parse(v);
          if (Array.isArray(x)) return x;
        } catch {
          // a,b
        }
        return v.split(",");
      }
    } else if (g === "json") return this.typedJson(c, v);
    return v;
  }

  /** A JSON field's value with its ObjectIds, dates and other typed values, which JSON can only describe. */
  private typedJson(c: ColumnMetadata, v: unknown): unknown {
    try {
      return fromExtendedJson(v, this.lib.BSON.EJSON);
    } catch (e) {
      throw new StudioError(`${(e as Error).message} (${c.databasePath})`);
    }
  }

  /** A field's value as replies send it: see {@link toExtendedJson} for what is inside JSON fields. */
  private sent(c: ColumnMetadata, v: unknown): unknown {
    if (v === null || typeof v !== "object") return v;
    if (this.group(c) === "json") return toExtendedJson(v, this.lib.BSON.EJSON);
    const type = (v as { _bsontype?: string })._bsontype;
    // as text, like bigint and decimal columns on the SQL databases
    if (type === "Long" || type === "Decimal128") return String(v);
    if (type === "Binary" && this.group(c) === "binary") {
      const { sub_type: subType, buffer } = v as { sub_type: number; buffer: Uint8Array };
      return { $binary: Buffer.from(buffer).toString("base64"), ...(subType ? { subType } : {}) };
    }
    return v;
  }

  private hydrate(m: EntityMetadata, doc: Doc | null | undefined): Record<string, unknown> {
    if (!doc) return doc as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const c of m.columns) {
      const v = getPath(doc, c.databasePath);
      try {
        out[c.databasePath] = v === undefined ? null : this.sent(c, v);
      } catch {
        out[c.databasePath] = v ?? null;
      }
    }
    return out;
  }

  /** `=` and `!=` on a fraction: 12.3 as MongoDB's usual number isn't equal to the Decimal128 12.3, so both are looked for. */
  private alike(c: ColumnMetadata, v: unknown, text: string): unknown[] {
    return typeof v === "number" && !Number.isInteger(v) && Number.isFinite(v) ? [v, this.lib.Decimal128.fromString(text.trim() || String(v))] : [v];
  }

  /* ---------- filtering (FilterGroup tree → Mongo query document) ---------- */

  /** AND binds tighter than OR, as in the SQL the other databases get. */
  private buildFilter(m: EntityMetadata, group: FilterGroup): Doc {
    const runs: Doc[][] = [[]];
    let first = true;
    group.filters.forEach((f, idx) => {
      if (f.kind === "FilterGroup" && f.filters.length === 0) return;
      if (f.kind === "SqlFilter" && !f.sql.trim()) return;
      const joiner = first ? "and" : group.filters[idx - 1].after;
      first = false;
      const cond =
        f.kind === "FilterGroup" ? this.buildFilter(m, f) : f.kind === "SqlFilter" ? this.rawFilter(f) : this.condition(m, f);
      if (joiner === "or") runs.push([cond]);
      else runs[runs.length - 1].push(cond);
    });
    const ands = runs.filter((r) => r.length).map((r) => (r.length === 1 ? r[0] : { $and: r }));
    if (!ands.length) return {};
    return ands.length === 1 ? ands[0] : { $or: ands };
  }

  /** The filter bar's raw clause holds a Mongo query document on this database. */
  private rawFilter(f: SqlFilter): Doc {
    let v: unknown;
    try {
      v = parseShellValue(f.sql.trim(), this.bson);
    } catch (e) {
      throw new StudioError(`Invalid Mongo filter: ${(e as Error).message}`);
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new StudioError("A Mongo filter must be a document, e.g. { views: { $gt: 100 } }");
    const check = (x: unknown) => {
      if (Array.isArray(x)) x.forEach(check);
      else if (x && typeof x === "object" && !(x as { _bsontype?: string })._bsontype && !(x instanceof Date) && !(x instanceof RegExp)) {
        for (const [k, val] of Object.entries(x)) {
          if (FORBIDDEN_OPERATORS.has(k)) throw new StudioError(`${k} (server-side JavaScript) is not allowed in filters`);
          check(val);
        }
      }
    };
    check(v);
    return v as Doc;
  }

  private textMatch(c: ColumnMetadata, source: string, options: string): Doc {
    const path = c.databasePath;
    const g = this.group(c);
    if (!isOid(c) && (g === "string" || g === "enum" || typeName(c) === "array")) {
      return { [path]: { $regex: source, $options: options } };
    }
    // Numbers, ObjectIds, dates: match against the value's text form, like CAST(... AS TEXT) in SQL.
    return {
      $expr: {
        $regexMatch: {
          input: { $convert: { input: `$${path}`, to: "string", onError: "", onNull: "" } },
          regex: source,
          options,
        },
      },
    };
  }

  private condition(m: EntityMetadata, f: ColumnFilter): Doc {
    const c = this.column(m, f.column);
    const path = c.databasePath;
    const value = f.value;
    const str = value === null || value === undefined ? "" : String(value);
    // MongoDB dates always carry a time, so `today` is local midnight as a full date
    const relative = (v: unknown) => {
      if (this.group(c) !== "datetime") return v;
      try {
        return relativeDate(v) ?? v;
      } catch (e) {
        throw new StudioError(`${(e as Error).message} (${c.databasePath})`);
      }
    };
    const val = () => this.coerce(c, relative(value));
    // MongoDB dates always carry a time: a plain date means that whole (local) day, as the grid shows it
    const day = ["=", "!=", ">", ">=", "<", "<="].includes(f.operator) ? wholeDay({ name: "datetime", group: this.group(c) }, relativeDay(value) ?? value) : undefined;
    if (day) {
      const range: Record<string, Doc> = {
        "=": { [path]: { $gte: day.start, $lt: day.end } },
        "!=": { $or: [{ [path]: { $lt: day.start } }, { [path]: { $gte: day.end } }] },
        ">": { [path]: { $gte: day.end } },
        ">=": { [path]: { $gte: day.start } },
        "<": { [path]: { $lt: day.start } },
        "<=": { [path]: { $lt: day.end } },
      };
      return range[f.operator];
    }
    switch (f.operator) {
      case "is null":
        return { [path]: null };
      case "is not null":
        return { [path]: { $ne: null } };
      // text: missing, null or ""; other types: missing or null
      case "is empty":
        return this.group(c) === "string" ? { [path]: { $in: [null, ""] } } : { [path]: null };
      case "is not empty":
        return this.group(c) === "string" ? { [path]: { $nin: [null, ""] } } : { [path]: { $ne: null } };
      case "contains":
        return this.textMatch(c, escapeRegex(str), "i");
      case "not contains":
        return { $nor: [this.textMatch(c, escapeRegex(str), "i")] };
      case "starts with":
        return this.textMatch(c, "^" + escapeRegex(str), "i");
      case "ends with":
        return this.textMatch(c, escapeRegex(str) + "$", "i");
      case "like":
        return this.textMatch(c, likeToRegex(str), "s");
      case "in":
      case "not in": {
        const list = Array.isArray(value) ? value : str.split(",").map((s) => s.trim()).filter(Boolean);
        // On an array field $in / $nin test its elements, so each item is an element, not a whole array.
        const item = typeName(c) === "array" ? (v: unknown) => this.element(v) : (v: unknown) => this.coerce(c, relative(v));
        const days = list.map((v) => (typeName(c) === "array" ? undefined : wholeDay({ name: "datetime", group: this.group(c) }, relativeDay(v) ?? v)));
        if (days.some(Boolean)) {
          // as with "=": a date is that whole day
          const any = [
            ...days.flatMap((d) => (d ? [{ [path]: { $gte: d.start, $lt: d.end } }] : [])),
            { [path]: { $in: list.filter((_, i) => !days[i]).map(item) } },
          ];
          return { [f.operator === "in" ? "$or" : "$nor"]: any };
        }
        // $nin also matches documents where the field is null or missing, like the SQL adapter
        return { [path]: { [f.operator === "in" ? "$in" : "$nin"]: list.map(item) } };
      }
      case "between": {
        const [lo, hi] = rangeBounds(value);
        // the same as >= and <=, so whole days and relative dates work here too
        const end = (operator: ">=" | "<=", v: ColumnFilter["value"]) => (v === null ? {} : (this.condition(m, { ...f, operator, value: v })[path] as Doc));
        return { [path]: { ...end(">=", lo), ...end("<=", hi) } };
      }
      case "=": {
        const same = this.alike(c, val(), str);
        return { [path]: same.length > 1 ? { $in: same } : same[0] };
      }
      case "!=":
        // $ne alone also matches a missing or null field: leave those out, as the SQL databases do
        return { [path]: { $nin: [...this.alike(c, val(), str), null] } };
      case ">":
        return { [path]: { $gt: val() } };
      case ">=":
        return { [path]: { $gte: val() } };
      case "<":
        return { [path]: { $lt: val() } };
      case "<=":
        return { [path]: { $lte: val() } };
      default:
        throw new StudioError(`Unsupported operator "${(f as ColumnFilter).operator}"`);
    }
  }

  /** Full-table search: OR of case-insensitive `contains` over text-like fields. */
  private searchFilter(m: EntityMetadata, term: string): Doc | null {
    const needle = term.trim();
    if (!needle) return null;
    const numeric = /^-?\d+(\.\d+)?$/.test(needle);
    const cols = m.columns
      .filter((c) => {
        const g = this.group(c);
        return g === "string" || g === "enum" || typeName(c) === "array" || (g === "numeric" && numeric);
      })
      .slice(0, 64);
    if (!cols.length) return null;
    return { $or: cols.map((c) => this.textMatch(c, escapeRegex(needle), "i")) };
  }

  /* ---------- reading ---------- */

  async query(d: QueryDetails, { count = d.count !== false, limit, budget }: { count?: boolean; limit?: number; whole?: boolean; budget?: Budget } = {}): Promise<QueryResult> {
    if (d.joins?.length) throw new StudioError("Joined columns aren't available for MongoDB");
    const m = this.meta(d.table);
    const { pageSize, offset } = pageOf(d, limit);
    const parts: Doc[] = [];
    if (d.filter && d.filter.filters.length) {
      const f = this.buildFilter(m, d.filter);
      if (Object.keys(f).length) parts.push(f);
    }
    const search = d.search ? this.searchFilter(m, d.search) : null;
    if (search) parts.push(search);
    const filter: Doc = parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { $and: parts };

    const sort: Doc = {};
    for (const s of sortTerms(d.sortOrder)) sort[this.column(m, s.column).databasePath] = s.direction === "desc" ? -1 : 1;
    // Stable pagination: fall back to the primary key (_id).
    for (const pk of m.primaryColumns) if (!(pk.databasePath in sort)) sort[pk.databasePath] = 1;

    // Search gets the same 5 s budget as on SQL databases, enforced by the server.
    const limits = search ? { maxTimeMS: SEARCH_TIMEOUT_MS } : {};
    const coll = this.collection(m);
    const name = shellCollection(m.tableName);
    const findText = `${name}.find(${shellStringify(filter)}).sort(${shellStringify(sort)}).skip(${offset}).limit(${pageSize})`;
    const countText = `${name}.countDocuments(${shellStringify(filter)})`;
    const started = Date.now();
    // the server ends a count that takes longer than the page may wait for it
    const within = search ? 0 : Math.min(Number(d.countWithin) || 0, 60_000);
    let counting = false;
    const counted = (): Promise<number> =>
      this.track(countText, () => coll.countDocuments(filter, within > 0 ? { maxTimeMS: Math.ceil(within) } : limits)).catch((e) => {
        if (!(within > 0) || !isTooLong(e)) throw e;
        counting = true;
        return -1;
      });
    try {
      if (d.rows === false) return { rows: [], filteredRowCount: await counted(), sql: countText, durationMs: Date.now() - started };
      const [docs, total] = await Promise.all([
        this.track(findText, async () => {
          const cursor = coll.find(filter, { sort, skip: offset, limit: pageSize, allowDiskUse: true, ...limits });
          return budget ? keep(cursor, budget) : cursor.toArray();
        }),
        count ? counted() : -1,
      ]);
      return {
        rows: await inTurns(docs, (doc) => this.hydrate(m, doc)),
        filteredRowCount: total,
        ...(counting ? { counting: true as const } : {}),
        sql: findText,
        durationMs: Date.now() - started,
      };
    } catch (e) {
      if (isTooLong(e)) throw new StudioError(SEARCH_TIMEOUT_MESSAGE, findText);
      throw new StudioError((e as Error).message, findText);
    }
  }

  /** One aggregation: counts, distinct values, range and most common values of a field. */
  async columnStats(d: { table: string; column: string; filter?: FilterGroup; search?: string }): Promise<ColumnStats> {
    const m = this.meta(d.table);
    const c = this.column(m, d.column);
    const group = this.group(c);
    const parts: Doc[] = [];
    if (d.filter && d.filter.filters.length) {
      const f = this.buildFilter(m, d.filter);
      if (Object.keys(f).length) parts.push(f);
    }
    const search = d.search ? this.searchFilter(m, d.search) : null;
    if (search) parts.push(search);
    const match: Doc = parts.length === 0 ? {} : parts.length === 1 ? parts[0] : { $and: parts };
    const path = c.databasePath;
    const field = "$" + path;
    const groupable = !["json", "binary"].includes(group);
    const comparable = groupable && group !== "boolean";
    const present = { [path]: { $ne: null } };
    const summary: Doc = { _id: null, rows: { $sum: 1 }, nonnull: { $sum: { $cond: [{ $eq: [{ $ifNull: [field, null] }, null] }, 0, 1] } } };
    if (comparable) Object.assign(summary, { min: { $min: field }, max: { $max: field } });
    const facets: Doc = { summary: [{ $group: summary }] };
    if (groupable) {
      facets.distinct = [{ $match: present }, { $group: { _id: field } }, { $count: "n" }];
      facets.top = [{ $match: present }, { $group: { _id: field, n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: 10 }];
    }
    const read = async (parts: Doc): Promise<Doc> => {
      const pipeline = [{ $match: match }, { $facet: parts }];
      const text = `${shellCollection(m.tableName)}.aggregate(${shellStringify(pipeline)})`;
      try {
        return ((await this.track(text, () => this.collection(m).aggregate(pipeline, { maxTimeMS: SEARCH_TIMEOUT_MS, allowDiskUse: true }).toArray())) as Doc[])[0];
      } catch (e) {
        throw new StudioError(isTooLong(e) ? STATS_TIMEOUT_MESSAGE : (e as Error).message, text);
      }
    };
    let partial = false;
    const out = await read(facets).catch((e) => {
      if (!groupable || e.message !== STATS_TIMEOUT_MESSAGE) throw e;
      partial = true;
      return read({ summary: facets.summary });
    });
    const s = ((out.summary as Doc[])[0] ?? {}) as Doc;
    const value = (v: unknown) => v ?? null;
    const rows = Number(s.rows ?? 0);
    return {
      rows,
      nulls: rows - Number(s.nonnull ?? 0),
      distinct: groupable && !partial ? Number(((out.distinct as Doc[])[0] as Doc | undefined)?.n ?? 0) : null,
      ...(comparable ? { min: value(s.min), max: value(s.max) } : {}),
      top: groupable && !partial ? (out.top as Doc[]).map((t) => ({ value: value(t._id), count: Number(t.n) })) : [],
      ...(partial ? { partial: true as const } : {}),
    };
  }

  async count(tables?: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    const metas = this.dataSource.entityMetadatas.filter((m) => !tables || tables.includes(this.ids.of(m)));
    await Promise.all(
      metas.map(async (m) => {
        try {
          out[this.ids.of(m)] = await this.track(`${shellCollection(m.tableName)}.estimatedDocumentCount()`, () => this.collection(m).estimatedDocumentCount());
        } catch {
          out[this.ids.of(m)] = -1;
        }
      }),
    );
    return out;
  }

  /** Collection sizes from their metadata (estimatedDocumentCount reads no documents). */
  async rowEstimates(): Promise<RowEstimates> {
    const counts = await this.count();
    return { rows: Object.fromEntries(Object.entries(counts).filter(([, n]) => n >= 0)), exact: false };
  }

  private async reload(m: EntityMetadata, id: unknown) {
    const pk = m.primaryColumns[0];
    const filter = { [pk.databasePath]: id };
    const doc = await this.track(`${shellCollection(m.tableName)}.findOne(${shellStringify(filter)})`, () => this.collection(m).findOne(filter));
    return this.hydrate(m, doc);
  }

  /* ---------- writing (through TypeORM so listeners/subscribers run) ---------- */

  private assertWritable(m: EntityMetadata) {
    if (m.tableType === "view") throw new StudioError(`${m.name} is a view and cannot be modified`);
    if (m.primaryColumns.length !== 1) throw new StudioError(`${m.name} has no single primary key; it is read-only in Studio`);
  }

  private pkValue(m: EntityMetadata, row: Record<string, unknown>) {
    const pk = m.primaryColumns[0];
    if (!(pk.databasePath in row) || row[pk.databasePath] === null) throw new StudioError(`Row is missing primary key ${pk.databasePath}`);
    return this.coerce(pk, row[pk.databasePath]);
  }

  /** The values as they are written (numbers, booleans, dates, ObjectIds…), for the Console's shell text. */
  private typed(m: EntityMetadata, values: Record<string, unknown>) {
    return Object.fromEntries(Object.entries(values).map(([name, raw]) => [name, this.coerce(this.column(m, name), raw)]));
  }

  private apply(m: EntityMetadata, entity: ObjectLiteral, values: Record<string, unknown>) {
    for (const [name, raw] of Object.entries(values)) {
      const c = this.column(m, name);
      let v = this.coerce(c, raw);
      // a field that holds a Decimal128 keeps doing so, with the digits as typed
      if (typeof v === "number" && Number.isFinite(v) && (c.getEntityValue(entity) as { _bsontype?: string } | null)?._bsontype === "Decimal128") {
        v = this.lib.Decimal128.fromString(String(raw).trim());
      }
      c.setEntityValue(entity, v);
    }
    return entity;
  }

  /** A document exactly as it is stored: numbers keep their type, which reading them for the grid drops. */
  private async image(m: EntityMetadata, id: unknown): Promise<Doc | null> {
    const filter = { [m.primaryColumns[0].databasePath]: id };
    return this.collection(m).findOne(filter, { promoteValues: false, promoteLongs: false, bsonRegExp: true }) as Promise<Doc | null>;
  }

  /**
   * Save several documents, or none. MongoDB transactions need a replica set and TypeORM does not drive
   * them, so when one document can't be saved, those written before it are put back as they were, except
   * where someone else has changed them since.
   */
  private async allOrNone<T>(m: EntityMetadata, work: (write: Write) => Promise<T>): Promise<T> {
    const text = (d: Doc | null) => d && JSON.stringify(this.lib.BSON.EJSON.serialize(d, { relaxed: false }));
    const same = (a: Doc | null, b: Doc | null) => text(a) === text(b);
    const written: { id: unknown; before: Doc | null; after?: Doc | null }[] = [];
    try {
      return await work(async (id, save, saved) => {
        const known = id !== null && id !== undefined;
        const one: (typeof written)[number] = { id, before: known ? await this.image(m, id) : null };
        written.push(one);
        try {
          return await save();
        } finally {
          one.id = known ? id : saved?.();
          // it can be stored even though this failed: a listener that runs after the save may have thrown
          if ((one.id ?? null) !== null) one.after = await this.image(m, one.id).catch(() => undefined);
        }
      });
    } catch (e) {
      nameFailedRules(e);
      const key = m.primaryColumns[0].databasePath;
      const left: unknown[] = [];
      for (const { id, before, after } of written.reverse()) {
        if ((id ?? null) === null || (after !== undefined && same(before, after))) continue;
        try {
          if (after === undefined || !same(await this.image(m, id), after)) left.push(id);
          else if (before) await this.track(`${shellCollection(m.tableName)}.replaceOne(${shellStringify({ [key]: id })}, …)`, () => this.collection(m).replaceOne({ [key]: id }, before));
          else await this.track(`${shellCollection(m.tableName)}.deleteMany(${shellStringify({ [key]: id })})`, () => this.collection(m).deleteMany({ [key]: id }));
        } catch {
          left.push(id);
        }
      }
      if (!left.length) throw e;
      const ids = left.slice(0, 5).map((id) => describeKey({ [key]: String(id) })).join(", ") + (left.length > 5 ? ` and ${left.length - 5} more` : "");
      throw new StudioError(`${(e as Error).message}. ${left.length === 1 ? "One document" : `${left.length} documents`} of this save may be stored already and could not be put back: ${ids}`);
    }
  }

  async insert(table: string, rows: Record<string, unknown>[], existing?: "update") {
    return { rows: (await this.save(table, { rows, existing })).inserted };
  }

  async update(table: string, updates: NonNullable<SaveDetails["updates"]>) {
    return { rows: (await this.save(table, { updates })).updated };
  }

  async delete(table: string, rows: Record<string, unknown>[], asLoaded = false) {
    return { affected: (await this.save(table, { deletes: rows, asLoaded })).affected };
  }

  /** New documents, edits and deletions: all of them are stored, or none. Everything that can be is checked before the first write. */
  async save(table: string, { existing, asLoaded, ...given }: SaveDetails) {
    const rows = given.rows ?? [], updates = given.updates ?? [], deletes = given.deletes ?? [];
    const m = this.meta(table);
    this.assertWritable(m);
    assertSaved(m.columns, rows, "insert", (c) => c.databasePath);
    assertSaved(m.columns, updates.map((u) => u.changes), "update", (c) => c.databasePath);
    return namingRow(async (busy) => {
      const insert = await this.insertDocs(m, rows, busy, existing);
      const update = await this.updateDocs(m, updates, busy);
      const remove = await this.deleteDocs(m, deletes, asLoaded === true);
      return this.allOrNone(m, async (write) => ({ inserted: await insert(write), updated: await update(write), affected: await remove() }));
    });
  }

  private async insertDocs(m: EntityMetadata, rows: Record<string, unknown>[], busy: { at?: SentRow }, existing?: "update") {
    const repo = this.dataSource.getMongoRepository(m.target);
    const pk = m.primaryColumns[0];
    const out: Record<string, unknown>[] = [];
    const given = rows.map((row) => {
      const clean = Object.fromEntries(
        Object.entries(row).filter(([k, v]) => v !== undefined && (v !== "" || this.group(this.column(m, k)) === "string")),
      );
      if (pk.isObjectId && clean[pk.databasePath] === "") delete clean[pk.databasePath];
      return clean;
    });
    if (existing !== "update") {
      const keys = given.filter((r) => (r[pk.databasePath] ?? null) !== null);
      const ids = keys.map((r) => this.pkValue(m, r));
      const seen = new Set((await this.collection(m).find({ [pk.databasePath]: { $in: ids } } as never, { projection: { [pk.databasePath]: 1 } }).toArray()).map((d) => String((d as Record<string, unknown>)[pk.databasePath])));
      const taken = keys.filter((_, i) => seen.has(String(ids[i])) || !seen.add(String(ids[i])));
      if (taken.length) throw new RowExists(m.name, taken.map((r) => ({ [pk.databasePath]: r[pk.databasePath] })));
    }
    return async (write: Write) => {
      for (const [index, clean] of given.entries()) {
        busy.at = { in: "rows", index };
        const entity = this.apply(m, repo.create(), clean);
        const saved = await write(
          pk.getEntityValue(entity),
          () => this.track(`${shellCollection(m.tableName)}.insertOne(${shellStringify(this.typed(m, clean))})`, () => repo.save(entity)),
          () => pk.getEntityValue(entity),
        );
        out.push(await this.reload(m, pk.getEntityValue(saved)));
      }
      busy.at = undefined;
      return out;
    };
  }

  private async updateDocs(m: EntityMetadata, updates: NonNullable<SaveDetails["updates"]>, busy: { at?: SentRow }) {
    const repo = this.dataSource.getMongoRepository(m.target);
    const pk = m.primaryColumns[0];
    if (updates.some((u) => pk.databasePath in u.changes)) throw new StudioError(`${pk.databasePath} can't be changed on MongoDB documents`);
    // every document is checked before any is changed
    const conflicts: string[] = [];
    for (const u of updates) {
      if (!u.original || typeof u.original !== "object" || !Object.keys(u.changes).length) continue;
      const id = this.pkValue(m, u.row);
      const now = await this.reload(m, id);
      if (!now) throw new StudioError(`Row no longer exists in ${m.name}`);
      const changed = Object.keys(u.changes).filter((k) => k in u.original! && !sameSentValue((now as Record<string, unknown>)[k], u.original![k]));
      if (changed.length) conflicts.push(`${describeKey({ [pk.databasePath]: u.row[pk.databasePath] })} (${changed.join(", ")})`);
    }
    if (conflicts.length) {
      throw new EditConflict(
        `Not saved: ${conflicts.length === 1 ? "a document" : `${conflicts.length} documents`} of ${m.name} changed since you loaded ${conflicts.length === 1 ? "it" : "them"}: ${conflicts.join("; ")}.`,
      );
    }
    const ids: unknown[] = [];
    return async (write: Write) => {
      for (const [index, u] of updates.entries()) {
        busy.at = { in: "updates", index };
        const id = this.pkValue(m, u.row);
        ids.push(id);
        if (!Object.keys(u.changes).length) continue;
        const filter = { [pk.databasePath]: id };
        const text = `${shellCollection(m.tableName)}.updateOne(${shellStringify(filter)}, { $set: ${shellStringify(this.typed(m, u.changes))} })`;
        await write(id, () => this.track(text, async () => {
          // Load → change → save, so @UpdateDateColumn, @VersionColumn, listeners and subscribers behave as in the app.
          const entity = await repo.findOne({ where: filter } as never);
          if (!entity) throw new StudioError(`Row no longer exists in ${m.name}`);
          await repo.save(this.apply(m, entity, u.changes));
        }));
      }
      busy.at = undefined;
      return this.readBack(m, ids);
    };
  }

  /** The documents just saved, as they are now, in the order of `ids`. */
  private async readBack(m: EntityMetadata, ids: unknown[]): Promise<Record<string, unknown>[]> {
    const key = m.primaryColumns[0].databasePath;
    const name = (id: unknown) => `${typeof id} ${String(id)}`;
    const found = new Map<string, Doc>();
    for (let i = 0; i < ids.length; i += 500) {
      const filter = { [key]: { $in: ids.slice(i, i + 500) } };
      const docs = await this.track(`${shellCollection(m.tableName)}.find(${shellStringify(filter)})`, () => this.collection(m).find(filter).toArray());
      for (const doc of docs) found.set(name(doc[key]), doc);
    }
    const rows: Record<string, unknown>[] = [];
    for (const id of ids) {
      const doc = found.get(name(id));
      rows.push(doc ? this.hydrate(m, doc) : await this.reload(m, id));
    }
    return rows;
  }

  private async deleteDocs(m: EntityMetadata, rows: Record<string, unknown>[], asLoaded: boolean) {
    const pk = m.primaryColumns[0];
    const conflicts: string[] = [];
    for (const row of asLoaded ? rows : []) {
      const changed = changedColumns((await this.reload(m, this.pkValue(m, row))) as Record<string, unknown> | null, row);
      if (changed) conflicts.push(`${describeKey({ [pk.databasePath]: row[pk.databasePath] })}${changed}`);
    }
    if (conflicts.length) throw notDeleted(m.name, conflicts);
    const filter = { [pk.databasePath]: { $in: rows.map((r) => this.pkValue(m, r)) } };
    return async () => {
      if (!rows.length) return 0;
      const res = await this.track(`${shellCollection(m.tableName)}.deleteMany(${shellStringify(filter)})`, () => this.collection(m).deleteMany(filter));
      return res.deletedCount;
    };
  }

  /* ---------- query console (mongosh subset) ---------- */

  private parse(text: string): ShellCommand[] {
    const commands = parseShell(text, this.bson).map((c) => this.normalize(c));
    for (const c of commands) {
      if (c.collection === null && !DB_METHODS.has(c.method)) {
        throw new ShellParseError(`Unsupported database method db.${c.method}() (try ${[...DB_METHODS].join(", ")})`, c.from, c.to);
      }
      if (c.collection !== null && !COLLECTION_METHODS.has(c.method)) {
        throw new ShellParseError(`Unsupported collection method .${c.method}()`, c.from, c.to);
      }
      c.chain.forEach((link, i) => {
        if (!CURSOR_METHODS.has(c.method) || !CHAIN_METHODS.has(link.name)) {
          throw new ShellParseError(`.${link.name}() can't follow .${c.method}()`, link.from, link.from + link.name.length);
        }
        if (link.name === "explain" && i !== c.chain.length - 1) {
          throw new ShellParseError(".explain() must come last", link.from, link.from + link.name.length);
        }
      });
    }
    return commands;
  }

  /**
   * mongosh forms with another name here: count() and getIndexes() on a collection, and
   * find(filter).count(), which counts the whole match like mongosh (skip and limit don't apply).
   */
  private normalize(c: ShellCommand): ShellCommand {
    if (c.collection === null) return c;
    if (COLLECTION_ALIASES[c.method]) return { ...c, method: COLLECTION_ALIASES[c.method] };
    const last = c.chain[c.chain.length - 1];
    if (c.method === "find" && last && last.name === "count") {
      return { ...c, method: "countDocuments", args: [c.args[0] ?? {}], chain: [] };
    }
    return c;
  }

  async raw(sql: string) {
    const started = Date.now();
    let commands: ShellCommand[];
    try {
      commands = this.parse(sql);
    } catch (e) {
      throw new StudioError((e as Error).message, sql);
    }
    if (!commands.length) throw new StudioError("Nothing to run. Try db.getCollectionNames()", sql);
    let last: { rows: Doc[]; rowCount: number; note?: string } = { rows: [], rowCount: 0 };
    for (const c of commands) {
      const text = sql.slice(c.from, c.to);
      try {
        last = await this.track(text, () => this.run(c));
      } catch (e) {
        throw new StudioError((e as Error).message, text);
      }
    }
    return { ...last, durationMs: Date.now() - started };
  }

  private async run(c: ShellCommand): Promise<{ rows: Doc[]; rowCount: number; note?: string }> {
    const db = this.db();
    const asRows = (v: unknown): Doc[] =>
      Array.isArray(v) ? v.map((x) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Doc) : { value: x })) : v && typeof v === "object" ? [v as Doc] : [{ value: v }];
    if (c.collection === null) {
      switch (c.method) {
        case "getCollectionNames": {
          const list = await db.listCollections({}, { nameOnly: true }).toArray();
          const rows = list.map((x) => ({ name: x.name })).sort((a, b) => a.name.localeCompare(b.name));
          return { rows, rowCount: rows.length };
        }
        case "getCollectionInfos": {
          const rows = (await db.listCollections((c.args[0] as Doc) ?? {}).toArray()) as Doc[];
          return { rows, rowCount: rows.length };
        }
        case "getName":
          return { rows: [{ name: (db as unknown as { databaseName: string }).databaseName }], rowCount: 0 };
        case "stats":
          return { rows: [await db.command({ dbStats: 1 })], rowCount: 0 };
        case "createCollection":
          return { rows: [await db.command({ create: c.args[0], ...((c.args[1] as Doc) ?? {}) })], rowCount: 0 };
        case "adminCommand": {
          const admin = (db as unknown as { admin(): { command(d: Doc): Promise<Doc> } }).admin();
          return { rows: [await admin.command(c.args[0] as Doc)], rowCount: 0 };
        }
        default:
          return { rows: [await db.command(c.args[0] as Doc)], rowCount: 0 };
      }
    }
    const coll = db.collection(c.collection);
    // mongosh: find(filter, projection, options); the Node driver: find(filter, { projection, ...options }).
    if ((c.method === "find" || c.method === "findOne") && c.args.length > 1) {
      const [filter, projection, options] = c.args;
      c = { ...c, args: [filter ?? {}, { ...((options as Doc) ?? {}), ...(projection ? { projection } : {}) }] };
    }
    if (CURSOR_METHODS.has(c.method)) {
      let cursor = (coll[c.method] as (...a: unknown[]) => Cursor).apply(coll, c.args);
      let limited = false;
      for (const link of c.chain) {
        if (link.name === "toArray" || link.name === "pretty") continue;
        if (link.name === "explain") {
          // the query plan instead of the documents (verbosity as in mongosh, default queryPlanner)
          const plan = await (cursor as unknown as { explain(v?: unknown): Promise<Doc> }).explain(link.args[0] ?? "queryPlanner");
          return { rows: [plan], rowCount: 0 };
        }
        const name = link.name === "projection" ? "project" : link.name;
        if (name === "limit") limited = true;
        const fn = (cursor as unknown as Record<string, (...a: unknown[]) => Cursor>)[name];
        if (typeof fn !== "function") throw new StudioError(`.${link.name}() is not supported here`);
        cursor = fn.apply(cursor, link.args);
      }
      // Never stream an unbounded collection into the browser.
      if (!limited) cursor = cursor.limit(MAX_RAW_ROWS + 1);
      const budget = new Budget();
      const docs = await keep(cursor, budget);
      if (budget.cut) return { rows: docs, rowCount: docs.length, note: `These are the first ${docs.length.toLocaleString("en-US")} documents: more would take too much memory` };
      if (limited || docs.length <= MAX_RAW_ROWS) return { rows: docs, rowCount: docs.length };
      return { rows: docs.slice(0, MAX_RAW_ROWS), rowCount: MAX_RAW_ROWS, note: `There are more than ${MAX_RAW_ROWS.toLocaleString("en-US")} documents: these are the first. Add .limit(n) to get others` };
    }
    const result = await (coll[c.method] as (...a: unknown[]) => Promise<unknown>).apply(coll, c.args);
    if (c.method === "indexes" || c.method === "listIndexes") {
      const list = Array.isArray(result) ? result : await (result as { toArray(): Promise<Doc[]> }).toArray();
      return { rows: list as Doc[], rowCount: (list as Doc[]).length };
    }
    if (c.method === "countDocuments" || c.method === "estimatedDocumentCount") return { rows: [{ count: result }], rowCount: 0 };
    if (c.method === "distinct") return { rows: asRows(result), rowCount: (result as unknown[]).length };
    if (c.method === "findOne") return { rows: result ? [result as Doc] : [], rowCount: result ? 1 : 0 };
    // Write results (insertOne, updateMany, deleteMany…) report what they changed.
    const r = (result ?? {}) as Doc;
    const affected = Number(r.insertedCount ?? 0) + Number(r.modifiedCount ?? 0) + Number(r.deletedCount ?? 0) + Number(r.upsertedCount ?? 0);
    if (c.method.startsWith("findOneAnd")) {
      const doc = (r as { value?: Doc }).value !== undefined ? (r as { value?: Doc }).value : (r as Doc);
      return { rows: doc ? [doc] : [], rowCount: doc ? 1 : 0 };
    }
    if (typeof result !== "object" || result === null) return { rows: [{ result }], rowCount: 0 };
    if ("insertedId" in r) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: affected || Number(r.matchedCount ?? 0) };
  }

  /* ---------- editor support ---------- */

  sqlSchema() {
    const namespace: Record<string, string[]> = {};
    for (const m of this.dataSource.entityMetadatas) namespace[m.tableName] = m.columns.map((c) => c.databasePath);
    return { dialect: "mongodb", namespace, entities: Object.fromEntries(this.dataSource.entityMetadatas.map((m) => [this.ids.of(m), m.tableName])) };
  }

  /** MongoDB commands have no SQL plan to show. */
  explainSupport(): null {
    return null;
  }

  async explainPlans(_sql: string, _analyze: boolean): Promise<never> {
    throw new StudioError("Explain is not available for MongoDB");
  }

  /** The collection's indexes (besides the one on _id). */
  async structure(entity: string): Promise<TableStructure> {
    const m = this.meta(entity);
    const base = { primaryKey: ["_id"], uniques: [], checks: [], exclusions: [] };
    let list: { name?: string; key: Record<string, unknown>; unique?: boolean; partialFilterExpression?: unknown; weights?: Record<string, number>; expireAfterSeconds?: number }[];
    try {
      list = (await this.collection(m).indexes()) as unknown as typeof list;
    } catch (e) {
      // a collection that doesn't exist yet has no indexes
      if ((e as { codeName?: string }).codeName === "NamespaceNotFound") return { ...base, indexes: [], note: `The collection ${m.tableName} doesn't exist yet.` };
      if ((e as { codeName?: string }).codeName === "CommandNotSupportedOnView") return { ...base, indexes: [], note: "A view has no indexes or constraints of its own." };
      throw new StudioError((e as Error).message);
    }
    const indexes = list
      .filter((i) => i.name !== "_id_")
      .map((i) => {
        const kinds = Object.values(i.key);
        const kind = kinds.includes("text") ? ("fulltext" as const) : kinds.some((k) => k === "2dsphere" || k === "2d") ? ("spatial" as const) : undefined;
        return {
          name: i.name ?? "",
          // ascending keys by name; others with their direction or type, as in mongosh
          columns: Object.entries(i.key).flatMap(([k, v]) => {
            // a text index has names of its own for its fields, and lists them as its weights
            if (k === "_ftsx") return [];
            if (k === "_fts" && i.weights) return Object.keys(i.weights).map((name) => `${name} (text)`);
            return v === 1 ? k : `${k} (${String(v)})`;
          }),
          unique: !!i.unique,
          ...(kind ? { kind } : {}),
          ...(typeof i.expireAfterSeconds === "number" ? { expireAfterSeconds: i.expireAfterSeconds } : {}),
          ...(i.partialFilterExpression ? { where: JSON.stringify(i.partialFilterExpression) } : {}),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return { ...base, indexes };
  }

  /** Parse-only diagnostics: nothing is sent to the server. */
  async lint(sql: string) {
    if (sql.length > 50_000) return { diagnostics: [] };
    try {
      this.parse(sql);
      return { diagnostics: [] };
    } catch (e) {
      const err = e as ShellParseError;
      const from = Math.min(err.offset ?? 0, sql.length);
      const to = Math.max(from + 1, Math.min(err.end ?? from + 1, sql.length));
      return { diagnostics: [{ from, to, message: err.message, severity: "error" as const }] };
    }
  }
}
