/**
 * Wire contract between the Studio UI and the backend ("BFF").
 *
 * Modelled on the contract recovered from @prisma/studio-core
 * (Adapter: introspect / query / insert / update / delete / raw, with
 * FilterGroup trees, SortOrderItem lists and a filtered row count),
 * but introspection is driven by TypeORM entity metadata instead of the
 * database catalog, so entity names and relations are first-class.
 */

import type { InsightSort } from "./insights";

export type DataTypeGroup =
  | "string"
  | "numeric"
  | "boolean"
  | "datetime"
  | "time"
  | "json"
  | "enum"
  | "binary"
  | "raw";

export interface StudioColumn {
  /** Database column name (rows are keyed by this). */
  name: string;
  /** Entity property path, e.g. `profile.bio` for embedded columns. */
  propertyPath: string;
  type: string;
  /** The database's own name for the type (int4, varchar, timestamp…), as Prisma Studio shows it. */
  dbType: string;
  group: DataTypeGroup;
  isArray: boolean;
  nullable: boolean;
  isPrimary: boolean;
  isGenerated: boolean;
  generationStrategy: string | null;
  /** Created/updated/deleted-date, version or generated columns are filled by TypeORM. */
  isManaged: boolean;
  /** `@DeleteDateColumn()`: a row where it is set is soft-deleted. */
  isDeleteDate: boolean;
  /** False for `insert: false` in the entity and for computed columns: a new row can't set it. */
  isInsertable: boolean;
  /** False for `update: false` in the entity and for computed columns: a saved row keeps its value. */
  isUpdatable: boolean;
  /** `select: false` in the entity, as for password hashes: the UI hides the values until asked to show them. */
  isMasked: boolean;
  /** The entity has a `transformer` for it: values are what that shows, whatever the column's type. */
  hasTransformer?: boolean;
  /** The transformer shows a boolean, date or time as something else (yes, 31/01/2024), which is edited as text. */
  shownAsText?: boolean;
  defaultValue: string | null;
  enumValues: string[];
  /** For the column that says which entity a row is (table inheritance): the entity of each value. */
  entities?: Record<string, string>;
  length: string | null;
  /** Digits in all and after the point, where the entity says so: 4 and 2 for `decimal(4,2)`. */
  precision?: number;
  scale?: number;
  /** Foreign key target when this column is a relation's join column, or has a key of its own (`@ForeignKey()`). */
  fk: {
    entity: string;
    column: string;
    /** The relation it belongs to, if any. */
    relation: string | null;
    /** Every column of the key, this one included, where it has more than one: they point to a row together. */
    key?: { column: string; references: string }[];
  } | null;
  /** The column's comment from the entity (`@Column({ comment })`), or null. */
  comment: string | null;
}

export type RelationKind = "one-to-one" | "one-to-many" | "many-to-one" | "many-to-many";

export interface StudioRelation {
  name: string;
  kind: RelationKind;
  target: string;
  /** Owning-side join columns living in this table: local column -> target column. */
  joinColumns: { column: string; referencedColumn: string }[];
  /**
   * For inverse sides (one-to-many / inverse one-to-one): the columns in the
   * target table that point back at this table.
   */
  inverseJoinColumns: { column: string; referencedColumn: string }[];
  /** For many-to-many: junction entity and its columns. */
  junction: {
    entity: string;
    ownerColumns: { column: string; referencedColumn: string }[];
    inverseColumns: { column: string; referencedColumn: string }[];
  } | null;
}

export interface StudioTable {
  /** Entity name — the stable id used by the UI. */
  id: string;
  tableName: string;
  schema: string | null;
  /** Only for a table of another database than the connection's (`@Entity({ database })`). */
  database?: string;
  kind: "entity" | "view" | "junction" | "closure";
  readOnly: boolean;
  primaryKeys: string[];
  columns: StudioColumn[];
  relations: StudioRelation[];
  /** The entity's comment (`@Entity({ comment })`), or null. */
  comment: string | null;
}

