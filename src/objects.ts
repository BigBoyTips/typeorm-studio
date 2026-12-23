import { databaseMessage } from "./database-error";
import { Budget, holding, mssqlSets } from "./raw-result";
import type { DataSource, QueryRunner } from "typeorm";
import { StudioError } from "./adapter";
import { logStudioOperation } from "./insights";
import { endSession, mssqlSession, type MssqlRequest, type MssqlTransaction } from "./session";
import type { DbObject, DbObjectArgument, DbObjectDetails, DbObjectEdit, DbObjectList, DbObjectParameter, DbObjectRunResult, DbObjectType } from "./types";

/**
 * Database objects that entity metadata doesn't know about (views, procedures, functions,
 * triggers, assemblies…), read from the database catalog.
 *
 * Object ids come from the client. They are only ever bound as parameters to find the object
 * in the catalog; statements that can't take parameters (SHOW CREATE) use the escaped name
 * the catalog returned.
 */

/** Most objects of one type that a list returns. */
export const MAX_OBJECTS_PER_TYPE = 5000;

type Row = Record<string, unknown>;
type Details = Partial<Pick<DbObjectDetails, "definition" | "definitionNote" | "parameters" | "returns" | "properties" | "edit" | "changesData">>;

/** Most rows each result set of a run returns; the result says which sets had more. */
export const RUN_MAX_ROWS = 1000;

type RunResult = Pick<DbObjectRunResult, "sets" | "out" | "affected" | "messages"> & {
  /** Sets the database already cut to `limit` rows, where it was asked for one row more. */
  truncated?: boolean[];
};

interface RunContext {
  /** Run in a transaction, and roll it back at the end. */
  rollback: boolean;
  /** Aborted to stop the run: the reader then asks the database to cancel the statement. */
  signal: AbortSignal;
  /** Rows a result set keeps. A reader that can ask the database for fewer asks for one more, to tell. */
  limit: number;
}

/** One argument of a call statement: an SQL literal, or the parameter's default. Missing: NULL to fill in. */
type CallValue = { sql: string } | { useDefault: true } | undefined;

/** Calls `cancel` once the run is stopped. Returns what stops listening. */
function onAbort(signal: AbortSignal, cancel: () => unknown): () => void {
  const listener = () => {
    Promise.resolve()
      .then(cancel)
      .catch(() => undefined);
  };
  signal.addEventListener("abort", listener, { once: true });
  return () => signal.removeEventListener("abort", listener);
}

const ENDED_TRANSACTION = "It ended Studio's transaction itself (COMMIT or ROLLBACK), so what it changed may have been kept.";

/** A text value as a standard SQL string literal. */
const stringLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

interface CatalogReader {
  types(): Promise<DbObjectType[]>;
  /** Every object of a type, or only the one with this id. */
  find(type: DbObjectType, id?: string): Promise<DbObject[]>;
  describe(o: DbObject): Promise<Details>;
  templates: Partial<Record<DbObjectType, string>>;
  dropSql(o: DbObject): string;
  /** Run a procedure or function. Values are bound, never written into the statement. */
  run?(o: DbObjectDetails, args: DbObjectArgument[], ctx: RunContext): Promise<RunResult>;
  /** Whether `run` can roll back what it changed. */
  canRollback?: boolean;
  /** A statement that runs a procedure or function, with these values or NULL for every argument. */
  callSql?(o: DbObject, parameters: DbObjectParameter[], returns: string | null, values?: CallValue[]): string | null;
  /** How a text value is written as a literal in a call statement, where it differs from standard SQL. */
  literal?(): Promise<(value: string) => string>;
  canCascade?: boolean;
  /** Run the statement that replaces an object, where more than running it is needed. */
  replace?(o: DbObject, sql: string): Promise<void>;
  /** Replace an object that has no CREATE OR REPLACE: drop it and run the new statement. */
  recreate(o: DbObject, drop: string, create: string, original: string): Promise<void>;
}

const replaceWith = (sql: string, note: string | null = null): DbObjectEdit => ({ sql, mode: "replace", note });
const recreateWith = (sql: string, note: string | null = null): DbObjectEdit => ({ sql, mode: "recreate", note });
const alterWith = (sql: string): DbObjectEdit => ({ sql, mode: "alter", note: "There is no source to edit, so change it with an ALTER statement." });

const isRow = (r: unknown): r is Row => !!r && typeof r === "object" && !Array.isArray(r);

/** One argument per line with its parameter in a comment, or `()`. */
function callArguments(args: { value: string; about: string }[]): string {
  if (!args.length) return "()";
  return `(\n${args.map((a, i) => `  ${a.value}${i < args.length - 1 ? "," : ""} -- ${a.about.replace(/\s+/g, " ").trim()}`).join("\n")}\n)`;
}

/** Drop and create as one unit, where the database can roll back DDL. */
async function recreateInTransaction(ds: DataSource, statements: string[]) {
  await ds.transaction(async (em) => {
    for (const sql of statements) await em.query(sql);
  });
}

/**
 * A catalog query selecting id, schema_name, name, signature, parent and detail. It ends in a
 * WHERE clause, so a condition on `id` can be added.
 */
interface ObjectQuery {
  sql: string;
  /** The SQL expression behind the `id` column, as text. */
  id: string;
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));

function toObject(type: DbObjectType, r: Row): DbObject {
  return {
    id: String(r.id),
    type,
    schema: text(r.schema_name),
    name: String(r.name),
    signature: text(r.signature),
    parent: text(r.parent),
    detail: text(r.detail),
  };
}

/** Label/value pairs without the empty ones. */
function props(entries: [string, unknown][]): DbObjectDetails["properties"] {
  return entries.flatMap(([label, v]) => {
    const value = typeof v === "boolean" ? (v ? "yes" : "no") : text(v);
    return value === null || value === "" ? [] : [{ label, value }];
  });
}

/* ------------------------------------------------------------------ */
/* PostgreSQL                                                          */
/* ------------------------------------------------------------------ */

