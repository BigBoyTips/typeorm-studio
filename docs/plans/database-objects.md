# Plan: browse database objects (views, procedures, functions, triggers, assemblies)

Status: done. Branch: `feat/db-function`.

The decisions at the end are made: read-only mode shows definitions, the first
release includes create, edit and drop forms, and all listed types ship at once.

## Goal

Add an **Objects** view to Studio. It lists what lives in the database besides
tables, and shows each object's definition, parameters and details. Objects can be created,
edited and dropped.

Studio knows only TypeORM entity metadata today (`introspect()` in
`src/adapter.ts`). Procedures, functions and triggers aren't in that metadata,
so this feature reads the database catalog. It stays separate from
`introspect`, which is computed once and must stay fast.

### In scope

- List, search and filter objects by type and schema.
- Show the definition (highlighted, read-only), parameters and properties.
- Copy a definition, or open it in the SQL view.
- Create, edit and drop objects with forms. Off in read-only mode.

### Out of scope

- A form that runs a procedure. Phase 3 inserts a call template instead.
- MongoDB, Oracle, CockroachDB and others. They report the capability as off.
- Downloading assembly binaries. Only their metadata is shown.

## What each database provides

| Type | PostgreSQL | MySQL / MariaDB | SQL Server | SQLite |
|---|---|---|---|---|
| View | yes | yes | yes | yes |
| Materialized view | yes | - | - (indexed views are views) | - |
| Procedure | yes (11+) | yes | yes, incl. CLR | - |
| Function | yes, incl. aggregate and window | yes | yes: scalar, table-valued, CLR | - |
| Trigger | yes | yes | yes, incl. database-level | yes |
| Sequence | yes | MariaDB only | yes | - |
| Event | - | yes | - | - |
| Custom type | enum, domain, composite | - | alias and table types | - |
| Synonym | - | - | yes | - |
| Assembly | - | - | yes | - |
| Extension | yes | - | - | - |

Assemblies exist only in SQL Server. The UI shows only the types the connected
database supports.

## Backend

### Types (`src/types.ts`)

```ts
export type DbObjectType =
  | "view" | "materialized-view" | "procedure" | "function" | "trigger"
  | "sequence" | "event" | "type" | "synonym" | "assembly" | "extension";

export interface DbObject {
  /** Opaque key within its type: an oid, object_id or qualified name. */
  id: string;
  type: DbObjectType;
  schema: string | null;
  name: string;
  /** Tells overloads apart, e.g. "(integer, text)". */
  signature: string | null;
  /** The table a trigger belongs to. */
  parent: string | null;
  /** Short label, e.g. "plpgsql", "CLR", "table-valued". */
  detail: string | null;
}

export interface DbObjectList {
  types: DbObjectType[];
  objects: DbObject[];
  /** Types that couldn't be read; the others are still returned. */
  errors: { type: DbObjectType; message: string }[];
  truncated: boolean;
}

export interface DbObjectDetails extends DbObject {
  definition: string | null;
  /** Why there is no definition: encrypted, CLR, no permission. */
  definitionNote: string | null;
  parameters: { name: string; type: string; mode: "in" | "out" | "inout"; default: string | null }[];
  returns: string | null;
  properties: { label: string; value: string }[];
}
```

### Procedures (`src/server.ts`)

| procedure | payload | result |
|---|---|---|
| `db-objects` | none | `DbObjectList` |
| `db-object` | `type, id` | `DbObjectDetails` |

- Add both to `StudioRequest`, the `handle` switch and `READ_ONLY_PROCEDURES`.
- Add `capabilities.dbObjects`.
- Add a handler option `dbObjects?: boolean` (default `true`), like `insights`.
  Definitions can reveal business logic or embedded secrets, and read-only
  users can't see them today, so embedders need a way to turn this off.

| `db-object-save` | `type, sql, id?, base?` | `{ mode }` |
| `db-object-drop` | `type, id, cascade?` | `{ sql }` |

Saving works in one of three ways, depending on the object:

- **replace**: `CREATE OR REPLACE` or `CREATE OR ALTER`, which keeps permissions.
- **recreate**: drop and create, in one transaction where DDL can be rolled
  back. MySQL can't do that: a routine is tried under a temporary name first,
  and a trigger or event is restored if the new version fails.
- **alter**: sequences, types, extensions and assemblies have no source to edit,
  so the form starts from an `ALTER` statement.

`base` is the statement the edit started from. The save is refused if the object
changed since.