export interface IntrospectResult {
  driver: string;
  database: string | null;
  /** The same for as long as it is the same database on the same server: what the browser keeps settings by. */
  connection: string;
  tables: StudioTable[];
  filterOperators: FilterOperator[];
}

export type FilterOperator =
  | "="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "is null"
  | "is not null"
  | "is empty"
  | "is not empty"
  | "contains"
  | "not contains"
  | "starts with"
  | "ends with"
  | "like"
  | "in"
  | "not in"
  | "between";

export interface ColumnFilter {
  kind: "ColumnFilter";
  id: string;
  column: string;
  operator: FilterOperator;
  value: unknown;
  after: "and" | "or";
}

/** Raw SQL predicate, e.g. `"views" > 100 AND "title" LIKE 'A%'` (disabled in read-only mode). */
export interface SqlFilter {
  kind: "SqlFilter";
  id: string;
  sql: string;
  after: "and" | "or";
}

export interface FilterGroup {
  kind: "FilterGroup";
  id: string;
  filters: (ColumnFilter | FilterGroup | SqlFilter)[];
  after: "and" | "or";
}

export interface SortOrderItem {
  column: string;
  direction: "asc" | "desc";
}

export interface QueryDetails {
  table: string;
  pageIndex: number;
  pageSize: number;
  /** Where the page starts, in rows, in place of `pageIndex * pageSize`. */
  offset?: number;
  sortOrder?: SortOrderItem[];
  filter?: FilterGroup;
  search?: string;
  /**
   * Columns of related rows to show next to each row, as `relation.column` paths
   * (`author.name`, or `author.profile.bio` across several relations). Only
   * to-one relations (many-to-one, one-to-one) can be joined; each is a LEFT JOIN,
   * so rows without a related row stay, with nulls. Filters and sort orders may use
   * the same paths as column names. Rows carry the values under the path.
   */
  joins?: string[];
  /**
   * Also return soft-deleted rows. By default they are left out, as TypeORM's `find` does.
   * (MongoDB always returns them.)
   */
  withDeleted?: boolean;
  /**
   * `false` skips counting the matching rows (filteredRowCount is then -1). The count is a
   * scan of every matching row, so a client that already knows the total for this filter and
   * search can page and re-sort without it.
   */
  count?: boolean;
  /**
   * The most milliseconds that the rows wait for the count, once they are there. If it takes longer, the count is
   * dropped, and the reply says `counting: true` with a filteredRowCount of -1: ask for it with `rows: false`.
   * Without effect in a search, and where the `lateCount` capability is false.
   */
  countWithin?: number;
  /** `false`: only the count, and no rows. */
  rows?: false;
  /** Binary values of more bytes than this come as `{ $studioLarge: <bytes> }`, without their content (SQL databases). */
  largeOver?: number;
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  filteredRowCount: number;
  /** The count took longer than `countWithin`. */
  counting?: true;
  sql: string;
  durationMs: number;
}

/** Every row of a table view (filter, search and sort applied), for download as CSV or JSON. */
export interface ExportResult {
  /** Database column names, in entity order. */
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows matching the filter; more than `rows.length` when `truncated`. */
  total: number;
  /** True when the export stopped at its row limit. */
  truncated: boolean;
}

export type DbObjectType =
  | "view"
  | "materialized-view"
  | "procedure"
  | "function"
  | "trigger"
  | "sequence"
  | "event"
  | "type"
  | "synonym"
  | "assembly"
  | "extension";

/** Something in the database besides tables, read from its catalog. */
export interface DbObject {
  /** Opaque key, unique within the type. */
  id: string;
  type: DbObjectType;
  schema: string | null;
  name: string;
  /** Argument types, where functions can be overloaded: `(integer, text)`. */
  signature: string | null;
  /** The table a trigger or an owned sequence belongs to. */
  parent: string | null;
  /** Short label, e.g. "plpgsql", "CLR" or "disabled". */
  detail: string | null;
}