const PG_USER_SCHEMA = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'";
/** Objects an extension created (PostGIS alone has hundreds) are not the user's own. */
const pgNotFromExtension = (catalog: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = '${catalog}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`;

function postgresReader(ds: DataSource): CatalogReader {
  const query = (sql: string, params: unknown[] = []): Promise<Row[]> => ds.query(sql, params);
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const qualified = (o: DbObject) => `${quote(o.schema!)}.${quote(o.name)}`;

  const relation = (kind: string): ObjectQuery => ({
    id: "c.oid::text",
    sql: `SELECT c.oid::text AS id, n.nspname AS schema_name, c.relname AS name, NULL AS signature, NULL AS parent, NULL AS detail
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = '${kind}' AND ${PG_USER_SCHEMA} AND ${pgNotFromExtension("pg_class", "c.oid")}`,
  });
  const routine = (kinds: string): ObjectQuery => ({
    id: "p.oid::text",
    sql: `SELECT p.oid::text AS id, n.nspname AS schema_name, p.proname AS name,
        '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature, NULL AS parent,
        CASE p.prokind WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' ELSE l.lanname END AS detail
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE p.prokind IN (${kinds}) AND ${PG_USER_SCHEMA} AND ${pgNotFromExtension("pg_proc", "p.oid")}`,
  });
  const queries: Partial<Record<DbObjectType, ObjectQuery>> = {
    view: relation("v"),
    "materialized-view": relation("m"),
    procedure: routine("'p'"),
    function: routine("'f', 'a', 'w'"),
    trigger: {
      id: "t.oid::text",
      sql: `SELECT t.oid::text AS id, n.nspname AS schema_name, t.tgname AS name, NULL AS signature, c.relname AS parent,
          CASE WHEN t.tgenabled = 'D' THEN 'disabled' END AS detail
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND ${PG_USER_SCHEMA}`,
    },
    sequence: {
      id: "c.oid::text",
      // deptype a/i: the sequence belongs to a serial or identity column
      sql: `SELECT c.oid::text AS id, n.nspname AS schema_name, c.relname AS name, NULL AS signature,
          (SELECT o.relname FROM pg_depend d JOIN pg_class o ON o.oid = d.refobjid
            WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
              AND d.deptype IN ('a', 'i') LIMIT 1) AS parent,
          NULL AS detail
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'S' AND ${PG_USER_SCHEMA} AND ${pgNotFromExtension("pg_class", "c.oid")}`,
    },
    type: {
      id: "t.oid::text",
      // every table has a composite row type too: keep only those made with CREATE TYPE (relkind c)
      sql: `SELECT t.oid::text AS id, n.nspname AS schema_name, t.typname AS name, NULL AS signature, NULL AS parent,
          CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range' ELSE 'composite' END AS detail
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
        WHERE (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND c.relkind = 'c'))
          AND ${PG_USER_SCHEMA} AND ${pgNotFromExtension("pg_type", "t.oid")}`,
    },
    extension: {
      id: "e.oid::text",
      sql: `SELECT e.oid::text AS id, n.nspname AS schema_name, e.extname AS name, NULL AS signature, NULL AS parent, e.extversion AS detail
        FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE TRUE`,
    },
  };

  const describers: Partial<Record<DbObjectType, (id: string, o: DbObject) => Promise<Details>>> = {
    view: (id) => describeView(id, false),
    "materialized-view": (id) => describeView(id, true),
    procedure: describeRoutine,
    function: describeRoutine,
    async trigger(id) {
      const [r] = await query(
        `SELECT pg_get_triggerdef(t.oid, true) AS definition, t.tgenabled::text AS enabled, p.proname AS fn, n.nspname AS fn_schema
         FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace WHERE t.oid = $1::oid`,
        [id],
      );
      const definition = `${r.definition};`;
      return {
        definition,
        edit: recreateWith(definition, r.enabled === "D" ? "This trigger is disabled. Saving enables it again." : null),
        properties: props([["Runs", `${r.fn_schema}.${r.fn}()`], ["Enabled", r.enabled !== "D"]]),
      };
    },
    async sequence(id, o) {
      const [r] = await query(
        `SELECT format_type(seqtypid, NULL) AS type, seqstart::text AS start, seqincrement::text AS step, seqmin::text AS min,
           seqmax::text AS max, seqcache::text AS cache, seqcycle AS cycle FROM pg_sequence WHERE seqrelid = $1::oid`,
        [id],
      );
      return {
        edit: alterWith(`ALTER SEQUENCE ${qualified(o)}\n  INCREMENT BY ${r.step}\n  MINVALUE ${r.min}\n  MAXVALUE ${r.max}\n  CACHE ${r.cache}\n  ${r.cycle ? "" : "NO "}CYCLE;`),
        properties: props([["Type", r.type], ["Start", r.start], ["Increment", r.step], ["Minimum", r.min], ["Maximum", r.max], ["Cache", r.cache], ["Cycles", r.cycle]]),
      };
    },
    type: describeType,
    async extension(id, o) {
      const [r] = await query("SELECT extversion, obj_description(oid, 'pg_extension') AS comment FROM pg_extension WHERE oid = $1::oid", [id]);
      return { edit: alterWith(`ALTER EXTENSION ${quote(o.name)} UPDATE;`), properties: props([["Version", r.extversion], ["Description", r.comment]]) };
    },
  };

  async function describeView(id: string, materialized: boolean): Promise<Details> {
    const [r] = await query(
      `SELECT format('%I.%I', n.nspname, c.relname) AS name, pg_get_viewdef(c.oid, true) AS body,
         array_to_string(c.reloptions, ', ') AS options,
         pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = $1::oid`,
      [id],
    );
    // options such as security_invoker would be reset by a CREATE OR REPLACE that leaves them out
    let definition = `CREATE ${materialized ? "MATERIALIZED" : "OR REPLACE"} VIEW ${r.name}${r.options ? ` WITH (${r.options})` : ""} AS\n${r.body}`;
    if (materialized) {
      const indexes = await query("SELECT pg_get_indexdef(indexrelid) AS sql FROM pg_index WHERE indrelid = $1::oid ORDER BY indexrelid", [id]);
      definition += indexes.map((i) => `\n\n${i.sql};`).join("");
    }
    return {
      definition,
      edit: materialized
        ? recreateWith(definition, "The view is dropped and created again, so permissions given on it are lost.")
        : replaceWith(definition, "PostgreSQL can add columns at the end, but not remove or rename the existing ones."),
      properties: props([["Owner", r.owner], ["Description", r.comment]]),
    };
  }

  async function describeRoutine(id: string): Promise<Details> {
    const [r] = await query(
      `SELECT p.prokind::text AS kind, CASE WHEN p.prokind <> 'a' THEN pg_get_functiondef(p.oid) END AS definition,
         pg_get_function_result(p.oid) AS returns, l.lanname AS language, p.provolatile::text AS volatility,
         p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, obj_description(p.oid, 'pg_proc') AS comment
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::oid`,
      [id],
    );
    const params = await query(
      `SELECT p.proargnames[a.i] AS name, format_type(a.t, NULL) AS type, COALESCE(p.proargmodes[a.i]::text, 'i') AS mode,
         pg_get_function_arg_default(p.oid, a.i::int) AS value
       FROM pg_proc p CROSS JOIN LATERAL unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY AS a(t, i)
       WHERE p.oid = $1::oid ORDER BY a.i`,
      [id],
    );
    const modes: Record<string, DbObjectParameter["mode"]> = { o: "out", t: "out", b: "inout" };
    const aggregate = r.kind === "a";
    const volatility = { i: "immutable", s: "stable", v: "volatile" }[String(r.volatility)];
    return {
      definition: text(r.definition),
      // PostgreSQL refuses changes in immutable and stable functions
      changesData: r.kind === "p" || volatility === "volatile",
      edit: r.definition === null ? null : replaceWith(String(r.definition), "Changing the argument types creates a second version next to this one."),
      definitionNote: aggregate ? "PostgreSQL keeps no source text for aggregate functions." : null,
      returns: text(r.returns),
      parameters: params.map((p) => ({
        name: text(p.name) ?? "",
        type: `${p.mode === "v" ? "VARIADIC " : ""}${p.type}`,
        mode: modes[String(p.mode)] ?? "in",
        default: text(p.value),
        optional: p.value !== null,
      })),
      properties: props([
        ["Language", r.language],
        ["Volatility", r.kind === "p" ? null : volatility],
        ["Security", r.definer ? "definer" : "invoker"],
        ["Owner", r.owner],
        ["Description", r.comment],
      ]),
    };
  }

  async function describeType(id: string, o: DbObject): Promise<Details> {
    const edit = (change: string) => alterWith(`ALTER ${o.detail === "domain" ? "DOMAIN" : "TYPE"} ${qualified(o)} ${change};`);
    const [t] = await query(
      `SELECT format('%I.%I', n.nspname, t.typname) AS name, t.typtype::text AS kind, format_type(t.typbasetype, t.typtypmod) AS base,
         t.typnotnull AS required, t.typdefault AS value, pg_get_userbyid(t.typowner) AS owner, obj_description(t.oid, 'pg_type') AS comment
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = $1::oid`,
      [id],
    );
    const properties = props([["Owner", t.owner], ["Description", t.comment]]);
    if (t.kind === "e") {
      const labels = await query("SELECT quote_literal(enumlabel) AS label FROM pg_enum WHERE enumtypid = $1::oid ORDER BY enumsortorder", [id]);
      return { definition: `CREATE TYPE ${t.name} AS ENUM (\n${labels.map((l) => `  ${l.label}`).join(",\n")}\n);`, edit: edit("ADD VALUE 'new_value'"), properties };
    }
    if (t.kind === "d") {
      const checks = await query("SELECT quote_ident(conname) AS name, pg_get_constraintdef(oid, true) AS def FROM pg_constraint WHERE contypid = $1::oid AND contype = 'c' ORDER BY conname", [id]);
      const lines = [
        `CREATE DOMAIN ${t.name} AS ${t.base}`,
        t.value === null ? "" : `  DEFAULT ${t.value}`,
        t.required ? "  NOT NULL" : "",
        ...checks.map((c) => `  CONSTRAINT ${c.name} ${c.def}`),
      ];
      return { definition: `${lines.filter(Boolean).join("\n")};`, edit: edit("SET NOT NULL"), properties };
    }
    if (t.kind === "c") {
      const attrs = await query(
        `SELECT quote_ident(a.attname) AS name, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_type t JOIN pg_attribute a ON a.attrelid = t.typrelid
         WHERE t.oid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [id],
      );
      return { definition: `CREATE TYPE ${t.name} AS (\n${attrs.map((a) => `  ${a.name} ${a.type}`).join(",\n")}\n);`, edit: edit("ADD ATTRIBUTE new_field text"), properties };
    }
    const [range] = await query("SELECT format_type(rngsubtype, NULL) AS subtype FROM pg_range WHERE rngtypid = $1::oid", [id]);
    return { properties: [...props([["Range of", range?.subtype]]), ...properties] };
  }

  return {
    types: async () => Object.keys(queries) as DbObjectType[],
    async find(type, id) {
      const q = queries[type]!;
      const rows = id === undefined
        ? await query(`${q.sql} ORDER BY schema_name, name, signature LIMIT ${MAX_OBJECTS_PER_TYPE + 1}`)
        : await query(`${q.sql} AND ${q.id} = $1`, [id]);
      return rows.map((r) => toObject(type, r));
    },
    describe: (o) => describers[o.type]!(o.id, o),
    templates: {
      view: "CREATE VIEW public.new_view AS\nSELECT 1 AS id;",
      "materialized-view": "CREATE MATERIALIZED VIEW public.new_view AS\nSELECT 1 AS id;",
      procedure: "CREATE PROCEDURE public.new_procedure(item_id integer)\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  -- your code\nEND;\n$$;",
      function: "CREATE FUNCTION public.new_function(a integer, b integer)\nRETURNS integer\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN a + b;\nEND;\n$$;",
      trigger: "CREATE TRIGGER new_trigger\nBEFORE UPDATE ON public.table_name\nFOR EACH ROW\nEXECUTE FUNCTION public.trigger_function();",
      sequence: "CREATE SEQUENCE public.new_sequence\n  START WITH 1\n  INCREMENT BY 1;",
      type: "CREATE TYPE public.new_type AS ENUM ('first', 'second');",
      extension: "CREATE EXTENSION extension_name;",
    },
    canCascade: true,
    canRollback: true,
    literal: async () => (value) => (value.includes("\\") ? `E${stringLiteral(value.replace(/\\/g, "\\\\"))}` : stringLiteral(value)),
    async run(o, args, ctx) {
      const procedure = o.type === "procedure";
      const values: (string | null)[] = [];
      const list: string[] = [];
      o.parameters.forEach((p, i) => {
        const type = p.type.replace(/^VARIADIC /, "");
        if (p.mode === "out") {
          if (procedure) list.push(`NULL::${type}`);
          return;
        }
        const arg = args[i];
        // The default is written out (it is the catalog's own expression): leaving the argument out
        // could call another overload, and naming the ones after it doesn't work with VARIADIC.
        const value = "useDefault" in arg ? `(${p.default})` : `$${values.push(arg.value)}`;
        list.push(`${type === p.type ? "" : "VARIADIC "}${value}::${type}`);
      });
      const call = procedure
        ? `CALL ${qualified(o)}(${list.join(", ")})`
        : `SELECT * FROM ${qualified(o)}(${list.join(", ")}) LIMIT ${ctx.limit + 1}`;
      // A function can't end the transaction, so it always runs in one, to count the rows it
      // changes. A procedure may COMMIT, which it can't inside a transaction, so it gets one only
      // to be rolled back.
      const transaction = ctx.rollback || !procedure;
      const counted = "SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::text AS n FROM pg_stat_xact_user_tables";
      const runner = ds.createQueryRunner();
      const messages: string[] = [];
      const notice = (n: { message?: string }) => {
        if (n.message) messages.push(n.message);
      };
      type Client = { on(e: string, f: typeof notice): void; removeListener(e: string, f: typeof notice): void };
      let client = null as Client | null;
      let stop = () => {};
      try {
        await runner.connect();
        client = (runner as unknown as { databaseConnection: Client | null }).databaseConnection;
        client?.on("notice", notice);
        const [{ pid }] = (await runner.query("SELECT pg_backend_pid() AS pid")) as { pid: number }[];
        stop = onAbort(ctx.signal, () => ds.query("SELECT pg_cancel_backend($1)", [pid]));
        if (ctx.signal.aborted) throw ctx.signal.reason;
        if (transaction) await runner.startTransaction();
        const before = transaction ? Number(((await runner.query(counted)) as Row[])[0].n) : null;
        const rows: unknown = await runner.query(call, values);
        const affected = before === null ? null : Number(((await runner.query(counted)) as Row[])[0].n) - before;
        if (ctx.rollback) await runner.rollbackTransaction();
        else if (transaction) await runner.commitTransaction();
        const found = Array.isArray(rows) ? rows.filter(isRow) : [];
        if (!procedure) return { sets: found.length ? [found] : [], out: [], affected, messages };
        // CALL returns one row: the values of the OUT and INOUT parameters, in order
        const outs = o.parameters.filter((p) => p.mode !== "in");
        const got = found[0] ? Object.values(found[0]) : null;
        return { sets: [], out: got ? outs.map((p, i) => ({ name: p.name || `Output ${i + 1}`, value: got[i] ?? null })) : [], affected, messages };
      } catch (e) {
        if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
        throw e;
      } finally {
        stop();
        client?.removeListener("notice", notice);
        await endSession(ds, runner);
        await runner.release();
      }
    },
    callSql(o, parameters, returns, values) {
      // aggregates and window functions need a table, and triggers run by themselves
      if (o.detail === "aggregate" || o.detail === "window" || returns === "trigger" || returns === "event_trigger") return null;
      const procedure = o.type === "procedure";
      // a procedure's OUT parameters are passed too, a function's aren't; the cast picks the overload
      const args = parameters.flatMap((p, i) => {
        if (!procedure && p.mode === "out") return [];
        const v = p.mode === "out" ? undefined : values?.[i];
        const value = !v ? "NULL" : "useDefault" in v ? `(${p.default})` : v.sql;
        return [{
          value: `${p.type.startsWith("VARIADIC ") ? "VARIADIC " : ""}${value}::${p.type.replace(/^VARIADIC /, "")}`,
          about: [p.name, p.mode === "in" ? "" : p.mode, p.default === null ? "" : `default ${p.default}`].filter(Boolean).join(", ") || "unnamed",
        }];
      });
      return `${procedure ? "CALL" : "SELECT * FROM"} ${qualified(o)}${callArguments(args)};`;
    },
    dropSql(o) {
      if (o.type === "extension") return `DROP EXTENSION ${quote(o.name)}`;
      if (o.type === "trigger") return `DROP TRIGGER ${quote(o.name)} ON ${quote(o.schema!)}.${quote(o.parent!)}`;
      if (o.detail === "aggregate") return `DROP AGGREGATE ${qualified(o)}${o.signature === "()" ? "(*)" : o.signature}`;
      const kind = o.type === "materialized-view" ? "MATERIALIZED VIEW" : o.type === "type" && o.detail === "domain" ? "DOMAIN" : o.type.toUpperCase();
      return `DROP ${kind} ${qualified(o)}${o.signature ?? ""}`;
    },
    async recreate(o, drop, create, original) {
      try {
        await recreateInTransaction(ds, [drop, create]);
      } catch (e) {
        // YugabyteDB, through PostgreSQL's driver, commits a DROP by itself: put the old one back
        const [there] = await query(`${queries[o.type]!.sql} AND ${queries[o.type]!.id} = $1`, [o.id]).catch(() => [{}]);
        if (there) throw e;
        await ds.query(original).catch((e2) => {
          throw new StudioError(
            `The ${o.type} was dropped, and neither the new nor the old version could be created. ${databaseMessage(e)} / ${databaseMessage(e2)}\n\nThe old version, to create by hand:\n${original}`,
          );
        });
        throw new StudioError(`${databaseMessage(e)} (the old version was restored)`, create);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* MySQL and MariaDB                                                   */
/* ------------------------------------------------------------------ */

function mysqlReader(ds: DataSource): CatalogReader {
  const query = (sql: string, params: unknown[] = []): Promise<Row[]> => ds.query(sql, params);
  // A "schema" is a database here: the connected one, and any other the entities live in.
  const others = [...new Set(ds.entityMetadatas.map((m) => m.database).filter((d): d is string => !!d))];
  const inScope = (column: string) => `${column} IN (DATABASE()${", ?".repeat(others.length)})`;
  const quote = (name: string) => "`" + name.replace(/`/g, "``") + "`";

  // Every column is aliased: MySQL 8 returns information_schema names in upper case.
  const select = (table: string, schema: string, name: string, parent: string, detail: string, where = ""): ObjectQuery => ({
    id: `CONCAT(${schema}, '/', ${name})`,
    sql: `SELECT CONCAT(${schema}, '/', ${name}) AS id, ${schema} AS schema_name, ${name} AS name, NULL AS signature,
        ${parent} AS parent, ${detail} AS detail
      FROM information_schema.${table} WHERE ${inScope(schema)}${where}`,
  });
  const routine = (kind: string) => select("ROUTINES", "ROUTINE_SCHEMA", "ROUTINE_NAME", "NULL", "NULL", ` AND ROUTINE_TYPE = '${kind}'`);
  const queries: Partial<Record<DbObjectType, ObjectQuery>> = {
    view: select("VIEWS", "TABLE_SCHEMA", "TABLE_NAME", "NULL", "NULL"),
    procedure: routine("PROCEDURE"),
    function: routine("FUNCTION"),
    trigger: select("TRIGGERS", "TRIGGER_SCHEMA", "TRIGGER_NAME", "EVENT_OBJECT_TABLE", "LOWER(CONCAT(ACTION_TIMING, ' ', EVENT_MANIPULATION))"),
    event: select("EVENTS", "EVENT_SCHEMA", "EVENT_NAME", "NULL", "LOWER(STATUS)"),
    sequence: select("TABLES", "TABLE_SCHEMA", "TABLE_NAME", "NULL", "NULL", " AND TABLE_TYPE = 'SEQUENCE'"),
  };

  /** The server's own CREATE statement. Without enough privilege it is null or an error. */
  async function showCreate(o: DbObject): Promise<Details> {
    let definition: string | null = null;
    try {
      const [r] = await query(`SHOW CREATE ${o.type.toUpperCase()} ${quote(o.schema!)}.${quote(o.name)}`);
      const key = Object.keys(r ?? {}).find((k) => /^(create (view|table|procedure|function|event|sequence)|sql original statement)$/i.test(k));
      definition = key ? text(r[key]) : null;
    } catch (e) {
      return { definitionNote: `The definition can't be read: ${databaseMessage(e)}` };
    }
    if (definition === null) return { definitionNote: "This database user isn't allowed to see the definition." };
    // SHOW CREATE leaves out the database name, so the statement only fits the connected database
    const [current] = await query("SELECT DATABASE() AS name");
    if (current.name !== o.schema) return { definition };
    if (o.type === "view") return { definition, edit: replaceWith(definition.replace(/^CREATE\s+(OR\s+REPLACE\s+)?/i, "CREATE OR REPLACE ")) };
    if (o.type === "sequence") return { definition, edit: alterWith(`ALTER SEQUENCE ${quote(o.name)} INCREMENT BY 1;`) };
    const lost = isRoutine(o) ? ", so permissions given on it are lost" : "";
    return {
      definition,
      edit: recreateWith(
        definition,
        `The ${o.type} is dropped and created again${lost}. The database can't roll this back; if the new version fails, Studio restores the old one.`,
      ),
    };
  }

  const isRoutine = (o: DbObject) => o.type === "procedure" || o.type === "function";

  /**
   * MySQL commits every DDL statement by itself. A routine is first created under a temporary
   * name, so a statement that doesn't work fails before anything is dropped. Triggers and events
   * aren't (a second one could fire), so if creating one fails, the original is put back.
   *
   * The server stores the session's sql_mode with the object, and an event's time zone, and runs
   * its code under them. So the new version is created under the settings of the old one.
   */
  async function recreate(o: DbObject, drop: string, create: string, original: string) {
    const [table, schema, name] = isRoutine(o)
      ? ["ROUTINES", "ROUTINE_SCHEMA", "ROUTINE_NAME"]
      : o.type === "trigger" ? ["TRIGGERS", "TRIGGER_SCHEMA", "TRIGGER_NAME"] : ["EVENTS", "EVENT_SCHEMA", "EVENT_NAME"];
    const zone = o.type === "event" ? ", TIME_ZONE AS time_zone" : "";
    const stored = await information(table, `SQL_MODE AS sql_mode${zone}`, `${schema} = ? AND ${name} = ?${isRoutine(o) ? ` AND ROUTINE_TYPE = '${o.type.toUpperCase()}'` : ""}`, o);
    const runner = ds.createQueryRunner();
    let session: Row | null = null;
    const use = (s: Row) => runner.query("SET SESSION sql_mode = ?, SESSION time_zone = ?", [s.sql_mode, s.time_zone]);
    try {
      await runner.connect();
      [session] = (await runner.query("SELECT @@SESSION.sql_mode AS sql_mode, @@SESSION.time_zone AS time_zone")) as Row[];
      await use({ ...session, ...stored });
      if (isRoutine(o)) await rehearse(runner, o, create);
      await runner.query(drop);
      try {
        await runner.query(create);
      } catch (e) {
        try {
          await runner.query(original);
        } catch (e2) {
          throw new StudioError(
            `The ${o.type} was dropped, and neither the new nor the old version could be created. ${databaseMessage(e)} / ${databaseMessage(e2)}\n\nThe old version, to create by hand:\n${original}`,
          );
        }
        throw new StudioError(`${databaseMessage(e)} (the old version was restored)`, create);
      }
    } finally {
      // the connection goes back to the app's pool; this only fails if the connection is lost
      if (session) await use(session).catch(() => undefined);
      await runner.release();
    }
  }

  async function rehearse(runner: QueryRunner, o: DbObject, create: string) {
    const temporary = quote(`studio_check_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    // double quotes: SHOW CREATE uses them for an object stored with ANSI_QUOTES
    const identifier = `(?:\`(?:[^\`]|\`\`)+\`|"(?:[^"]|"")+"|[\\w$]+)`;
    const name = new RegExp(`(\\b${o.type}\\s+(?:if\\s+not\\s+exists\\s+)?)${identifier}(?:\\s*\\.\\s*${identifier})?`, "i");
    const copy = create.replace(name, (_match, before: string) => before + temporary);
    if (copy === create) throw new StudioError(`Can't find the ${o.type}'s name in the statement`);
    try {
      await runner.query(copy);
    } catch (e) {
      throw new StudioError(databaseMessage(e), create);
    }
    await runner.query(`DROP ${o.type.toUpperCase()} ${temporary}`);
  }

  async function information(table: string, columns: string, where: string, o: DbObject): Promise<Row> {
    const [r] = await query(`SELECT ${columns} FROM information_schema.${table} WHERE ${where}`, [o.schema, o.name]);
    return r ?? {};
  }

  const sqlMode = (r: Row) => text(r.sql_mode)?.split(",").join(", ");

  async function details(o: DbObject): Promise<Details> {
    switch (o.type) {
      case "view": {
        const r = await information("VIEWS", "DEFINER AS definer, SECURITY_TYPE AS security, IS_UPDATABLE AS updatable", "TABLE_SCHEMA = ? AND TABLE_NAME = ?", o);
        return { properties: props([["Definer", r.definer], ["Security", text(r.security)?.toLowerCase()], ["Updatable", text(r.updatable)?.toLowerCase()]]) };
      }
      case "procedure":
      case "function": {
        const kind = o.type.toUpperCase();
        const r = await information(
          "ROUTINES",
          "DTD_IDENTIFIER AS returns, DEFINER AS definer, SECURITY_TYPE AS security, IS_DETERMINISTIC AS is_deterministic, ROUTINE_COMMENT AS comment, SQL_MODE AS sql_mode, CREATED AS created, LAST_ALTERED AS altered",
          `ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ? AND ROUTINE_TYPE = '${kind}'`,
          o,
        );
        // position 0 is a function's return value
        const params = await query(
          `SELECT PARAMETER_NAME AS name, DTD_IDENTIFIER AS type, PARAMETER_MODE AS mode FROM information_schema.PARAMETERS
           WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = ? AND ROUTINE_TYPE = '${kind}' AND ORDINAL_POSITION > 0 ORDER BY ORDINAL_POSITION`,
          [o.schema, o.name],
        );
        return {
          returns: o.type === "function" ? text(r.returns) : null,
          parameters: params.map((p) => ({
            name: text(p.name) ?? "",
            type: text(p.type) ?? "",
            mode: (text(p.mode)?.toLowerCase() ?? "in") as DbObjectParameter["mode"],
            default: null,
            optional: false,
          })),
          properties: props([
            ["Definer", r.definer],
            ["Security", text(r.security)?.toLowerCase()],
            ["Deterministic", text(r.is_deterministic)?.toLowerCase()],
            ["SQL mode", sqlMode(r)],
            ["Created", r.created],
            ["Changed", r.altered],
            ["Description", r.comment],
          ]),
        };
      }
      case "trigger": {
        const r = await information("TRIGGERS", "DEFINER AS definer, ACTION_TIMING AS timing, EVENT_MANIPULATION AS action, SQL_MODE AS sql_mode", "TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?", o);
        return { properties: props([["Runs", `${r.timing} ${r.action}`.toLowerCase()], ["Definer", r.definer], ["SQL mode", sqlMode(r)]]) };
      }
      case "event": {
        const r = await information(
          "EVENTS",
          "DEFINER AS definer, STATUS AS status, EXECUTE_AT AS execute_at, INTERVAL_VALUE AS every, INTERVAL_FIELD AS unit, LAST_EXECUTED AS last_run, EVENT_COMMENT AS comment, SQL_MODE AS sql_mode, TIME_ZONE AS time_zone",
          "EVENT_SCHEMA = ? AND EVENT_NAME = ?",
          o,
        );
        return {
          properties: props([
            ["Schedule", r.every ? `every ${r.every} ${text(r.unit)?.toLowerCase()}` : r.execute_at ? `once at ${text(r.execute_at)}` : null],
            ["Status", text(r.status)?.toLowerCase()],
            ["Time zone", r.time_zone],
            ["Last run", r.last_run],
            ["Definer", r.definer],
            ["SQL mode", sqlMode(r)],
            ["Description", r.comment],
          ]),
        };
      }
      default:
        return {};
    }
  }

  return {
    async types() {
      // `type: "mysql"` may point at a MariaDB server, and only MariaDB has sequences
      const [r] = await query("SELECT VERSION() AS version");
      const mariadb = /mariadb/i.test(String(r?.version));
      return (Object.keys(queries) as DbObjectType[]).filter((t) => mariadb || t !== "sequence");
    },
    async find(type, id) {
      const q = queries[type]!;
      const rows = id === undefined
        ? await query(`${q.sql} ORDER BY schema_name, name LIMIT ${MAX_OBJECTS_PER_TYPE + 1}`, others)
        : await query(`${q.sql} AND ${q.id} = ?`, [...others, id]);
      return rows.map((r) => toObject(type, r));
    },
    async describe(o) {
      return { ...(await details(o)), ...(await showCreate(o)) };
    },
    templates: {
      view: "CREATE VIEW new_view AS\nSELECT 1 AS id;",
      procedure: "CREATE PROCEDURE new_procedure(IN item_id INT)\nBEGIN\n  SELECT item_id;\nEND",
      function: "CREATE FUNCTION new_function(a INT, b INT)\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN a + b;\nEND",
      trigger: "CREATE TRIGGER new_trigger\nBEFORE UPDATE ON table_name\nFOR EACH ROW\nBEGIN\n  SET NEW.column_name = OLD.column_name;\nEND",
      event: "CREATE EVENT new_event\nON SCHEDULE EVERY 1 DAY\nDISABLE\nDO\n  DELETE FROM table_name WHERE 1 = 0;",
      sequence: "CREATE SEQUENCE new_sequence START WITH 1 INCREMENT BY 1;",
    },
    dropSql: (o) => `DROP ${o.type.toUpperCase()} ${quote(o.schema!)}.${quote(o.name)}`,
    literal: async () => {
      // backslashes start escapes unless the session's sql_mode says otherwise
      const [r] = await query("SELECT @@SESSION.sql_mode AS mode");
      const plain = /NO_BACKSLASH_ESCAPES/i.test(text(r?.mode) ?? "");
      return (value) => stringLiteral(plain ? value : value.replace(/\\/g, "\\\\"));
    },
    async run(o, args, ctx) {
      const name = `${quote(o.schema!)}.${quote(o.name)}`;
      const value = (i: number) => (args[i] as { value: string | null }).value;
      // output parameters need variables, which belong to one connection, and so does KILL QUERY
      const outs = o.parameters.map((p, i) => ({ p, i, variable: `@studio_out_${i}` })).filter(({ p }) => p.mode !== "in");
      const runner = ds.createQueryRunner();
      let stop = () => {};
      try {
        await runner.connect();
        const [{ id }] = (await runner.query("SELECT CONNECTION_ID() AS id")) as Row[];
        stop = onAbort(ctx.signal, () => ds.query(`KILL QUERY ${Number(id)}`));
        if (ctx.signal.aborted) throw ctx.signal.reason;
        if (o.type === "function") {
          const rows = (await runner.query(`SELECT ${name}(${args.map(() => "?").join(", ")}) AS result`, args.map((_a, i) => value(i)))) as Row[];
          return { sets: [rows], out: [], affected: null, messages: await warnings() };
        }
        for (const { p, i, variable } of outs) await runner.query(`SET ${variable} = ?`, [p.mode === "inout" ? value(i) : null]);
        const list = o.parameters.map((p, i) => (p.mode === "in" ? "?" : `@studio_out_${i}`));
        const result: unknown = await holding(runner, new Budget(), () => runner.query(`CALL ${name}(${list.join(", ")})`, o.parameters.flatMap((p, i) => (p.mode === "in" ? [value(i)] : []))));
        // [rows, rows, …, header], or only the header when nothing is selected
        const parts: unknown[] = Array.isArray(result) ? result : [result];
        const header = parts.find((x) => isRow(x) && "affectedRows" in x) as { affectedRows?: number } | undefined;
        const messages = await warnings();
        const [values] = outs.length ? ((await runner.query(`SELECT ${outs.map(({ variable, i }) => `${variable} AS v${i}`).join(", ")}`)) as Row[]) : [{}];
        return {
          sets: parts.filter((x): x is unknown[] => Array.isArray(x)).map((set) => set.filter(isRow)),
          out: outs.map(({ p, i }) => ({ name: p.name, value: values[`v${i}`] })),
          affected: header?.affectedRows ?? null,
          messages,
        };
      } finally {
        stop();
        await endSession(ds, runner);
        await runner.release();
      }

      /** The notes and warnings of the call (SIGNAL with a '01' state, truncated values…). */
      async function warnings(): Promise<string[]> {
        const rows = (await runner.query("SHOW WARNINGS").catch(() => [])) as Row[];
        return rows.map((w) => `${text(w.Level) ?? "Note"}: ${text(w.Message) ?? ""}`);
      }
    },
    callSql(o, parameters, _returns, values) {
      const name = `${quote(o.schema!)}.${quote(o.name)}`;
      const literal = (i: number) => (values?.[i] as { sql: string } | undefined)?.sql ?? "NULL";
      const args = parameters.map((p, i) => ({
        value: p.mode === "in" ? literal(i) : `@${quote(p.name)}`,
        about: `${p.name} ${p.type}${p.mode === "in" ? "" : `, ${p.mode}`}`,
      }));
      if (o.type === "function") return `SELECT ${name}${callArguments(args)} AS result;`;
      // an INOUT parameter's value goes in through its variable
      const set = values ? parameters.flatMap((p, i) => (p.mode === "inout" && values[i] ? [`SET @${quote(p.name)} = ${literal(i)};`] : [])) : [];
      return [...set, `CALL ${name}${callArguments(args)};`].join("\n");
    },
    recreate,
  };
}

/* ------------------------------------------------------------------ */
/* SQL Server                                                          */
/* ------------------------------------------------------------------ */

/** `varchar(20)`, `nvarchar(max)`, `decimal(10,2)`… from sys.columns / sys.parameters / sys.types fields. */
function mssqlType(r: Row): string {
  const name = String(r.type);
  const length = Number(r.max_length);
  if (/^(var)?(char|binary)$/.test(name)) return `${name}(${length === -1 ? "max" : length})`;
  if (/^n(var)?char$/.test(name)) return `${name}(${length === -1 ? "max" : length / 2})`;
  if (/^(decimal|numeric)$/.test(name)) return `${name}(${r.precision},${r.scale})`;
  if (/^(datetime2|datetimeoffset|time)$/.test(name)) return `${name}(${r.scale})`;
  return name;
}

/** The CREATE of a stored definition, after any leading comments, which SQL Server keeps. */
const MSSQL_CREATE = /^((?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*)create\s+(?:or\s+alter\s+)?/i;

function mssqlReader(ds: DataSource): CatalogReader {
  const query = (sql: string, params: unknown[] = []): Promise<Row[]> => ds.query(sql, params);
  const quote = (name: string) => `[${name.replace(/]/g, "]]")}]`;
  const qualified = (o: DbObject) => `${quote(o.schema!)}.${quote(o.name)}`;

  const object = (types: string, detail = "NULL"): ObjectQuery => ({
    id: "CAST(o.object_id AS varchar(20))",
    sql: `SELECT CAST(o.object_id AS varchar(20)) AS id, SCHEMA_NAME(o.schema_id) AS schema_name, o.name AS name, NULL AS signature,
        NULL AS parent, ${detail} AS detail
      FROM sys.objects o WHERE o.type IN (${types}) AND o.is_ms_shipped = 0`,
  });
  const queries: Partial<Record<DbObjectType, ObjectQuery>> = {
    view: object("'V'"),
    procedure: object("'P', 'PC'", "CASE WHEN o.type = 'PC' THEN 'CLR' END"),
    function: object(
      "'FN', 'IF', 'TF', 'FS', 'FT', 'AF'",
      "CASE o.type WHEN 'FN' THEN 'scalar' WHEN 'IF' THEN 'inline table-valued' WHEN 'TF' THEN 'table-valued' WHEN 'FS' THEN 'CLR scalar' WHEN 'FT' THEN 'CLR table-valued' ELSE 'CLR aggregate' END",
    ),
    trigger: {
      id: "CAST(t.object_id AS varchar(20))",
      // database-level triggers have no parent object and are missing from sys.objects
      sql: `SELECT CAST(t.object_id AS varchar(20)) AS id, SCHEMA_NAME(o.schema_id) AS schema_name, t.name AS name, NULL AS signature,
          o.name AS parent, CASE WHEN t.is_disabled = 1 THEN 'disabled' WHEN t.parent_class = 0 THEN 'database' END AS detail
        FROM sys.triggers t LEFT JOIN sys.objects o ON o.object_id = t.parent_id AND t.parent_class = 1
        WHERE t.is_ms_shipped = 0`,
    },
    sequence: object("'SO'"),
    type: {
      id: "CAST(t.user_type_id AS varchar(20))",
      sql: `SELECT CAST(t.user_type_id AS varchar(20)) AS id, SCHEMA_NAME(t.schema_id) AS schema_name, t.name AS name, NULL AS signature,
          NULL AS parent, CASE WHEN t.is_table_type = 1 THEN 'table' WHEN t.is_assembly_type = 1 THEN 'CLR' ELSE 'alias' END AS detail
        FROM sys.types t WHERE t.is_user_defined = 1`,
    },
    synonym: object("'SN'"),
    assembly: {
      id: "CAST(a.assembly_id AS varchar(20))",
      sql: `SELECT CAST(a.assembly_id AS varchar(20)) AS id, NULL AS schema_name, a.name AS name, NULL AS signature, NULL AS parent,
          LOWER(REPLACE(a.permission_set_desc, '_', ' ')) AS detail
        FROM sys.assemblies a WHERE a.is_user_defined = 1`,
    },
  };

  /** T-SQL source, or which assembly method implements it. */
  async function source(o: DbObject): Promise<Details> {
    const [r] = await query(
      `SELECT m.definition AS definition, m.uses_quoted_identifier AS quoted, m.uses_ansi_nulls AS ansi_nulls, OBJECTPROPERTY(x.id, 'IsEncrypted') AS encrypted,
         a.name AS assembly, am.assembly_class AS class, am.assembly_method AS method
       FROM (SELECT CAST(@0 AS int) AS id) x
       LEFT JOIN sys.sql_modules m ON m.object_id = x.id
       LEFT JOIN sys.assembly_modules am ON am.object_id = x.id
       LEFT JOIN sys.assemblies a ON a.assembly_id = am.assembly_id`,
      [o.id],
    );
    if (r.assembly !== null) {
      return {
        definitionNote: `Written in .NET: the code is in the assembly "${r.assembly}".`,
        properties: props([["Assembly", r.assembly], ["Class", r.class], ["Method", r.method]]),
      };
    }
    if (r.definition !== null) {
      const definition = String(r.definition);
      // sp_rename leaves the old name in the source: saving that would make a second object
      const renamed = !definition.toLowerCase().includes(o.name.replace(/]/g, "]]").toLowerCase());
      const editable = MSSQL_CREATE.test(definition) && !renamed;
      return {
        definition,
        edit: editable ? replaceWith(definition.replace(MSSQL_CREATE, "$1CREATE OR ALTER ")) : null,
        // both are on unless someone chose otherwise
        properties: props([["QUOTED_IDENTIFIER", r.quoted ? null : "off"], ["ANSI_NULLS", r.ansi_nulls ? null : "off"]]),
      };
    }
    return {
      definitionNote: Number(r.encrypted) === 1
        ? "The definition is encrypted (WITH ENCRYPTION)."
        : "This database user isn't allowed to see the definition (VIEW DEFINITION permission).",
    };
  }

  /**
   * SQL Server stores the session's QUOTED_IDENTIFIER and ANSI_NULLS with the object and runs its
   * code under them, so an edit has to happen under the object's own settings. CREATE must be
   * alone in its batch, hence the inner one, which starts with the settings of the outer one.
   * They end with the outer batch, so the pooled connection isn't changed.
   */
  async function replace(o: DbObject, sql: string) {
    try {
      const [m] = await query("SELECT uses_quoted_identifier AS quoted, uses_ansi_nulls AS ansi_nulls FROM sys.sql_modules WHERE object_id = CAST(@0 AS int)", [o.id]);
      const set = (on: unknown) => (on ? "ON" : "OFF");
      await query(`SET ANSI_NULLS ${set(m.ansi_nulls)}; SET QUOTED_IDENTIFIER ${set(m.quoted)}; DECLARE @sql nvarchar(max) = @0; EXEC sys.sp_executesql @sql;`, [sql]);
    } catch (e) {
      throw new StudioError(databaseMessage(e), sql);
    }
  }

  /**
   * Run a batch and get every result set: TypeORM's own query() returns only the first. With a
   * run's context it can be cancelled, collects PRINT and RAISERROR messages, and rolls back.
   */
  async function batch(sql: string, inputs: { name: string; value: string | null }[], ctx?: RunContext & { messages: string[] }) {
    type Result = { recordsets: Row[][]; rowsAffected: number[] };
    const driver = ds.driver as unknown as { mssql: { Request: new (parent: unknown) => MssqlRequest<Result> }; master: unknown };
    const session = ctx ? await mssqlSession<Result>(ds) : null;
    try {
      return await run(session ? (tx) => session.request(tx) : () => new driver.mssql.Request(driver.master), ctx?.rollback ? session!.transaction() : null);
    } finally {
      await session?.close();
    }

    async function run(newRequest: (tx: MssqlTransaction | null) => MssqlRequest<Result>, transaction: MssqlTransaction | null) {
      if (transaction) await transaction.begin();
      const request = newRequest(transaction);
      for (const i of inputs) request.input(i.name, i.value);
      if (ctx) request.on("info", (m) => ctx.messages.push(m.message));
      const stop = ctx ? onAbort(ctx.signal, () => request.cancel()) : () => {};
      const started = performance.now();
      let result: Result;
      try {
        if (ctx?.signal.aborted) throw ctx.signal.reason;
        const read = ctx && mssqlSets(request, new Budget());
        result = await request.query(sql);
        if (read) result = { ...result, recordsets: read() as unknown as Row[][] };
        logStudioOperation(sql, performance.now() - started, null);
      } catch (e) {
        logStudioOperation(sql, performance.now() - started, databaseMessage(e));
        if (transaction) {
          // EABORT: the error already rolled the transaction back. Any other failure means the
          // batch ended it itself, so what ran before may have been committed.
          const ended = await transaction.rollback().then(
            () => null,
            (r: { code?: string }) => r?.code !== "EABORT",
          );
          if (ended) throw new StudioError(`${databaseMessage(e)}\n${ENDED_TRANSACTION}`);
        }
        throw e;
      } finally {
        stop();
      }
      if (transaction) {
        try {
          await transaction.rollback();
        } catch {
          throw new StudioError(ENDED_TRANSACTION);
        }
      }
      return result;
    }
  }

  async function dates(o: DbObject) {
    const [r] = await query("SELECT create_date AS created, modify_date AS changed FROM sys.objects WHERE object_id = CAST(@0 AS int)", [o.id]);
    return props([["Created", r?.created], ["Changed", r?.changed]]);
  }

  async function routine(o: DbObject): Promise<Details> {
    const src = await source(o);
    const rows = await query(
      `SELECT parameter_id AS position, name AS name, TYPE_NAME(user_type_id) AS type, max_length AS max_length, precision AS precision,
         scale AS scale, is_output AS is_output
       FROM sys.parameters WHERE object_id = CAST(@0 AS int) ORDER BY parameter_id`,
      [o.id],
    );
    const result = rows.find((p) => p.position === 0); // a scalar function's return value
    return {
      ...src,
      // SQL Server refuses changes in functions
      changesData: o.type !== "function",
      returns: o.type === "function" ? (result ? mssqlType(result) : "TABLE") : null,
      parameters: rows.filter((p) => p !== result).map((p) => ({
        name: String(p.name),
        type: mssqlType(p),
        // T-SQL OUTPUT parameters also accept an input value
        mode: p.is_output ? "inout" : "in",
        default: null,
        optional: "unknown",
      })),
      properties: [...(src.properties ?? []), ...(await dates(o))],
    };
  }

  async function assembly(o: DbObject): Promise<Details> {
    const [r] = await query(
      `SELECT clr_name AS clr_name, permission_set_desc AS permission, is_visible AS visible, USER_NAME(principal_id) AS owner,
         create_date AS created, modify_date AS changed FROM sys.assemblies WHERE assembly_id = CAST(@0 AS int)`,
      [o.id],
    );
    // the size only: the binary itself never leaves the database
    const files = await query("SELECT name AS name, DATALENGTH(content) AS size FROM sys.assembly_files WHERE assembly_id = CAST(@0 AS int) ORDER BY file_id", [o.id]);
    const needs = await query(
      `SELECT a.name AS name FROM sys.assembly_references r JOIN sys.assemblies a ON a.assembly_id = r.referenced_assembly_id
       WHERE r.assembly_id = CAST(@0 AS int) ORDER BY a.name`,
      [o.id],
    );
    const users = await query(
      `SELECT SCHEMA_NAME(x.schema_id) AS schema_name, x.name AS name, m.assembly_class AS class, m.assembly_method AS method
       FROM sys.assembly_modules m JOIN sys.objects x ON x.object_id = m.object_id WHERE m.assembly_id = CAST(@0 AS int)
       UNION ALL
       SELECT SCHEMA_NAME(t.schema_id), t.name, t.assembly_class, NULL FROM sys.assembly_types t WHERE t.assembly_id = CAST(@0 AS int)
       ORDER BY schema_name, name`,
      [o.id],
    );
    return {
      edit: alterWith(
        `ALTER ASSEMBLY ${quote(o.name)}\nWITH PERMISSION_SET = ${r.permission === "SAFE_ACCESS" ? "SAFE" : r.permission === "EXTERNAL_ACCESS" ? "EXTERNAL_ACCESS" : "UNSAFE"};`,
      ),
      definitionNote: "An assembly is compiled .NET code, so it has no SQL definition.",
      properties: props([
        // SQL Server reports 0.0.0.0 for every assembly that isn't signed
        ["Version", /version=(?!0\.0\.0\.0\b)([^,]+)/i.exec(String(r.clr_name))?.[1]],
        ["Full name", r.clr_name],
        ["Permission set", text(r.permission)?.toLowerCase().replace(/_/g, " ")],
        ["Visible", r.visible],
        ["Owner", r.owner],
        ["Created", r.created],
        ["Changed", r.changed],
        ...files.map((f): [string, unknown] => ["File", `${f.name} (${f.size} bytes)`]),
        ...needs.map((n): [string, unknown] => ["References", n.name]),
        ...users.map((u): [string, unknown] => ["Used by", `${u.schema_name}.${u.name} → ${[u.class, u.method].filter(Boolean).join(".")}`]),
      ]),
    };
  }

  async function userType(o: DbObject): Promise<Details> {
    const name = qualified(o);
    if (o.detail === "table") {
      const columns = await query(
        `SELECT c.name AS name, TYPE_NAME(c.user_type_id) AS type, c.max_length AS max_length, c.precision AS precision, c.scale AS scale, c.is_nullable AS nullable
         FROM sys.table_types t JOIN sys.columns c ON c.object_id = t.type_table_object_id
         WHERE t.user_type_id = CAST(@0 AS int) ORDER BY c.column_id`,
        [o.id],
      );
      return {
        definition: `CREATE TYPE ${name} AS TABLE (\n${columns.map((c) => `  ${quote(String(c.name))} ${mssqlType(c)} ${c.nullable ? "NULL" : "NOT NULL"}`).join(",\n")}\n);`,
        definitionNote: "Rebuilt from the catalog: keys, indexes, defaults and checks are not included.",
      };
    }
    const [r] = await query(
      `SELECT TYPE_NAME(t.system_type_id) AS type, t.max_length AS max_length, t.precision AS precision, t.scale AS scale, t.is_nullable AS nullable,
         a.name AS assembly, y.assembly_class AS class
       FROM sys.types t LEFT JOIN sys.assembly_types y ON y.user_type_id = t.user_type_id LEFT JOIN sys.assemblies a ON a.assembly_id = y.assembly_id
       WHERE t.user_type_id = CAST(@0 AS int)`,
      [o.id],
    );
    if (o.detail === "CLR") {
      return {
        definitionNote: `Written in .NET: the code is in the assembly "${r.assembly}".`,
        properties: props([["Assembly", r.assembly], ["Class", r.class]]),
      };
    }
    const definition = `CREATE TYPE ${name} FROM ${mssqlType(r)} ${r.nullable ? "NULL" : "NOT NULL"};`;
    return { definition, edit: recreateWith(definition, "This works only while nothing uses the type.") };
  }

  async function describe(o: DbObject): Promise<Details> {
    switch (o.type) {
      case "procedure":
      case "function":
        return routine(o);
      case "view": {
        const src = await source(o);
        return { ...src, properties: [...(src.properties ?? []), ...(await dates(o))] };
      }
      case "trigger": {
        const src = await source(o);
        const [r] = await query("SELECT is_disabled AS disabled, is_instead_of_trigger AS instead, create_date AS created, modify_date AS changed FROM sys.triggers WHERE object_id = CAST(@0 AS int)", [o.id]);
        const events = await query("SELECT type_desc AS name FROM sys.trigger_events WHERE object_id = CAST(@0 AS int) ORDER BY type", [o.id]);
        const when = events.map((e) => String(e.name).toLowerCase().replace(/_/g, " ")).join(", ");
        return {
          ...src,
          properties: [...(src.properties ?? []), ...props([["Runs", `${r.instead ? "instead of" : "after"} ${when}`], ["Enabled", !r.disabled], ["Created", r.created], ["Changed", r.changed]])],
        };
      }
      case "sequence": {
        // sql_variant columns, cast so that large values keep every digit
        const value = (c: string) => `CAST(${c} AS nvarchar(50))`;
        const [r] = await query(
          `SELECT TYPE_NAME(user_type_id) AS type, ${value("start_value")} AS start, ${value("increment")} AS step, ${value("minimum_value")} AS min,
             ${value("maximum_value")} AS max, ${value("current_value")} AS now, is_cycling AS cycle FROM sys.sequences WHERE object_id = CAST(@0 AS int)`,
          [o.id],
        );
        const edit = alterWith(`ALTER SEQUENCE ${qualified(o)}\n  INCREMENT BY ${r.step}\n  MINVALUE ${r.min}\n  MAXVALUE ${r.max}\n  ${r.cycle ? "" : "NO "}CYCLE;`);
        return { edit, properties: props([["Type", r.type], ["Start", r.start], ["Increment", r.step], ["Minimum", r.min], ["Maximum", r.max], ["Current value", r.now], ["Cycles", r.cycle]]) };
      }
      case "synonym": {
        const [r] = await query("SELECT base_object_name AS target FROM sys.synonyms WHERE object_id = CAST(@0 AS int)", [o.id]);
        const definition = `CREATE SYNONYM ${qualified(o)} FOR ${r.target};`;
        return { definition, edit: recreateWith(definition, "The synonym is dropped and created again, so permissions given on it are lost."), properties: props([["Points to", r.target]]) };
      }
      case "type":
        return userType(o);
      default:
        return assembly(o);
    }
  }

  return {
    types: async () => Object.keys(queries) as DbObjectType[],
    async find(type, id) {
      const q = queries[type]!;
      const rows = id === undefined
        ? await query(`${q.sql} ORDER BY schema_name, name OFFSET 0 ROWS FETCH NEXT ${MAX_OBJECTS_PER_TYPE + 1} ROWS ONLY`)
        : await query(`${q.sql} AND ${q.id} = @0`, [id]);
      return rows.map((r) => toObject(type, r));
    },
    describe,
    templates: {
      view: "CREATE VIEW dbo.new_view AS\nSELECT 1 AS id;",
      procedure: "CREATE PROCEDURE dbo.new_procedure\n  @item_id int\nAS\nBEGIN\n  SET NOCOUNT ON;\n  SELECT @item_id AS item_id;\nEND;",
      function: "CREATE FUNCTION dbo.new_function(@a int, @b int)\nRETURNS int\nAS\nBEGIN\n  RETURN @a + @b;\nEND;",
      trigger: "CREATE TRIGGER dbo.new_trigger ON dbo.table_name\nAFTER UPDATE\nAS\nBEGIN\n  SET NOCOUNT ON;\nEND;",
      sequence: "CREATE SEQUENCE dbo.new_sequence AS bigint\n  START WITH 1\n  INCREMENT BY 1;",
      type: "CREATE TYPE dbo.new_type FROM nvarchar(50) NOT NULL;",
      synonym: "CREATE SYNONYM dbo.new_synonym FOR dbo.table_name;",
      assembly: "-- FROM takes a path on the database server, or the DLL's bytes as 0x…\nCREATE ASSEMBLY new_assembly\nFROM 'C:\\path\\to\\assembly.dll'\nWITH PERMISSION_SET = SAFE;",
    },
    canRollback: true,
    literal: async () => (value) => `N${stringLiteral(value)}`,
    async run(o, args, run) {
      const ctx = { ...run, messages: [] as string[] };
      const given = (i: number) => !("useDefault" in args[i]);
      const inputs = args.flatMap((a, i) => ("useDefault" in a ? [] : [{ name: `studio_${i}`, value: a.value }]));
      if (o.type === "function") {
        const list = o.parameters.map((_p, i) => (given(i) ? `@studio_${i}` : "DEFAULT")).join(", ");
        const sql = o.returns === "TABLE" ? `SELECT TOP (${ctx.limit + 1}) * FROM ${qualified(o)}(${list})` : `SELECT ${qualified(o)}(${list}) AS result`;
        const r = await batch(sql, inputs, ctx);
        return { sets: r.recordsets, out: [], affected: null, messages: ctx.messages };
      }
      const outs = o.parameters.map((p, i) => ({ p, i })).filter(({ p, i }) => p.mode !== "in" && given(i));
      const sql = [
        "DECLARE @studio_code int;",
        ...outs.map(({ p, i }) => `DECLARE @studio_out_${i} ${p.type} = @studio_${i};`),
        `EXEC @studio_code = ${qualified(o)} ${o.parameters
          .flatMap((p, i) => (!given(i) ? [] : [`${p.name} = ${p.mode === "in" ? `@studio_${i}` : `@studio_out_${i} OUTPUT`}`]))
          .join(", ")};`,
        `SELECT @studio_code AS code${outs.map(({ i }) => `, @studio_out_${i} AS v${i}`).join("")};`,
      ].join("\n");
      const r = await batch(sql, inputs, ctx);
      const last = r.recordsets[r.recordsets.length - 1][0];
      const affected = r.rowsAffected.slice(0, -1); // the last count is our own SELECT
      return {
        sets: r.recordsets.slice(0, -1),
        out: [...outs.map(({ p, i }) => ({ name: p.name, value: last[`v${i}`] })), ...(last.code ? [{ name: "Return code", value: last.code }] : [])],
        affected: affected.length ? affected[affected.length - 1] : null,
        messages: ctx.messages,
      };
    },
    callSql(o, parameters, returns, values) {
      if (o.detail === "CLR aggregate") return null;
      const value = (i: number) => {
        const v = values?.[i];
        return !v ? "NULL" : "useDefault" in v ? "DEFAULT" : v.sql;
      };
      if (o.type === "function") {
        const args = callArguments(parameters.map((p, i) => ({ value: value(i), about: `${p.name} ${p.type}` })));
        return returns === "TABLE" ? `SELECT * FROM ${qualified(o)}${args};` : `SELECT ${qualified(o)}${args} AS result;`;
      }
      // a procedure's argument is left out to take its default
      const passed = parameters.filter((_p, i) => !(values?.[i] && "useDefault" in values[i]!));
      const out = passed.filter((p) => p.mode !== "in");
      return [
        ...out.map((p) => {
          const v = values?.[parameters.indexOf(p)];
          return `DECLARE ${p.name} ${p.type}${v && "sql" in v ? ` = ${v.sql}` : ""};`;
        }),
        `EXEC ${qualified(o)}${passed.length ? "" : ";"}`,
        ...passed.map((p, i) => `  ${p.name} = ${p.mode === "in" ? value(parameters.indexOf(p)) : `${p.name} OUTPUT`}${i < passed.length - 1 ? "," : ";"} -- ${p.type}`),
        ...(out.length ? [`SELECT ${out.map((p) => `${p.name} AS ${quote(p.name.slice(1))}`).join(", ")};`] : []),
      ].join("\n");
    },
    dropSql(o) {
      if (o.type === "assembly") return `DROP ASSEMBLY ${quote(o.name)}`;
      if (o.type === "trigger" && !o.schema) return `DROP TRIGGER ${quote(o.name)} ON DATABASE`;
      return `DROP ${o.detail === "CLR aggregate" ? "AGGREGATE" : o.type.toUpperCase()} ${qualified(o)}`;
    },
    replace,
    recreate: (_o, drop, create) => recreateInTransaction(ds, [drop, create]),
  };
}

/* ------------------------------------------------------------------ */
/* SQLite                                                              */
/* ------------------------------------------------------------------ */

function sqliteReader(ds: DataSource): CatalogReader {
  const query = (sql: string, params: unknown[] = []): Promise<Row[]> => ds.query(sql, params);
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  return {
    types: async () => ["view", "trigger"],
    async find(type, id) {
      // sqlite_master, not sqlite_schema: that name needs SQLite 3.33
      const sql = `SELECT name AS id, NULL AS schema_name, name AS name, NULL AS signature,
          CASE WHEN type = 'trigger' THEN tbl_name END AS parent, NULL AS detail FROM sqlite_master WHERE type = ?`;
      const rows = id === undefined
        ? await query(`${sql} ORDER BY name LIMIT ${MAX_OBJECTS_PER_TYPE + 1}`, [type])
        : await query(`${sql} AND name = ?`, [type, id]);
      return rows.map((r) => toObject(type, r));
    },
    async describe(o) {
      const [r] = await query("SELECT sql AS definition FROM sqlite_master WHERE type = ? AND name = ?", [o.type, o.id]);
      return { definition: text(r.definition), edit: recreateWith(String(r.definition)) };
    },
    templates: {
      view: "CREATE VIEW new_view AS\nSELECT 1 AS id;",
      trigger: "CREATE TRIGGER new_trigger\nAFTER UPDATE ON table_name\nBEGIN\n  SELECT 1;\nEND;",
    },
    dropSql: (o) => `DROP ${o.type.toUpperCase()} ${quote(o.name)}`,
    async recreate(o, drop, create) {
      // dropping a view also drops its INSTEAD OF triggers
      const triggers = o.type === "view" ? await query("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", [o.name]) : [];
      await recreateInTransaction(ds, [drop, create, ...triggers.map((t) => String(t.sql))]);
    },
  };
}

/* ------------------------------------------------------------------ */

const READERS: Record<string, (ds: DataSource) => CatalogReader> = {
  postgres: postgresReader,
  mysql: mysqlReader,
  mariadb: mysqlReader,
  mssql: mssqlReader,
  sqlite: sqliteReader,
  "better-sqlite3": sqliteReader,
  sqljs: sqliteReader,
};

const readerFor = (ds: DataSource) => (Object.prototype.hasOwnProperty.call(READERS, ds.options.type) ? READERS[ds.options.type] : null);

/** Whether Studio can read this database's catalog. */
export const supportsDbObjects = (ds: DataSource) => !!readerFor(ds);

function reader(ds: DataSource): CatalogReader {
  const create = readerFor(ds);
  if (!create) throw new StudioError(`Database objects are not available for ${ds.options.type}`);
  return create(ds);
}

/**
 * Every object, without definitions. Types are read one after another, so an embedded Studio
 * holds at most one of the app's connections. A type that fails is reported, not fatal.
 */
export async function listDbObjects(ds: DataSource): Promise<DbObjectList> {
  const r = reader(ds);
  const result: DbObjectList = { types: await r.types(), objects: [], errors: [], truncated: false, templates: {} };
  for (const type of result.types) if (r.templates[type]) result.templates[type] = r.templates[type];
  for (const type of result.types) {
    try {
      const found = await r.find(type);
      if (found.length > MAX_OBJECTS_PER_TYPE) {
        found.length = MAX_OBJECTS_PER_TYPE;
        result.truncated = true;
      }
      for (const o of found) result.objects.push(o);
    } catch (e) {
      result.errors.push({ type, message: databaseMessage(e) });
    }
  }
  return result;
}

async function assertType(r: CatalogReader, type: DbObjectType) {
  if (!(await r.types()).includes(type)) throw new StudioError(`Unknown object type "${type}"`);
}

/** One object with its definition, parameters and properties. */
export async function describeDbObject(ds: DataSource, type: DbObjectType, id: string): Promise<DbObjectDetails> {
  return describe(reader(ds), type, id);
}

async function describe(r: CatalogReader, type: DbObjectType, id: string): Promise<DbObjectDetails> {
  await assertType(r, type);
  if (typeof id !== "string") throw new StudioError("An object id is required");
  // compared again here: some collations ignore case
  const object = (await r.find(type, id)).find((o) => o.id === id);
  if (!object) throw new StudioError(`This ${label(type)} no longer exists`);
  const details = await r.describe(object);
  const runs = type === "procedure" || type === "function";
  return {
    ...object,
    definition: null,
    definitionNote: null,
    parameters: [],
    returns: null,
    properties: [],
    edit: null,
    dropSql: r.dropSql(object),
    canCascade: !!r.canCascade,
    callSql: (runs && r.callSql?.(object, details.parameters ?? [], details.returns ?? null)) || null,
    changesData: true,
    canRollback: runs && !!r.run && !!r.canRollback,
    ...details,
  };
}

const label = (type: DbObjectType) => type.replace("-", " ");
const KEYWORDS: Partial<Record<DbObjectType, string>> = {
  "materialized-view": "MATERIALIZED\\s+VIEW",
  procedure: "PROC(?:EDURE)?",
  function: "(?:FUNCTION|AGGREGATE)",
  type: "(?:TYPE|DOMAIN)",
};
const ANY_KIND = "TABLE|INDEX|MATERIALIZED|VIEW|PROC|PROCEDURE|FUNCTION|AGGREGATE|TRIGGER|EVENT|SEQUENCE|TYPE|DOMAIN|SYNONYM|ASSEMBLY|EXTENSION";

/**
 * Guards against running the wrong text over an existing object, which Studio may drop first:
 * the first kind of object the statement names must be the expected one. Not a security
 * boundary, as whoever can save can also run any SQL.
 */
function assertStatement(type: DbObjectType, sql: string, verbs: string) {
  const code = sql
    .replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "")
    .replace(/`[^`]*`|"[^"]*"/g, "``"); // DEFINER = `view`@`%`
  // OR REPLACE, OR ALTER, DEFINER = …, ALGORITHM = … may stand between the verb and the kind
  const expected = new RegExp(`^(?:${verbs})\\s(?:(?!\\b(?:${ANY_KIND})\\b)[^;(])*?\\b${KEYWORDS[type] ?? type}\\b`, "i");
  if (!expected.test(code)) throw new StudioError(`Expected a ${verbs.replace("|", " or ")} ${label(type).toUpperCase()} statement`);
}

/** Create an object, or edit an existing one. */
export async function saveDbObject(
  ds: DataSource,
  req: { type: DbObjectType; id?: string; sql: string; base?: string },
): Promise<{ mode: "create" | DbObjectEdit["mode"] }> {
  const r = reader(ds);
  await assertType(r, req.type);
  if (typeof req.sql !== "string" || !req.sql.trim()) throw new StudioError("The statement is empty");
  const run = async () => {
    try {
      await ds.query(req.sql);
    } catch (e) {
      throw new StudioError(databaseMessage(e), req.sql);
    }
  };
  if (req.id === undefined) {
    assertStatement(req.type, req.sql, "CREATE");
    await run();
    return { mode: "create" };
  }
  const current = await describe(r, req.type, req.id);
  if (!current.edit) throw new StudioError(`This ${label(req.type)} can't be edited`);
  const { mode, sql: original } = current.edit;
  if (req.base !== undefined && req.base !== original) {
    throw new StudioError(`Someone changed this ${label(req.type)} since you opened it. Reload it and apply your change again.`);
  }
  assertStatement(req.type, req.sql, mode === "recreate" ? "CREATE" : "CREATE|ALTER");
  if (mode === "recreate") await r.recreate(current, current.dropSql, req.sql, original);
  else if (mode === "replace" && r.replace) await r.replace(current, req.sql);
  else await run();
  return { mode };
}

export interface RunOptions {
  /** Run it in a transaction and roll that back, where the object's `canRollback` says it can. */
  rollback?: boolean;
  /** Abort it to stop the run, with the reason as the error to report. */
  signal?: AbortSignal;
}

/**
 * Run a procedure or function. What it changes is kept, unless `rollback` is asked for: without
 * it there is no transaction around a procedure.
 */
export async function runDbObject(ds: DataSource, type: DbObjectType, id: string, args: DbObjectArgument[], options: RunOptions = {}): Promise<DbObjectRunResult> {
  const r = reader(ds);
  const o = await describe(r, type, id);
  if (!o.callSql || !r.run) throw new StudioError(`Studio can't run this ${label(type)}`);
  checkArguments(o, args);
  const rollback = options.rollback === true;
  if (rollback && !o.canRollback) {
    throw new StudioError(`Studio can't roll back a run on ${ds.options.type}: some statements there commit by themselves`);
  }
  const signal = options.signal ?? new AbortController().signal;
  const started = performance.now();
  try {
    if (signal.aborted) throw signal.reason;
    const result = await r.run(o, args, { rollback, signal, limit: RUN_MAX_ROWS });
    return {
      sets: result.sets.map((set) => set.slice(0, RUN_MAX_ROWS)),
      truncated: result.sets.map((set, i) => set.length > RUN_MAX_ROWS || !!result.truncated?.[i]),
      out: result.out,
      affected: result.affected,
      // the database may finish before it gets to cancel (MySQL lets an interrupted SLEEP return)
      messages: signal.aborted ? [...result.messages, "It finished before it could be stopped."] : result.messages,
      rolledBack: rollback,
      durationMs: Math.round(performance.now() - started),
    };
  } catch (e) {
    if (signal.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason.message : "Stopped";
      throw new StudioError(`${reason}. ${rollback ? "What it changed was rolled back." : "What it changed before it stopped may have been kept."}`);
    }
    throw e instanceof StudioError ? e : new StudioError(databaseMessage(e));
  }
}

/** The statement that runs a procedure or function with these arguments, to edit in the SQL view. */
export async function callDbObject(ds: DataSource, type: DbObjectType, id: string, args: DbObjectArgument[]): Promise<{ sql: string }> {
  const r = reader(ds);
  const o = await describe(r, type, id);
  if (!o.callSql || !r.callSql) throw new StudioError(`Studio can't run this ${label(type)}`);
  checkArguments(o, args);
  const literal = r.literal ? await r.literal() : stringLiteral;
  const values = args.map((a): CallValue => ("useDefault" in a ? a : { sql: a.value === null ? "NULL" : literal(a.value) }));
  return { sql: r.callSql(o, o.parameters, o.returns, values) ?? o.callSql };
}

/** One argument per parameter: a text value, NULL, or the default of a parameter that has one. */
function checkArguments(o: DbObjectDetails, args: DbObjectArgument[]) {
  const type = o.type;
  if (!Array.isArray(args) || args.length !== o.parameters.length) {
    throw new StudioError(`Expected ${o.parameters.length} argument${o.parameters.length === 1 ? "" : "s"}. If the ${label(type)} changed, reload it.`);
  }
  o.parameters.forEach((p, i) => {
    const arg = args[i] as { value?: unknown; useDefault?: unknown } | null;
    if (arg?.useDefault === true) {
      if (!p.optional) throw new StudioError(`${p.name || `Argument ${i + 1}`} has no default`);
    } else if (!arg || "useDefault" in arg || !(arg.value === null || typeof arg.value === "string")) {
      throw new StudioError(`${p.name || `Argument ${i + 1}`} needs a text value, null or its default`);
    }
  });
}

/** Drop an object. Without `cascade`, the database refuses while others depend on it. */
export async function dropDbObject(ds: DataSource, type: DbObjectType, id: string, cascade: boolean): Promise<{ sql: string }> {
  const r = reader(ds);
  if (cascade && !r.canCascade) throw new StudioError("This database has no DROP … CASCADE for objects");
  const object = await describe(r, type, id);
  const sql = object.dropSql + (cascade ? " CASCADE" : "");
  try {
    await ds.query(sql);
  } catch (e) {
    throw new StudioError(databaseMessage(e), sql);
  }
  return { sql };
}