### Catalog readers (new file `src/objects.ts`)

One reader per database family, picked by `dataSource.options.type`:

```ts
interface CatalogReader {
  types: DbObjectType[];
  list(type: DbObjectType): Promise<DbObject[]>;
  describe(type: DbObjectType, id: string): Promise<DbObjectDetails | null>;
}
```

| Database | List from | Definition from |
|---|---|---|
| PostgreSQL | `pg_class` (relkind `v`, `m`, `S`), `pg_proc` (`prokind`), `pg_trigger`, `pg_type`, `pg_extension` | `pg_get_viewdef`, `pg_get_functiondef`, `pg_get_triggerdef` |
| MySQL / MariaDB | `information_schema` `VIEWS`, `ROUTINES`, `TRIGGERS`, `EVENTS`; MariaDB sequences are in `TABLES` | `SHOW CREATE VIEW / PROCEDURE / FUNCTION / TRIGGER / EVENT` |
| SQL Server | `sys.objects`, `sys.triggers`, `sys.sequences`, `sys.synonyms`, `sys.types`, `sys.assemblies` | `sys.sql_modules`; for assemblies `sys.assembly_files` and `sys.assembly_modules` |
| SQLite | `sqlite_master` | the `sql` column |

Rules for every reader:

1. **Identifiers.** `id` comes from the client. Always bind it as a parameter.
   `SHOW CREATE` can't take parameters, so first find the object in the catalog
   with a bound query, then escape the name the catalog returned.
2. **One query at a time.** An embedded Studio shares the app's connection
   pool, so don't run all the list queries in parallel.
3. **Partial failure.** If one type fails, for example for lack of permission,
   add it to `errors` and go on.
4. **Limit.** Return at most 5,000 objects per type and set `truncated`.
5. **No definitions in the list.** They load when an object is opened.
6. **No cache.** The catalog can change at any time.

Details that are easy to get wrong:

- **PostgreSQL**: `pg_get_functiondef` raises an error for aggregates, so build
  a short description for those. Use the oid as `id` because functions can be
  overloaded. Skip system schemas, internal triggers (`tgisinternal`) and
  anything an extension owns (`pg_depend.deptype = 'e'`). Otherwise PostGIS
  alone adds hundreds of functions.
- **MySQL**: alias every column, because MySQL 8 returns `information_schema`
  names in upper case. Read the current database plus any schema the entities
  use. `SHOW CREATE` returns a null body without enough privilege: set
  `definitionNote`.
- **SQL Server**: database-level triggers are in `sys.triggers` but not in
  `sys.objects`. The definition is null for encrypted and CLR modules: explain
  which one it is. For assemblies, show version, permission set, file names and
  sizes, and the procedures and functions that use them. Never select the
  binary content. List only `is_user_defined = 1`.
- **SQLite**: use `sqlite_master`. `sqlite_schema` needs version 3.33.

## Existing code this feature affects

Opening definitions in the SQL view exposes two current problems:

1. **False lint errors** (`lint()`, `src/adapter.ts:864`). `splitStatements`
   cuts a procedure body at its inner semicolons. An inner `UPDATE` or `SELECT`
   that uses a parameter is then sent to `EXPLAIN` alone and marked as an
   error. PostgreSQL `$$` bodies are safe; MySQL, SQL Server and SQLite trigger
   bodies aren't. Fix: skip linting when the text contains a
   `CREATE / ALTER … PROCEDURE | FUNCTION | TRIGGER | EVENT` statement.
2. **`CALL` shows no rows on MySQL** (`raw()`, `src/adapter.ts:816`). The
   driver returns nested arrays for `CALL`, and `raw()` filters arrays out.
   Fix: show the first result set.

## UI (`ui/index.html`, `ui/app.js`, `ui/styles.css`)

```
+----------------------------------------------------------------+
| [Search objects…] [Schema v]                         [Refresh] |
| All 24 · Views 6 · Procedures 5 · Functions 9 · Triggers 4     |
+----------------------+-----------------------------------------+
| PROCEDURES           | public.close_order(integer)             |
|  close_order         | Procedure · plpgsql  [Copy] [Open in SQL]|
|  refund_order        |-----------------------------------------|
| FUNCTIONS            | Parameters   order_id  integer  in      |
|  order_total         | Definition                              |
|  order_total(int)    |   CREATE OR REPLACE PROCEDURE …         |
+----------------------+-----------------------------------------+
```