export interface DbObjectList {
  /** The types this database has. */
  types: DbObjectType[];
  objects: DbObject[];
  /** Types that couldn't be read; the others are still returned. */
  errors: { type: DbObjectType; message: string }[];
  /** True when a type has more objects than one list returns. */
  truncated: boolean;
  /** A starting statement per type that can be created. */
  templates: Partial<Record<DbObjectType, string>>;
}

/** How an object is edited. */
export interface DbObjectEdit {
  /** The statement to start from. */
  sql: string;
  /**
   * - `replace`: the statement replaces the object (CREATE OR REPLACE / CREATE OR ALTER).
   * - `recreate`: Studio drops the object, then runs the statement.
   * - `alter`: the object has no source to edit, so the statement is an ALTER to adapt.
   */
  mode: "replace" | "recreate" | "alter";
  /** What the person editing should know, e.g. that permissions are lost. */
  note: string | null;
}

export interface DbObjectParameter {
  name: string;
  type: string;
  mode: "in" | "out" | "inout";
  default: string | null;
  /**
   * Whether a call may leave the argument out. "unknown" on SQL Server, whose catalog doesn't
   * say which T-SQL parameters have a default.
   */
  optional: boolean | "unknown";
}

/** One argument of a call: a value as text, NULL, or the parameter's default. */
export type DbObjectArgument = { value: string | null } | { useDefault: true };

export interface DbObjectRunResult {
  /** Every result set, in order, each with at most `RUN_MAX_ROWS` rows. */
  sets: Record<string, unknown>[][];
  /** Per result set: whether it had more rows than it holds. */
  truncated: boolean[];
  /** Output parameters, and a T-SQL procedure's return code. */
  out: { name: string; value: unknown }[];
  /**
   * Rows changed, if the database says so: by the last statement on MySQL, MariaDB and SQL
   * Server, by the whole call (triggers included) on PostgreSQL.
   */
  affected: number | null;
  /** What the routine reported as it ran: PostgreSQL notices, T-SQL PRINT and RAISERROR messages. */
  messages: string[];
  /** Whether its changes were rolled back, as asked with `rollback`. */
  rolledBack: boolean;
  durationMs: number;
}

export interface DbObjectDetails extends DbObject {
  definition: string | null;
  /** Why the definition is missing or incomplete (encrypted, .NET code, no permission…). */
  definitionNote: string | null;
  parameters: DbObjectParameter[];
  /** A function's return type. */
  returns: string | null;
  /** Labels can repeat, e.g. one "Used by" per procedure of an assembly. */
  properties: { label: string; value: string }[];
  /** Null when the object can't be edited (encrypted, .NET code…). */
  edit: DbObjectEdit | null;
  /** A statement to fill in that runs a procedure or function. */
  callSql: string | null;
  /**
   * Whether running it may change data. False only where the database enforces it: PostgreSQL
   * functions that are immutable or stable, and SQL Server functions.
   */
  changesData: boolean;
  /** Whether it can run in a transaction that is rolled back afterwards (`rollback`). */
  canRollback: boolean;
  /** The statement that drops it, to show before confirming. */
  dropSql: string;
  /** Whether `cascade` (also drop what depends on it) is available. */
  canCascade: boolean;
}

/** A table's indexes and constraints as the database has them (which may differ from the entities). */
export interface TableStructure {
  primaryKey: string[];
  /** `columns` in the order of the index, with the text of an expression such as `lower(name)`; `include`: those it only carries.
   * `expireAfterSeconds`: of a TTL index of MongoDB, which deletes documents that old. */
  indexes: { name: string; columns: string[]; include?: string[]; unique: boolean; kind?: "fulltext" | "spatial"; where?: string; expireAfterSeconds?: number }[];
  uniques: { name: string; columns: string[] }[];
  checks: { name: string; expression: string }[];
  /** PostgreSQL EXCLUDE constraints. */
  exclusions: { name: string; expression: string }[];
  /** Why the lists are empty, when the database couldn't be asked. */
  note?: string;
}