- Add an **Objects** item to the **⋯** menu, shown when `S.caps.dbObjects`.
- The list of view names is repeated at `ui/app.js` lines 128, 517 and 554.
  Move it to one constant before adding `"objects"`.
- Keep the open object in the URL: `#view=objects&object=<type>:<id>`. If it no
  longer exists, show the list with a short message. If the capability is off,
  fall back to the table view, as `boot()` does for SQL.
- The schema filter uses the schemas found in `db-objects`. The sidebar picker
  can't be reused, because it only lists schemas that have entities.
- Show definitions in the existing CodeMirror bundle. Add a `readOnly` option
  to `createSqlEditor` in `ui-src/codemirror-entry.js` and run
  `npm run build:ui`. It still loads only when needed.
- If a view or trigger table matches an entity, link to it with `openTable`.
- **Open in SQL** uses `openSqlWith`, which replaces the current draft. Save
  the draft to history first. Hide the button when `sqlEditor` is off.
- States to design: loading, no objects, no search match, some types failed,
  definition not available.
- Keyboard: arrow keys move through the list and Enter opens. On narrow
  screens, the list and the details stack.
- Add both procedures to `LOGGED`, so the Console shows their SQL.

## Phases

Each phase can be merged by itself.

### Phase 1: backend

- [x] Types, procedures, capability and `dbObjects` option
- [x] `src/objects.ts` with the SQLite and PostgreSQL readers
- [x] MySQL / MariaDB reader
- [x] SQL Server reader, including assemblies
- [x] Tests for each reader

Done when `db-objects` and `db-object` return correct data on all five
databases, in normal and read-only mode.

### Phase 2: Objects view

- [x] Shared view-name constant, menu item, URL state
- [x] List with search, type and schema filters
- [x] Details panel with read-only editor and Copy
- [x] Lint fix, then **Open in SQL**
- [x] e2e steps; a view and a trigger in `example/seed.ts`
- [x] README (features, options, protocol, security), CHANGELOG, screenshot

Done when the e2e suite passes and a user can find and read a procedure without
writing SQL.

### Phase 3: extras

- [x] `raw()` fix for MySQL `CALL`
- [x] **Insert call**: puts a `CALL`, `EXEC` or `SELECT fn(…)` template in the
      SQL view and never runs it by itself
- [x] Procedures and functions in the simulation databases
- [x] Object names in SQL autocomplete

## Tests

Add them to `test/adapter.test.js`, not a new file. `node --test` runs files in
parallel, and this suite drops the schema of the shared database on start.

- Each type the database supports is listed, with the right schema and parent.
- Definitions contain the expected body, and parameters have type and mode.
- PostgreSQL overloads are separate, and extension functions are left out.
- A name with quotes, and an `id` such as `x'; DROP TABLE …`, are harmless.
- An unknown id or type gives a clear `StudioError`.
- One failing type still returns the others.
- Read-only mode works, and `dbObjects: false` blocks both procedures.
- MongoDB reports the capability as off (`test/mongo.test.js`).
- Linting a `CREATE TRIGGER` or `CREATE PROCEDURE` gives no false errors.

Setup needed:

- **MySQL**: the `studio` user can't create functions or triggers while binary
  logging is on (error 1419). Add
  `command: --log-bin-trust-function-creators=1` to `docker-compose.yml`.
- **Cleanup**: `dropSchema` doesn't remove procedures and functions, so the
  tests must drop their own before and after.
- **SQL Server**: not in `docker-compose.yml`; set `MSSQL_URL`. Creating an
  assembly needs CLR enabled, so test the query automatically and check a real
  assembly by hand once.
- **CI** runs SQLite only. Most of this feature is specific to one database,
  so add a job with PostgreSQL and MySQL service containers.

## Risks

| Risk | What we do |
|---|---|
| Definitions show sensitive code | Same token and host checks as today, the `dbObjects` option, a README security note |
| Databases with thousands of objects | Limit per type, definitions loaded on demand, extension objects skipped |
| Limited database permissions | Errors per type, and a clear note when a definition is missing |
| Catalog differences between versions | Support PostgreSQL 11+, MySQL 8+, MariaDB 10.6+, SQL Server 2017+; older versions show an error per type |

## Decisions (confirmed)

1. **Read-only mode shows definitions**, with the `dbObjects: false` option to
   turn it off.
2. **Create, edit and drop forms** are part of the first release.
3. **All listed types** ship at once.