/** Rows per entity (by name) for the sidebar: catalog estimates, or exact counts where those are cheap. */
export interface RowEstimates {
  rows: Record<string, number>;
  /** True when `rows` are exact counts (SQLite). */
  exact: boolean;
}

/** A column's values under the table view's filter and search. */
export interface ColumnStats {
  /** Rows the filter and search keep. */
  rows: number;
  nulls: number;
  /** Distinct non-null values; null when the database can't count them for this type. */
  distinct: number | null;
  /** Smallest and largest value, for ordered types (numbers, text, dates). */
  min?: unknown;
  max?: unknown;
  /** The most common values, most frequent first (at most 10); left out for JSON and binary columns. */
  top: { value: unknown; count: number }[];
  /** `distinct` and `top` are left out because they took too long. */
  partial?: true;
}

/** What each part means: see the `insert`, `update` and `delete` requests. */
export interface SaveDetails {
  rows?: Record<string, unknown>[];
  existing?: "update";
  updates?: { row: Record<string, unknown>; changes: Record<string, unknown>; original?: Record<string, unknown> }[];
  deletes?: Record<string, unknown>[];
  asLoaded?: boolean;
  /** As for `query`, in the rows of the reply. */
  largeOver?: number;
}

/** `timeZone`: the zone that days (`2026-01-31`, `today`) and times without a zone are in, such as "Asia/Tokyo". Else the server's. */
export type StudioRequest = { timeZone?: string } & (
  | { procedure: "introspect" }
  | { procedure: "count"; tables?: string[] }
  | { procedure: "rows-sql"; table: string; rows: Record<string, unknown>[] }
  | ({ procedure: "query" } & QueryDetails)
  | ({ procedure: "view-sql" } & QueryDetails)
  /** Rows as they are stored: a moment with its microseconds, and a time zone or coordinate system that "query" leaves out. */
  | ({ procedure: "export"; limit?: number } & Omit<QueryDetails, "pageIndex" | "pageSize" | "offset">)
  | {
      procedure: "insert";
      table: string;
      rows: Record<string, unknown>[];
      /**
       * What to do with a row whose primary key is already in the table. Without this, nothing is
       * saved and the error (name "RowExists") says which rows they are; "update" changes them.
       */
      existing?: "update";
    }
  | {
      procedure: "update";
      table: string;
      /**
       * `original`: the values the changed columns had when the row was loaded. With it, the save
       * is refused (error name "EditConflict") if any of them changed since; without it, it overwrites.
       */
      updates: { row: Record<string, unknown>; changes: Record<string, unknown>; original?: Record<string, unknown> }[];
    }
  | {
      procedure: "delete";
      table: string;
      rows: Record<string, unknown>[];
      /**
       * True when `rows` hold more than keys: nothing is deleted (error name "EditConflict") if any
       * of their values changed since.
       */
      asLoaded?: boolean;
    }
  | ({
      /**
       * New rows, edits and deletions of one entity, stored together or not at all. They run in this order.
       * The reply's `former`, where there is one, has what the changed columns of each edit held before, with
       * the digits after the milliseconds, and the offset of a `datetimeoffset`, that a row doesn't show:
       * 2026-01-05T10:11:12.123456Z. A geometry has its coordinate system in front where that isn't the
       * column's: SRID=4326;POINT(1 2), which can be sent too.
       */
      procedure: "save";
      table: string;
    } & SaveDetails)
  /** `runId`: a name of the caller's choice, with which `raw-cancel` can stop it while it runs. */
  | { procedure: "raw"; sql: string; params?: Record<string, unknown>; runId?: string }
  | { procedure: "raw-cancel"; runId: string }
  | { procedure: "sql-schema" }
  | { procedure: "table-ddl"; table: string }
  | { procedure: "sql-lint"; sql: string }
  | {
      /** The plan of each statement, never running it, unless `analyze` runs it in a rolled-back transaction. */
      procedure: "sql-explain";
      sql: string;
      analyze?: boolean;
      /** As for `raw`: `raw-cancel` stops an analysis with it. */
      runId?: string;
    }
  | { procedure: "insights"; since?: number; limit?: number; includeStudio?: boolean; reset?: boolean; sort?: InsightSort }
  | { procedure: "schema-diff" }
  | { procedure: "migrations" }
  | { procedure: "table-structure"; table: string }
  | { procedure: "row-estimates" }
  | { procedure: "column-stats"; table: string; column: string; filter?: FilterGroup; search?: string; withDeleted?: boolean }
  | { procedure: "db-objects" }
  | { procedure: "db-object"; type: DbObjectType; id: string }
  | {
      /** Create an object, or edit the one with this `id`. */
      procedure: "db-object-save";
      type: DbObjectType;
      id?: string;
      sql: string;
      /** The `edit.sql` the change started from: refused if the object changed since. */
      base?: string;
    }
  | {
      /** Run a procedure or function, with one argument per entry of its `parameters`. */
      procedure: "db-object-run";
      type: DbObjectType;
      id: string;
      args: DbObjectArgument[];
      /** Run it in a transaction and roll that back, where `canRollback` says it can. */
      rollback?: boolean;
      /** Any id the caller picks, to stop the run with `db-object-run-cancel`. */
      runId?: string;
    }
  | { procedure: "db-object-run-cancel"; runId: string }
  | {
      /** The statement that runs a procedure or function with these arguments, for the SQL view. */
      procedure: "db-object-call";
      type: DbObjectType;
      id: string;
      args: DbObjectArgument[];
    }
  | { procedure: "db-object-drop"; type: DbObjectType; id: string; cascade?: boolean }
);

export interface StudioQueryLogEntry {
  sql: string;
  parameters: unknown[];
  durationMs: number;
  error: string | null;
}

/** Which of the rows that were sent to be saved an error is about. */
export type SentRow = { in: "rows" | "updates"; index: number };

export type StudioResponse<T = unknown> =
  | { ok: true; result: T; queries?: StudioQueryLogEntry[] }
  | { ok: false; error: { name: string; message: string; query?: string; at?: SentRow }; queries?: StudioQueryLogEntry[] };

/** One statement's outcome in a `raw` script. SQL Server gives result sets, not statements: no text or offsets. */
export interface RawStatementResult {
  statement: string | null;
  /** Where the statement starts and ends in the text that was sent. */
  from: number | null;
  to: number | null;
  /** The columns in order, also when there are no rows. Of two with one name, the second is `name (2)`. */
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows returned, or rows affected for a statement that returns none. */
  rowCount: number;
  /** There are more than 100,000 rows, or more than fit in memory: `rows` has the first ones, and `rowCount` counts all. */
  truncated?: true;
  durationMs: number;
  error: string | null;
}

export interface RawResult {
  /** The last statement's columns, rows and count, as for a single statement. */
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated?: true;
  durationMs: number;
  /** Every statement that ran, in order, up to and including one that failed. */
  results: RawStatementResult[];
  /** The failed statement's error, in a script of several statements. */
  error: string | null;
  /** Something Studio did after the script, such as rolling back a transaction it left open. */
  note: string | null;
}

/** One statement's plan from `sql-explain`: as text, as rows (MariaDB), or why there is none. */
export interface SqlPlan {
  statement: string;
  /** Where the statement starts and ends in the text that was sent. */
  from: number;
  to: number;
  text: string | null;
  rows: Record<string, unknown>[] | null;
  /** Something to know about the plan, such as why it is estimated though analyzing was asked for. */
  note: string | null;
  error: string | null;
}
