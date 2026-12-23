// Run with: npm run build && npm test
require("reflect-metadata");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { DataSource, EntitySchema } = require("typeorm");
const { jsonReplacer } = require("../dist/adapter");
const { createStudioDispatcher, RUN_MAX_ROWS } = require("../dist");
const { splitStatements, splitBatches, skipToken, codeOnly } = require("../dist/sql-text");

// TEST_DB=postgres|mysql|mariadb|mssql runs the same suite against a live server (see CONTRIBUTING.md, "Tests").
// MongoDB has its own suite (test/mongo.test.js).
// "sqljs" is SQLite too, through sql.js.
const SQLJS = process.env.TEST_DB === "sqljs";
const DB = SQLJS ? "sqlite" : process.env.TEST_DB || "sqlite";
const CONNECTIONS = {
  sqlite: SQLJS ? { type: "sqljs", driver: require("sql.js") } : { type: "better-sqlite3", database: ":memory:" },
  postgres: { type: "postgres", url: process.env.PG_URL || "postgres://postgres@127.0.0.1:5433/studio" },
  mysql: { type: "mysql", url: process.env.MYSQL_URL || "mysql://studio:studio@127.0.0.1:3307/studio" },
  mariadb: { type: "mariadb", url: process.env.MARIADB_URL || "mysql://studio:studio@127.0.0.1:3308/studio" },
  mssql: (() => {
    // TypeORM's mssql driver takes no `url`, so split it here.
    const u = new URL(process.env.MSSQL_URL || "mssql://sa:Studio_Pass1@127.0.0.1:14330/studio");
    return {
      type: "mssql",
      host: u.hostname,
      port: Number(u.port || 1433),
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.slice(1),
      options: { trustServerCertificate: true },
    };
  })(),
};
const DIALECT = { sqlite: "sqlite", postgres: "postgresql", mysql: "mysql", mariadb: "mariadb", mssql: "mssql" }[DB];
const Author = new EntitySchema({
  name: "Author",
  columns: {
    id: { type: Number, primary: true, generated: true },
    name: { type: String, comment: "Pen name, as printed on the cover" },
    kind: { type: "simple-enum", enum: ["human", "bot"], default: "human" },
    meta: { type: "simple-json", nullable: true },
  },
  relations: {
    books: { type: "one-to-many", target: "Book", inverseSide: "author" },
    agency: { type: "many-to-one", target: "Agency", nullable: true, onDelete: "SET NULL" },
    passport: { type: "one-to-one", target: "Passport", inverseSide: "author" },
  },
});
// For joined columns: a second hop (Book → Author → Agency) and both sides of a one-to-one.
const Agency = new EntitySchema({
  name: "Agency",
  columns: { id: { type: Number, primary: true, generated: true }, name: { type: String } },
});
const Passport = new EntitySchema({
  name: "Passport",
  columns: { id: { type: Number, primary: true, generated: true }, number: { type: String }, pin: { type: String, select: false, nullable: true } },
  uniques: [{ name: "UQ_passport_number", columns: ["number"] }],
  relations: { author: { type: "one-to-one", target: "Author", inverseSide: "passport", joinColumn: true, nullable: true, onDelete: "CASCADE" } },
});
const Book = new EntitySchema({
  name: "Book",
  columns: {
    id: { type: Number, primary: true, generated: true },
    title: { type: String },
    pages: { type: "integer", default: 0 },
    published: { type: Boolean, default: false },
    created: { type: DB === "postgres" ? "timestamp" : "datetime", createDate: true },
  },
  relations: {
    author: { type: "many-to-one", target: "Author", inverseSide: "books", nullable: true, onDelete: "SET NULL" },
    genres: { type: "many-to-many", target: "Genre", joinTable: true },
  },
  indices: [{ name: "IDX_book_title_published", columns: ["title", "published"] }],
  // TypeORM doesn't manage CHECK constraints on MySQL or MariaDB
  checks: DB === "mysql" || DB === "mariadb" ? [] : [{ name: "CHK_book_id", expression: "id > 0" }],
});
// A many-to-many relation, for its junction table (book_genres_genre).
const Genre = new EntitySchema({
  name: "Genre",
  columns: { id: { type: Number, primary: true, generated: true }, name: { type: String } },
});

let ds, call;
before(async () => {
  ds = new DataSource({ ...CONNECTIONS[DB], entities: [Author, Book, Agency, Passport, Genre], synchronize: true, dropSchema: true });
  await ds.initialize();
  const d = createStudioDispatcher(ds);
  call = async (req) => {
    const r = await d(req);
    if (!r.ok) throw Object.assign(new Error(r.error.message), r.error);
    return r.result;
  };
  const agency = await ds.getRepository("Agency").save({ name: "Acme" });
  const a = await ds.getRepository("Author").save([{ name: "Ann", agency }, { name: "Bob_%", kind: "bot" }]);
  await ds.getRepository("Passport").save({ number: "P-1", author: a[0] });
  await ds.getRepository("Book").save(
    Array.from({ length: 30 }, (_, i) => ({ title: `Book ${i}`, pages: i * 10, published: i % 2 === 0, author: a[i % 2] })),
  );
});
after(() => ds.destroy());

const f = (column, operator, value, after = "and") => ({ kind: "ColumnFilter", id: column, column, operator, value, after });
const g = (filters, after = "and") => ({ kind: "FilterGroup", id: "g", after, filters });

test("introspect flags select: false columns as masked", async () => {
  const meta = await call({ procedure: "introspect" });
  const col = (t, c) => meta.tables.find((x) => x.id === t).columns.find((x) => x.name === c);
  assert.equal(col("Passport", "pin").isMasked, true);
  assert.equal(col("Passport", "number").isMasked, false);
});

test("introspect exposes entities, FK join columns and relations", async () => {
  const r = await call({ procedure: "introspect" });
  const book = r.tables.find((t) => t.id === "Book");
  assert.deepEqual(book.primaryKeys, ["id"]);
  const authorT = r.tables.find((t) => t.id === "Author");
  assert.equal(authorT.comment, null, "EntitySchema has no table comment; @Entity({ comment }) does");
  assert.equal(authorT.columns.find((c) => c.name === "name").comment, "Pen name, as printed on the cover");
  assert.equal(authorT.columns.find((c) => c.name === "kind").comment, null);
  assert.equal(book.comment, null);
  const fk = book.columns.find((c) => c.name === "authorId");
  assert.deepEqual(fk.fk, { entity: "Author", column: "id", relation: "author" });
  const author = r.tables.find((t) => t.id === "Author");
  assert.equal(author.columns.find((c) => c.name === "kind").group, "enum");
  assert.deepEqual(author.relations[0].inverseJoinColumns, [{ column: "authorId", referencedColumn: "id" }]);
});

test("table-structure reads indexes and constraints from the database", async () => {
  const b = await call({ procedure: "table-structure", table: "Book" });
  assert.deepEqual(b.primaryKey, ["id"]);
  const idx = b.indexes.find((i) => i.name === "IDX_book_title_published");
  assert.ok(idx, JSON.stringify(b.indexes));
  assert.deepEqual([...idx.columns].sort(), ["published", "title"]);
  assert.equal(idx.unique, false);
  if (DB !== "mysql" && DB !== "mariadb") assert.ok(b.checks.some((c) => c.name === "CHK_book_id" && /id/.test(c.expression)), JSON.stringify(b.checks));
  const p = await call({ procedure: "table-structure", table: "Passport" });
  // MySQL and MariaDB keep a unique constraint as a unique index
  const uq = [...p.uniques, ...p.indexes.filter((i) => i.unique)].find((u) => u.name === "UQ_passport_number");
  assert.deepEqual(uq && uq.columns, ["number"], JSON.stringify(p));
  await assert.rejects(call({ procedure: "table-structure", table: "Nope" }), /Unknown entity/);
});

test("row-estimates reads table sizes from the catalog", async () => {
  // the catalogs are refreshed by ANALYZE; SQL Server's partition counts and SQLite's COUNT are current
  if (DB === "postgres") await ds.query("ANALYZE");
  if (DB === "mysql" || DB === "mariadb") await ds.query("ANALYZE TABLE book, author");
  const r = await call({ procedure: "row-estimates" });
  assert.equal(r.exact, DB === "sqlite");
  for (const name of ["Book", "Author", "Agency", "Passport"]) assert.equal(typeof r.rows[name], "number", `${name}: ${JSON.stringify(r)}`);
  if (DB === "mysql" || DB === "mariadb") assert.ok(r.rows.Book >= 0); // InnoDB's figure is an estimate
  else assert.deepEqual([r.rows.Book, r.rows.Author], [30, 2]);
});

test("column-stats: counts, range and most common values under the filter", async () => {
  const pages = await call({ procedure: "column-stats", table: "Book", column: "pages" });
  assert.deepEqual([pages.rows, pages.nulls, pages.distinct, Number(pages.min), Number(pages.max)], [30, 0, 30, 0, 290]);
  assert.equal(pages.top.length, 10);
  assert.ok(pages.top.every((t) => t.count === 1));
  // the filter applies; true/false can't be ordered everywhere, so no range
  const pub = await call({ procedure: "column-stats", table: "Book", column: "published", filter: g([f("pages", ">=", 200)]) });
  assert.deepEqual([pub.rows, pub.distinct, pub.top.map((t) => t.count)], [10, 2, [5, 5]]);
  assert.equal(pub.min, undefined);
  const author = await call({ procedure: "column-stats", table: "Book", column: "authorId", search: "book 2" });
  assert.equal(author.rows, 11);
  assert.equal(author.top.reduce((n, t) => n + t.count, 0), 11);
  // JSON: counted, not grouped
  const meta = await call({ procedure: "column-stats", table: "Author", column: "meta" });
  assert.deepEqual([meta.rows, meta.nulls, meta.distinct, meta.top], [2, 2, null, []]);
  await assert.rejects(call({ procedure: "column-stats", table: "Book", column: "nope" }), /nope/);
});

test("query pages with a stable order and reports filtered count", async () => {
  const r = await call({ procedure: "query", table: "Book", pageIndex: 2, pageSize: 7 });
  assert.equal(r.filteredRowCount, 30);
  assert.deepEqual(r.rows.map((x) => x.id), [15, 16, 17, 18, 19, 20, 21]);
});

test("sorting, nested groups and AND/OR joiners", async () => {
  const filter = g([f("published", "=", true), g([f("pages", ">=", 200, "or"), f("pages", "<", 30)])]);
  const r = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter, sortOrder: [{ column: "pages", direction: "desc" }] });
  const pages = r.rows.map((x) => x.pages);
  assert.deepEqual(pages, [280, 260, 240, 220, 200, 20, 0]);
});

test("contains is case-insensitive and escapes LIKE wildcards", async () => {
  const a = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("name", "contains", "_%")]) });
  assert.deepEqual(a.rows.map((x) => x.name), ["Bob_%"]);
  const b = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("name", "contains", "ANN")]) });
  assert.equal(b.filteredRowCount, 1);
  // SQL Server reads [a-z] as a character class unless escaped
  const c = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("name", "contains", "[a-z]")]) });
  assert.equal(c.filteredRowCount, 0);
});

test("in / is null / search", async () => {
  const r = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("id", "in", "1, 2, 3")]) });
  assert.equal(r.filteredRowCount, 3);
  const q = (table, filter) => call({ procedure: "query", table, pageIndex: 0, pageSize: 50, filter: g([filter]) });
  assert.equal((await q("Book", f("id", "not in", "1, 2, 3"))).filteredRowCount, 27);
  assert.deepEqual((await q("Author", f("name", "not in", "Ann"))).rows.map((x) => x.name), ["Bob_%"]);
  // NULLs are "not one of these" (Bob has no agency), like "not contains"
  assert.deepEqual((await q("Author", f("agencyId", "not in", "1"))).rows.map((x) => x.name), ["Bob_%"]);
  assert.equal((await q("Author", f("agencyId", "not in", " , "))).filteredRowCount, 2, "an empty list filters nothing out");
  const n = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 50, filter: g([f("meta", "is null")]) });
  assert.equal(n.filteredRowCount, 2);
  const s = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, search: "book 2" });
  assert.equal(s.filteredRowCount, 11); // Book 2, Book 20..29
});

test("between: inclusive range, open ends, [low, high] arrays, and dates", async () => {
  const count = async (value, column = "pages") =>
    (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: g([f(column, "between", value)]) })).filteredRowCount;
  assert.equal(await count("100..200"), 11); // 100, 110, … 200
  assert.equal(await count("100, 200"), 11);
  assert.equal(await count([100, 200]), 11);
  assert.equal(await count("250.."), 5); // 250 … 290
  assert.equal(await count("..20"), 3); // 0, 10, 20
  assert.equal(await count(["", 20]), 3);
  assert.equal(await count("200..100"), 0);
  assert.equal(await count("2000-01-01..2999-12-31", "created"), 30);
  assert.equal(await count("2999-01-01..", "created"), 0);
  await assert.rejects(count(".."), /at least one end/);
  await assert.rejects(count("1..2..3"), /two values/);
  await assert.rejects(count([1, 2, 3]), /two values/);
});

test("is empty / is not empty: NULL or '' for text, NULL for other types", async () => {
  const count = async (column, operator) =>
    (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: g([f(column, operator, null)]) })).filteredRowCount;
  const repo = ds.getRepository("Book");
  const { title } = await repo.findOneByOrFail({ id: 1 });
  await repo.update({ id: 1 }, { title: "" });
  try {
    assert.equal(await count("title", "is empty"), 1);
    assert.equal(await count("title", "is not empty"), 29);
    assert.equal(await count("title", "is null"), 0, "'' is not NULL");
  } finally {
    await repo.update({ id: 1 }, { title });
  }
  assert.equal(await count("title", "is empty"), 0);
  // a number has no empty value: the same as IS NULL / IS NOT NULL
  assert.equal(await count("pages", "is empty"), 0);
  assert.equal(await count("pages", "is not empty"), 30);
  assert.equal(await count("created", "is not empty"), 30);
});

test("view-sql writes the table view's query with its values in, and it returns the same rows", async () => {
  const views = [
    { table: "Book", pageIndex: 1, pageSize: 5, filter: g([f("published", "=", true), f("pages", ">=", 100)]), sortOrder: [{ column: "pages", direction: "desc" }] },
    { table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("name", "contains", "_%")]) },
    { table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("name", "=", "O'Brien \\ ? $1 @0", "or"), f("kind", "=", "bot")]) },
    { table: "Book", pageIndex: 0, pageSize: 50, search: "book 2" },
    { table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("id", "in", "1, 2, 3")]) },
    { table: "Book", pageIndex: 0, pageSize: 4, joins: ["author.name"], sortOrder: [{ column: "author.name", direction: "desc" }, { column: "title", direction: "asc" }] },
  ];
  for (const v of views) {
    const want = await call({ procedure: "query", ...v });
    const { sql } = await call({ procedure: "view-sql", ...v });
    assert.ok(!/\$\d|@\d\b|\?/.test(sql.replace(/'(?:[^']|'')*'/g, "''")), "no placeholders left: " + sql);
    const got = await call({ procedure: "raw", sql });
    assert.deepEqual(got.rows.map((r) => Number(r.id)), want.rows.map((r) => Number(r.id)), `${JSON.stringify(v)}\n${sql}`);
  }
  // nothing runs: the Console entry has no statements
  const r = await createStudioDispatcher(ds)({ procedure: "view-sql", table: "Book", pageIndex: 0, pageSize: 5 });
  assert.equal(r.queries.length, 0);
});

test("rejects unknown columns and entities (no SQL injection through identifiers)", async () => {
  await assert.rejects(call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, sortOrder: [{ column: "id;drop", direction: "asc" }] }), /Unknown column/);
  await assert.rejects(call({ procedure: "query", table: "sqlite_master", pageIndex: 0, pageSize: 5 }), /Unknown entity/);
});

test("Studio leaves half of the application's connections alone", async () => {
  const { Share, poolSize } = require("../dist/share");
  for (const [options, size] of [
    [{ type: "postgres" }, 10], [{ type: "postgres", poolSize: 4 }, 4], [{ type: "postgres", poolSize: 4, extra: { max: 30 } }, 30],
    [{ type: "mysql", extra: { connectionLimit: 6 } }, 6], [{ type: "mssql", pool: { max: 3 } }, 3], [{ type: "oracle" }, 4], [{ type: "mysql", poolSize: -1 }, 10],
  ]) assert.equal(poolSize({ options }), size, JSON.stringify(options));

  // reads through the API: twenty at once, and a query that fails gives its place back
  const create = ds.createQueryRunner;
  let open = 0, most = 0;
  ds.createQueryRunner = function (...args) {
    const runner = create.apply(this, args), release = runner.release;
    let mine = true;
    most = Math.max(most, ++open);
    runner.release = function () {
      if (mine) open--;
      mine = false;
      return release.call(this);
    };
    return runner;
  };
  try {
    const read = (extra) => createStudioDispatcher(ds)({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, ...extra });
    const bad = { filter: g([{ kind: "SqlFilter", id: "x", sql: "no_such_column = 1", after: "and" }]) };
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => read(i % 4 ? {} : bad)));
    assert.deepEqual(all.map((r) => r.ok), all.map((_, i) => i % 4 !== 0));
    assert.ok(most >= 2 && most <= 5, `${most} connections at once`);
    // when one of a request's two queries fails, the reply doesn't wait for the other
    for (const end = Date.now() + 2000; open && Date.now() < end; ) await new Promise((r) => setTimeout(r, 5));
    assert.equal(open, 0, "all given back");
    assert.equal((await read()).ok, true);
  } finally {
    delete ds.createQueryRunner;
  }

  const share = new Share(4, 60);
  let done;
  const held = [share.run(() => new Promise((r) => (done = r))), share.run(() => new Promise((r) => setTimeout(r, 120)))];
  await assert.rejects(share.run(async () => 1), /2 earlier queries are still running, and Studio leaves the rest of the application's 4 connections alone/);
  const later = share.run(async () => "its turn");
  done();
  assert.equal(await later, "its turn");
  await Promise.all(held);
  assert.deepEqual(await Promise.all([1, 2, 3].map((n) => share.run(async () => n))), [1, 2, 3], "nothing is left taken");
});

test("a save reads its rows back on its own connection, in the order they were sent", async () => {
  // one more connection per row kept the application waiting, and one that couldn't be had reported a stored save as failed
  const create = ds.createQueryRunner;
  let runners = 0;
  ds.createQueryRunner = function (...args) {
    runners++;
    return create.apply(this, args);
  };
  try {
    const titles = Array.from({ length: 1100 }, (_, i) => `back ${i}`);
    const { rows } = await call({ procedure: "insert", table: "Book", rows: titles.map((title, i) => ({ title, pages: i })) });
    assert.deepEqual(rows.map((r) => r.title), titles);
    assert.ok(runners <= 2, `an insert took ${runners} connections`);
    runners = 0;
    const some = [rows[700], rows[3], rows[3], rows[1099]];
    const updated = await call({ procedure: "update", table: "Book", updates: some.map((r) => ({ row: { id: r.id }, changes: { title: `${r.title}!` } })) });
    assert.deepEqual(updated.rows.map((r) => [r.id, r.title, r.pages]), some.map((r) => [r.id, `${r.title}!`, r.pages]));
    assert.ok(runners <= 2, `an update took ${runners} connections`);
  } finally {
    delete ds.createQueryRunner;
    await ds.createQueryBuilder().delete().from("Book").where("title LIKE 'back %'").execute();
  }
  assert.equal(ds.createQueryRunner, create);
});

test("insert through FK column, update, set relation null, delete", async () => {
  const ins = await call({ procedure: "insert", table: "Book", rows: [{ title: "New", pages: "12", authorId: "2" }] });
  const row = ins.rows[0];
  assert.equal(row.title, "New");
  assert.equal(row.pages, 12);
  assert.equal(row.authorId, 2);
  assert.ok(row.created, "managed createDate column filled");

  const up = await call({ procedure: "update", table: "Book", updates: [{ row: { id: row.id }, changes: { authorId: null, published: "true" } }] });
  assert.equal(up.rows[0].authorId, null);
  assert.equal(up.rows[0].published, true);

  await call({ procedure: "update", table: "Author", updates: [{ row: { id: 1 }, changes: { meta: '{"a":1}' } }] });
  const a = await ds.getRepository("Author").findOneBy({ id: 1 });
  assert.deepEqual(a.meta, { a: 1 });

  await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row: { id: row.id }, changes: { pages: "x" } }] }), /not a number/);
  const del = await call({ procedure: "delete", table: "Book", rows: [{ id: row.id }] });
  assert.equal(del.affected, 1);
  await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row: { id: row.id }, changes: { pages: 1 } }] }), /no longer exists/);
});

test("junction tables of many-to-many relations take inserts and deletes", async () => {
  const junction = ds.entityMetadatas.find((m) => m.tableType === "junction");
  assert.ok(junction, "Book.genres has a junction table");
  const t = (await call({ procedure: "introspect" })).tables.find((x) => x.id === junction.name);
  assert.equal(t.kind, "junction");
  const [bookCol, genreCol] = t.columns.map((c) => c.name);
  const genres = await ds.getRepository("Genre").save([{ name: "Sci-fi" }, { name: "Poetry" }]);
  const ins = await call({ procedure: "insert", table: t.id, rows: [{ [bookCol]: "1", [genreCol]: String(genres[0].id) }, { [bookCol]: "2", [genreCol]: String(genres[1].id) }] });
  assert.deepEqual(ins.rows.map((r) => [r[bookCol], r[genreCol]]), [[1, genres[0].id], [2, genres[1].id]]);
  const book = await ds.getRepository("Book").findOne({ where: { id: 1 }, relations: { genres: true } });
  assert.deepEqual(book.genres.map((x) => x.name), ["Sci-fi"], "the relation sees the inserted row");
  const del = await call({ procedure: "delete", table: t.id, rows: ins.rows });
  assert.equal(del.affected, 2);
  await ds.getRepository("Genre").delete(genres.map((x) => x.id));
});

test("simple-json columns sort and compare (ntext on SQL Server)", async () => {
  await ds.getRepository("Author").update({ id: 2 }, { meta: { z: 1 } });
  const sorted = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 50, sortOrder: [{ column: "meta", direction: "desc" }] });
  assert.ok(sorted.rows.length >= 2);
  const eq = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 50, filter: g([f("meta", "=", '{"z":1}')]) });
  assert.deepEqual(eq.rows.map((r) => r.id), [2]);
  const inList = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 50, filter: g([f("meta", "in", ['{"z":1}'])]) });
  assert.deepEqual(inList.rows.map((r) => r.id), [2]);
  await ds.getRepository("Author").update({ id: 2 }, { meta: null });
});

test("rows-sql: INSERT statements that recreate the rows, in the dialect's literals", async () => {
  const tricky = "It's a \\ back\\slash, 'quoted' — ünïcødé ✓";
  const ins = await call({ procedure: "insert", table: "Book", rows: [{ title: tricky, pages: "7", published: "true", authorId: "1" }, { title: "Plain", authorId: null }] });
  await call({ procedure: "update", table: "Author", updates: [{ row: { id: 2 }, changes: { meta: '{"q":"it\'s","n":[1,2]}' } }] });
  const keys = ins.rows.map((r) => ({ id: r.id }));
  const read = async () => (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 10, filter: g([f("id", "in", keys.map((k) => String(k.id)).join(","))]), sort: [{ column: "id", direction: "asc" }] })).rows;
  const before = await read();
  const out = await call({ procedure: "rows-sql", table: "Book", rows: keys });
  assert.equal(out.rows, 2);
  assert.match(out.sql, /^(SET IDENTITY_INSERT .* ON;\n)?INSERT INTO /);
  await call({ procedure: "delete", table: "Book", rows: keys });
  assert.equal((await read()).length, 0);
  // SQL Server's IDENTITY_INSERT lasts one session, so its script runs as one batch.
  if (DB === "mssql") await ds.query(out.sql);
  else for (const stmt of out.sql.split("\n")) await ds.query(stmt);
  const after = await read();
  assert.deepEqual(after.map((r) => ({ ...r, created: r.created.getTime() })), before.map((r) => ({ ...r, created: r.created.getTime() })));
  assert.equal(after[0].title, tricky);
  // JSON with quotes survives too, and the call works in read-only mode
  const ro = createStudioDispatcher(ds, { readOnly: true });
  const a = await ro({ procedure: "rows-sql", table: "Author", rows: [{ id: 2 }] });
  assert.equal(a.ok, true);
  assert.match(a.result.sql, /it''s/);
  await assert.rejects(call({ procedure: "rows-sql", table: "Book", rows: [{ id: 999999 }] }), /no longer exists/);
  await assert.rejects(call({ procedure: "rows-sql", table: "Book", rows: [{ title: "x" }] }), /missing primary key/);
  await call({ procedure: "delete", table: "Book", rows: keys });
});

test("read-only mode blocks writes and raw SQL", async () => {
  const ro = createStudioDispatcher(ds, { readOnly: true });
  assert.equal((await ro({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1 })).ok, true);
  assert.equal((await ro({ procedure: "raw", sql: "delete from book" })).ok, false);
  assert.equal((await ro({ procedure: "delete", table: "Book", rows: [{ id: 1 }] })).ok, false);
});

test("values are hydrated like TypeORM entities (booleans, simple-json, dates)", async () => {
  await ds.getRepository("Author").update({ id: 2 }, { meta: { tags: ["x"] } });
  const a = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 10, filter: g([f("id", "=", 2)]) });
  assert.deepEqual(a.rows[0].meta, { tags: ["x"] });
  const b = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1 });
  assert.equal(typeof b.rows[0].published, "boolean");
  assert.ok(b.rows[0].created instanceof Date);
});

test("boolean and date filters use the driver's storage format", async () => {
  const pub = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("published", "=", "false")]) });
  assert.equal(pub.filteredRowCount, 15);
  const recent = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("created", ">", "2000-01-01T00:00:00Z")]) });
  assert.equal(recent.filteredRowCount, 30);
  const future = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("created", ">", "2999-01-01T00:00:00Z")]) });
  assert.equal(future.filteredRowCount, 0);
});

test("a request of the wrong shape is answered with what is wrong", async () => {
  const run = createStudioDispatcher(ds);
  const page = { procedure: "query", table: "Book", pageIndex: 0, pageSize: 5 };
  let deep = g([]);
  for (let i = 0; i < 5000; i++) deep = g([deep]);
  for (const [req, message] of [
    [null, /JSON object/],
    [{ ...page, filter: {} }, /filter group/],
    [{ ...page, filter: [] }, /must be an object/],
    [{ ...page, filter: { kind: "FilterGroup", filters: null } }, /`filters` list/],
    [{ ...page, filter: g([null]) }, /must be an object/],
    [{ ...page, filter: g([{ kind: "x" }]) }, /Unknown filter kind "x"/],
    [{ ...page, filter: g([{ kind: "SqlFilter", sql: 1 }]) }, /as text/],
    [{ ...page, filter: deep }, /nested/],
    [{ ...page, search: {} }, /`search` must be text/],
    [{ ...page, joins: "author.name" }, /`joins`/],
    [{ ...page, sortOrder: ["id"] }, /`sortOrder`/],
    [{ procedure: "count", tables: "Book" }, /`tables`/],
    [{ procedure: "insert", table: "Book" }, /`rows`/],
    [{ procedure: "update", table: "Book", updates: [{ row: { id: 1 } }] }, /`updates`/],
  ]) {
    const r = await run(req);
    assert.equal(r.ok, false);
    assert.equal(r.error.name, "StudioError");
    assert.match(r.error.message, message);
  }
});

test("moving a row in a tree entity moves it in TypeORM's tree too", async () => {
  const kinds = ["materialized-path", "nested-set", ...(DB === "mssql" ? [] : ["closure-table"])]; // SQL Server refuses the closure table's cascades
  for (const type of kinds) {
    const Leaf = new EntitySchema({
      name: "StudioLeaf", tableName: "studio_leaf", trees: [{ type }],
      columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 } },
      relations: {
        up: { type: "many-to-one", target: "StudioLeaf", inverseSide: "downs", joinColumn: { name: "upId" }, treeParent: true, nullable: true },
        downs: { type: "one-to-many", target: "StudioLeaf", inverseSide: "up", treeChildren: true },
      },
    });
    const own = new DataSource({ ...CONNECTIONS[DB], entities: [Leaf], synchronize: true });
    await own.initialize();
    try {
      const run = createStudioDispatcher(own);
      const move = (id, upId) => run({ procedure: "update", table: "StudioLeaf", updates: [{ row: { id }, changes: { upId, name: `moved ${id}` } }] });
      for (const row of [{ id: 1, upId: null }, { id: 2, upId: 1 }, { id: 3, upId: 1 }, { id: 4, upId: 2 }]) {
        const r = await run({ procedure: "insert", table: "StudioLeaf", rows: [{ ...row, name: "x" }] });
        assert.ok(r.ok, r.error?.message);
      }
      const below = async (id) => (await own.getTreeRepository("StudioLeaf").findDescendants({ id, name: "" })).map((x) => x.id).sort();
      assert.deepEqual([await below(2), await below(3)], [[2, 4], [3]], type);
      const r = await move(2, 3);
      assert.ok(r.ok, r.error?.message);
      assert.deepEqual([r.result.rows[0].upId, r.result.rows[0].name], [3, "moved 2"]);
      assert.deepEqual([await below(1), await below(2), await below(3)], [[1, 2, 3, 4], [2, 4], [2, 3, 4]], `${type}: with the rows below it`);
      for (const [id, to] of [[2, 2], [3, 4]]) assert.match((await move(id, to)).error?.message ?? "", /under itself or a row below it/);
      assert.match((await move(9, 1)).error?.message ?? "", /no longer exists/);
      // up to a row above its parent, and with an id that ends like the one that moves (TypeORM's save() gets both wrong)
      for (const row of [{ id: 11, upId: 4 }, { id: 12, upId: 11 }, { id: 21, upId: 3 }]) {
        const r = await run({ procedure: "insert", table: "StudioLeaf", rows: [{ ...row, name: "x" }] });
        assert.ok(r.ok, r.error?.message);
      }
      const all = async () => Object.fromEntries(await Promise.all([1, 2, 3, 4, 11, 12, 21].map(async (id) => [id, (await below(id)).sort((a, b) => a - b).join()])));
      const steps = [
        [4, 1, { 1: "1,2,3,4,11,12,21", 2: "2", 3: "2,3,21", 4: "4,11,12", 11: "11,12", 12: "12", 21: "21" }],
        [11, 21, { 1: "1,2,3,4,11,12,21", 2: "2", 3: "2,3,11,12,21", 4: "4", 11: "11,12", 12: "12", 21: "11,12,21" }],
        [12, 1, { 1: "1,2,3,4,11,12,21", 2: "2", 3: "2,3,11,21", 4: "4", 11: "11", 12: "12", 21: "11,21" }],
        [3, 12, { 1: "1,2,3,4,11,12,21", 2: "2", 3: "2,3,11,21", 4: "4", 11: "11", 12: "2,3,11,12,21", 21: "11,21" }],
      ];
      for (const [id, to, want] of steps) {
        const r = await move(id, to);
        assert.ok(r.ok, r.error?.message);
        assert.deepEqual(await all(), want, `${type}: ${id} to ${to}`);
      }
    } finally {
      if (type === "closure-table") await own.query("DROP TABLE studio_leaf_closure");
      await own.query("DROP TABLE studio_leaf");
      await own.destroy();
    }
  }
});

test("a row added to a parent entity gets the type its type column names", async () => {
  const { Animal, Cat, Dog } = (() => {
    const { Entity, TableInheritance, ChildEntity, Column, PrimaryColumn } = require("typeorm");
    class Animal {}
    class Cat extends Animal {}
    class Dog extends Animal {}
    PrimaryColumn({ type: "integer" })(Animal.prototype, "id");
    Column({ type: "varchar", length: 40 })(Animal.prototype, "name");
    Entity("studio_animal")(Animal);
    TableInheritance({ column: { type: "varchar", name: "kind", length: 20 } })(Animal);
    Column({ type: "integer", nullable: true })(Cat.prototype, "lives");
    ChildEntity("cat")(Cat);
    Column({ type: "varchar", length: 40, nullable: true })(Dog.prototype, "breed");
    ChildEntity("dog")(Dog);
    return { Animal, Cat, Dog };
  })();
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Animal, Cat, Dog], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const add = (table, row) => run({ procedure: "insert", table, rows: [row] });
    const [rex] = (await add("Animal", { id: 1, name: "Rex", kind: "dog", breed: "lab", lives: null })).result.rows;
    assert.deepEqual(rex, { id: 1, name: "Rex", kind: "dog", breed: "lab", lives: null });
    assert.equal((await add("Cat", { id: 2, name: "Tom", lives: 9 })).result.rows[0].kind, "cat");
    assert.match((await add("Animal", { id: 3, name: "x", kind: "dog", lives: 9 })).error.message, /lives is not a column of Dog/);
    // TypeORM would store "Animal" instead
    assert.match((await add("Animal", { id: 3, name: "x", kind: "bird" })).error.message, /Animal has no entity for kind "bird"/);
    assert.match((await add("Cat", { id: 3, name: "x", kind: "dog" })).error.message, /Cat has no entity for kind "dog"/);
    assert.equal((await add("Cat", { id: 3, name: "x", kind: "cat" })).ok, true);
    await run({ procedure: "delete", table: "Cat", rows: [{ id: 3 }] });
    for (const t of (await run({ procedure: "introspect" })).result.tables) {
      const { group, enumValues, entities } = t.columns.find((c) => c.name === "kind");
      assert.deepEqual([group, enumValues, entities], ["enum", ["Animal", "cat", "dog"], { Animal: "Animal", cat: "Cat", dog: "Dog" }], t.id);
    }
    assert.equal((await run({ procedure: "query", table: "Dog", pageIndex: 0, pageSize: 9 })).result.filteredRowCount, 1);
    // a dog can't be changed as if it were a cat
    assert.equal((await run({ procedure: "update", table: "Cat", updates: [{ row: { id: 1 }, changes: { name: "no" } }] })).ok, false);
    assert.equal((await run({ procedure: "delete", table: "Cat", rows: [{ id: 1 }] })).result.affected, 0);
    // the database knows the size of the whole table only
    const { rows } = (await run({ procedure: "row-estimates" })).result;
    if (DB === "sqlite") assert.deepEqual(rows, { Animal: 2, Cat: 1, Dog: 1 });
    else assert.deepEqual(Object.keys(rows), ["Animal"]);
  } finally {
    await own.query("DROP TABLE studio_animal");
    await own.destroy();
  }
});

test("a simple-array edited as the list it is shown as", async () => {
  const Bag = new EntitySchema({ name: "StudioBag", tableName: "studio_bag", columns: { id: { type: Number, primary: true }, items: { type: "simple-array", nullable: true } } });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Bag], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    await run({ procedure: "insert", table: "StudioBag", rows: [{ id: 1, items: ["a", "b"] }] });
    for (const [typed, want] of [['["a","c"]', ["a", "c"]], ["a,d", ["a", "d"]], ["[1]", ["1"]], ["[x", ["[x"]], [["e"], ["e"]], [null, null]]) {
      const r = await run({ procedure: "update", table: "StudioBag", updates: [{ row: { id: 1 }, changes: { items: typed } }] });
      assert.deepEqual(r.result?.rows[0].items, want, JSON.stringify(typed));
    }
  } finally {
    await own.query("DROP TABLE studio_bag");
    await own.destroy();
  }
});

test("binary values and binary keys: edited, copied, filtered, deleted", async () => {
  const key = DB === "sqlite" ? { type: "blob" } : DB === "postgres" ? { type: "bytea" } : { type: "binary", length: 16 };
  const blob = { type: DB === "postgres" ? "bytea" : DB === "mssql" ? "varbinary" : "blob", ...(DB === "mssql" ? { length: "max" } : {}), nullable: true };
  const Pic = new EntitySchema({ name: "StudioPic", tableName: "studio_pic", columns: { id: { ...key, primary: true }, name: { type: String, length: 50 }, data: blob } });
  const Use = new EntitySchema({
    name: "StudioPicUse", tableName: "studio_pic_use",
    columns: { id: { type: Number, primary: true }, picId: { ...key, nullable: true } },
    relations: { pic: { type: "many-to-one", target: "StudioPic", joinColumn: { name: "picId" }, nullable: true } },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Pic, Use], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    // the second differs from the first only in a byte that isn't valid text
    const hex = ["00112233445566778899aabbccddeeff", "00112233445566778899aabbccddeefe", "aa112233445566778899aabbccddee00"];
    const sent = hex.map((h) => ({ $binary: Buffer.from(h, "hex").toString("base64") }));
    const bytes = { $binary: "AAH/" };
    // as sent, as the text in an exported file, as hex
    await ok({ procedure: "insert", table: "StudioPic", rows: [{ id: sent[0], name: "a", data: bytes }, { id: JSON.stringify(sent[1]), name: "b", data: JSON.stringify(bytes) }, { id: "0x" + hex[2], name: "c", data: "0x0001ff" }] });
    const rows = async (table, filter) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9, filter })).rows;
    const all = (await rows("StudioPic")).sort((a, b) => (a.name < b.name ? -1 : 1));
    assert.deepEqual(all, ["a", "b", "c"].map((name, i) => ({ id: sent[i], name, data: bytes })));
    const [a, b] = all;
    const one = (column, operator, value) => ({ kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column, operator, value, after: "and" }] });
    assert.deepEqual((await rows("StudioPic", one("id", "=", "0x" + hex[1]))).map((r) => r.name), ["b"]);
    assert.equal((await rows("StudioPic", one("id", "in", ["0x" + hex[0], "0x" + hex[2]]))).length, 2);

    const saved = await ok({ procedure: "update", table: "StudioPic", updates: [{ row: { id: a.id }, changes: { name: "a2", data: "0x" }, original: { name: "a", data: bytes } }] });
    assert.deepEqual(saved.rows, [{ id: a.id, name: "a2", data: { $binary: "" } }]);
    const sql = (await ok({ procedure: "rows-sql", table: "StudioPic", rows: [{ id: b.id }, { id: a.id }] })).sql.toLowerCase().split("\n");
    assert.ok(sql.length === 2 && sql[0].includes(hex[1]) && sql[1].includes(hex[0]), sql.join("\n"));

    // a foreign key given as sent was stored as NULL
    await ok({ procedure: "insert", table: "StudioPicUse", rows: [{ id: 1, picId: a.id }] });
    const moved = await ok({ procedure: "update", table: "StudioPicUse", updates: [{ row: { id: 1 }, changes: { picId: b.id }, original: { picId: a.id } }] });
    assert.deepEqual(moved.rows, [{ id: 1, picId: b.id }]);
    assert.equal((await rows("StudioPicUse", one("picId", "=", "0x" + hex[1]))).length, 1);
    assert.equal((await ok({ procedure: "delete", table: "StudioPic", rows: [{ id: a.id }] })).affected, 1);
    assert.deepEqual((await rows("StudioPic")).map((r) => r.name).sort(), ["b", "c"]);
  } finally {
    await own.query("DROP TABLE studio_pic_use");
    await own.query("DROP TABLE studio_pic");
    await own.destroy();
  }
});

test("soft-deleted rows are left out unless asked for, and can be restored", async () => {
  const Note = new EntitySchema({
    name: "StudioNote",
    tableName: "studio_note",
    columns: { id: { type: Number, primary: true }, text: { type: String }, gone: { type: DB === "postgres" ? "timestamp" : DB === "mssql" ? "datetime2" : "datetime", deleteDate: true, nullable: true } },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Note], synchronize: true });
  await own.initialize();
  try {
    const repo = own.getRepository("StudioNote");
    await repo.save([{ id: 1, text: "kept" }, { id: 2, text: "dropped" }]);
    await repo.softDelete(2);
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run({ table: "StudioNote", ...req }); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result)); };
    const page = { procedure: "query", pageIndex: 0, pageSize: 10 };
    assert.equal((await ok({ procedure: "introspect" })).tables[0].columns.find((c) => c.isDeleteDate).name, "gone");
    for (const [withDeleted, ids] of [[undefined, [1]], [false, [1]], [true, [1, 2]]]) {
      const r = await ok({ ...page, withDeleted });
      assert.deepEqual([r.rows.map((x) => x.id), r.filteredRowCount], [ids, ids.length]);
      assert.equal((await ok({ procedure: "export", withDeleted })).rows.length, ids.length);
      assert.equal((await ok({ procedure: "column-stats", column: "text", withDeleted })).rows, ids.length);
      assert.equal((await own.query((await ok({ ...page, procedure: "view-sql", withDeleted })).sql)).length, ids.length);
    }
    // named by its key, a soft-deleted row is found: copied as SQL, edited and restored
    const [, row] = (await ok({ ...page, withDeleted: true })).rows;
    assert.match((await ok({ procedure: "rows-sql", rows: [{ id: 2 }] })).sql, /dropped/);
    const [restored] = (await ok({ procedure: "update", updates: [{ row, changes: { gone: null }, original: { gone: row.gone } }] })).rows;
    assert.deepEqual(restored, { id: 2, text: "dropped", gone: null });
    // and set by hand, the row comes back in the reply
    const [again] = (await ok({ procedure: "update", updates: [{ row, changes: { gone: row.gone } }] })).rows;
    assert.equal(again?.id, 2);
  } finally {
    await own.query("DROP TABLE studio_note");
    await own.destroy();
  }
});

test("timestamps are compared to the millisecond", async () => {
  const Moment = new EntitySchema({
    name: "StudioMoment",
    tableName: "studio_moment",
    columns: {
      id: { type: Number, primary: true },
      at: { type: { sqlite: "datetime", postgres: "timestamptz", mysql: "datetime", mariadb: "datetime", mssql: "datetime2" }[DB], ...(/mysql|mariadb/.test(DB) ? { precision: 3 } : {}) },
      ...(DB === "mssql" ? { zoned: { type: "datetimeoffset", precision: 3 } } : {}),
    },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Moment], synchronize: true });
  await own.initialize();
  try {
    const at = ["2026-01-31T23:59:59.998Z", "2026-01-31T23:59:59.999Z", "2026-02-01T00:00:00.000Z"];
    await own.getRepository("StudioMoment").save(at.map((x, i) => ({ id: i + 1, at: new Date(x), ...(DB === "mssql" ? { zoned: new Date(x) } : {}) })));
    const run = createStudioDispatcher(own);
    for (const column of DB === "mssql" ? ["at", "zoned"] : ["at"]) {
      for (const [op, value, want] of [["=", at[1], [2]], ["!=", at[1], [1, 3]], ["<", at[1], [1]], [">", at[1], [3]], ["<=", at[1], [1, 2]], ["in", [at[1], at[2]], [2, 3]], ["not in", [at[1]], [1, 3]], ["between", `${at[1]}..${at[1]}`, [2]]]) {
        const req = { table: "StudioMoment", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }], filter: g([f(column, op, value)]) };
        const r = await run({ procedure: "query", ...req });
        assert.ok(r.ok, r.error?.message);
        assert.deepEqual(r.result.rows.map((x) => x.id), want, `${column} ${op} ${value}`);
        // the same page written out as SQL gives the same rows
        const { result } = await run({ procedure: "view-sql", ...req });
        assert.doesNotMatch(result.sql, /MssqlParameter|\[object/);
        if (DB === "mssql") assert.deepEqual((await own.query(result.sql)).map((x) => x.id), want, result.sql);
      }
    }
  } finally {
    await own.query("DROP TABLE studio_moment");
    await own.destroy();
  }
});

test("json, time and bigint columns keep exactly the value that was sent", async () => {
  const json = { sqlite: "json", postgres: "jsonb", mysql: "json", mariadb: "json", mssql: "simple-json" }[DB];
  const Exact = new EntitySchema({
    name: "StudioExact",
    tableName: "studio_exact",
    columns: {
      id: { type: Number, primary: true },
      doc: { type: json, nullable: true },
      at: { type: "time", nullable: true },
      big: { type: "bigint", nullable: true },
      dec: { type: "decimal", precision: 20, scale: 6, nullable: true },
      ...(DB === "postgres" ? { plain: { type: "json", nullable: true }, span: { type: "interval", nullable: true }, spot: { type: "point", nullable: true }, nums: { type: "int4range", nullable: true } } : {}),
    },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Exact], synchronize: true });
  await own.initialize();
  try {
    const repo = own.getRepository("StudioExact");
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result)); };
    const query = (...filters) => ok({ procedure: "query", table: "StudioExact", pageIndex: 0, pageSize: 50, sortOrder: [{ column: "id", direction: "asc" }], filter: g(filters) });
    // ('"12"' is left out where TypeORM itself reads it as the number 12)
    // a string is JSON text, as the editor and CSV files send it; anything else is the value
    const docs = [['{"a": "it\'s \\\\ \\"q\\""}', { a: 'it\'s \\ "q"' }], [{ a: 1, b: [null, { c: 2 }] }, { a: 1, b: [null, { c: 2 }] }], ["[1, 2]", [1, 2]], ['"text"', "text"], ...(/mysql|mariadb/.test(DB) ? [] : [['"12"', "12"]]), ["12.5", 12.5], ["false", false]];
    await ok({ procedure: "insert", table: "StudioExact", rows: docs.map(([doc], i) => ({ id: i + 1, doc })) });
    // read by TypeORM itself: what an application using the entity gets
    const stored = async () => (await repo.find({ order: { id: "ASC" } })).map((x) => x.doc);
    assert.deepEqual(await stored(), docs.map(([, want]) => want));
    await ok({ procedure: "update", table: "StudioExact", updates: docs.map(([doc], i) => ({ row: { id: i + 1 }, changes: { doc }, original: { doc: docs[i][1] } })) });
    assert.deepEqual(await stored(), docs.map(([, want]) => want));
    const bad = await run({ procedure: "update", table: "StudioExact", updates: [{ row: { id: 1 }, changes: { doc: "{oops" } }] });
    assert.match(bad.error.message, /Invalid JSON for doc/);

    // copied as SQL, the rows come back the same
    const { sql } = await ok({ procedure: "rows-sql", table: "StudioExact", rows: docs.map((_, i) => ({ id: i + 1 })) });
    await repo.clear();
    await ok({ procedure: "raw", sql });
    assert.deepEqual(await stored(), docs.map(([, want]) => want));

    if (["postgres", "mysql"].includes(DB)) {
      assert.deepEqual((await query(f("doc", "=", '{"b":[null,{"c":2}],"a":1}'))).rows.map((r) => r.id), [2]);
      assert.deepEqual((await query(f("doc", "!=", "[1,2]"))).rows.length, docs.length - 1);
    }

    await ok({ procedure: "insert", table: "StudioExact", rows: [{ id: 50, at: "12:34:56", big: "9007199254740993", dec: "12345678901.123456" }, { id: 51, big: "7" }] });
    const [row] = (await query(f("at", "=", "12:34:56"))).rows;
    assert.equal(row?.id, 50, "found by its time");
    assert.match(row.at, /^12:34:56/);
    assert.equal(String(row.big), "9007199254740993");
    await ok({ procedure: "update", table: "StudioExact", updates: [{ row: { id: 50 }, changes: { big: row.big, at: row.at }, original: { big: row.big, at: row.at } }] });
    assert.deepEqual((await query(f("big", "=", "9007199254740993"), f("at", "=", "12:34:56"))).rows.map((r) => r.id), [50]);

    if (DB === "postgres") {
      const odd = { plain: '{"z": 3.10}', span: "1 day 02:00:00", spot: "(1,2.5)", nums: "[1,5)" };
      await ok({ procedure: "insert", table: "StudioExact", rows: [{ id: 60, ...odd }] });
      const [r] = (await query(f("id", "=", 60))).rows;
      assert.deepEqual([r.plain, r.spot, r.nums], [{ z: 3.1 }, { x: 1, y: 2.5 }, "[1,5)"]);
      assert.match(r.span, /^(1 days 2 hours|2 hours 1 days)$/);
      await ok({ procedure: "update", table: "StudioExact", updates: [{ row: { id: 60 }, changes: { span: r.span, spot: '{"x":3,"y":4}' }, original: { span: r.span, spot: r.spot } }] });
      const copy = await ok({ procedure: "rows-sql", table: "StudioExact", rows: [{ id: 60 }] });
      await repo.delete(60);
      await ok({ procedure: "raw", sql: copy.sql });
      const [again] = await own.query('SELECT span::text, spot::text, nums::text FROM studio_exact WHERE id = 60');
      assert.deepEqual(again, { span: "1 day 02:00:00", spot: "(3,4)", nums: "[1,5)" });
      // json can be sorted, though PostgreSQL has no order for it
      await ok({ procedure: "query", table: "StudioExact", pageIndex: 0, pageSize: 5, sortOrder: [{ column: "plain", direction: "asc" }] });
    }
  } finally {
    await own.query("DROP TABLE studio_exact");
    await own.destroy();
  }
});

test("a date on a datetime column means that whole local day", async () => {
  const n = async (op, value) => (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("created", op, value)]) })).filteredRowCount;
  const first = (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, sortOrder: [{ column: "created", direction: "asc" }] })).rows[0];
  const p = (x) => String(x).padStart(2, "0");
  const local = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const created = new Date(first.created);
  const day = local(created);
  const total = await n("is not null");
  const onDay = await n("=", day);
  assert.ok(onDay >= 1, `rows created on ${day}: ${onDay}`);
  assert.equal(await n("!=", day), total - onDay);
  assert.equal(await n(">=", day), total, "from the start of the day");
  assert.equal(await n("<=", day) + (await n(">", day)), total, "<= covers the day, > starts after it");
  assert.ok((await n("<=", day)) >= onDay);
  assert.equal(await n("<", day), 0, "nothing before the first row's day");
  const before = new Date(created.getFullYear(), created.getMonth(), created.getDate() - 1);
  assert.equal(await n("=", local(before)), 0);
  // a full timestamp is still compared as a moment
  assert.equal(await n("=", `${day}T00:00:00.000Z`) <= onDay, true);
});

test("boolean text in any spelling spreadsheets and databases use; anything else is an error", async () => {
  const n = async (v) => (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("published", "=", v)]) })).filteredRowCount;
  for (const v of ["TRUE", "True", " yes ", "t", "1", "on"]) assert.equal(await n(v), 15, v);
  for (const v of ["FALSE", "No", "f", "0", "off"]) assert.equal(await n(v), 15, v);
  await assert.rejects(n("maybe"), /"maybe" is not true or false \(published\)/);
  const ins = await call({ procedure: "insert", table: "Book", rows: [{ title: "Bool TRUE", pages: 1, published: "TRUE" }, { title: "Bool No", pages: 1, published: "No" }] });
  assert.deepEqual(ins.rows.map((r) => r.published), [true, false]);
  await call({ procedure: "delete", table: "Book", rows: ins.rows.map((r) => ({ id: r.id })) });
});

test("relative dates in filters: now, today and offsets", async () => {
  // the database's clock filled these in, and it may be in another time zone than this process
  await ds.createQueryBuilder().update("Book").set({ created: new Date() }).execute();
  const n = async (op, value) => (await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([f("created", op, value)]) })).filteredRowCount;
  assert.equal(await n(">", "now-1d"), 30);
  assert.equal(await n(">", "now + 1 day"), 0);
  assert.equal(await n(">=", "yesterday"), 30);
  assert.equal(await n("<", "tomorrow+1w"), 30);
  assert.equal(await n("<", "today-1y"), 0);
  await assert.rejects(call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, filter: g([f("created", ">", "now-3parsecs")]) }), /Unknown unit "parsecs".*\(created\)/);
  // not a date column: the text is compared as it is
  assert.equal((await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, filter: g([f("title", "=", "today")]) })).filteredRowCount, 0);
  // `today` names a day, so it means the whole of it, like a written-out date does
  assert.ok((await n("=", "today")) > 0 && (await n("=", "today")) === (await n(">=", "today")), "= today finds rows made today");
  assert.equal(await n("=", "yesterday"), 0);
  assert.equal(await n(">", "today"), 0, "after today");
  assert.equal(await n("between", "today-7d..today"), await n("=", "today"), "a range takes relative dates, and its last day in full");
  assert.equal(await n("between", "yesterday-7d..yesterday"), 0);
});

test("relativeDate parses words and offsets in local time", () => {
  const { relativeDate } = require("../dist/relative-date");
  const at = new Date(2024, 0, 31, 15, 30); // 31 Jan 2024, 15:30 local
  assert.equal(relativeDate("now", false, at).getTime(), at.getTime());
  assert.equal(relativeDate(" Today ", false, at).getTime(), new Date(2024, 0, 31).getTime());
  assert.equal(relativeDate("yesterday", true, at), "2024-01-30");
  assert.equal(relativeDate("tomorrow", true, at), "2024-02-01");
  assert.equal(relativeDate("today-7d", true, at), "2024-01-24");
  assert.equal(relativeDate("today - 2 weeks", true, at), "2024-01-17");
  assert.equal(relativeDate("now-90min", false, at).getTime(), new Date(2024, 0, 31, 14, 0).getTime());
  assert.equal(relativeDate("now+2h", false, at).getTime(), new Date(2024, 0, 31, 17, 30).getTime());
  assert.equal(relativeDate("today+1mo", true, at), "2024-03-02", "JavaScript month overflow: 31 Feb → 2 Mar");
  assert.equal(relativeDate("today-1y", true, at), "2023-01-31");
  for (const v of ["2024-01-01", "nowhere", "today 7d", "", 5, null]) assert.equal(relativeDate(v, false, at), undefined, String(v));
  assert.throws(() => relativeDate("now-3parsecs"), /Unknown unit/);
});

test("sql-schema lists tables and columns for autocomplete", async () => {
  const r = await call({ procedure: "sql-schema" });
  assert.equal(r.dialect, DIALECT);
  assert.ok(r.namespace.book.includes("authorId"));
});

test("sql-lint reports syntax and unknown-table errors with positions, and passes valid SQL", async () => {
  const ok = await call({ procedure: "sql-lint", sql: "select * from book;\nselect id from author" });
  assert.deepEqual(ok.diagnostics, []);
  const sql = "select * from book;\nselect * fromm author";
  const bad = await call({ procedure: "sql-lint", sql });
  assert.equal(bad.diagnostics.length, 1);
  assert.match(bad.diagnostics[0].message, /syntax/i);
  assert.ok(bad.diagnostics[0].from > sql.indexOf(";"), "points into the second statement");
  const missing = await call({ procedure: "sql-lint", sql: "select * from nope" });
  assert.match(missing.diagnostics[0].message, /no such table|does not exist|doesn't exist|Invalid object name/);
  // lint never executes
  await call({ procedure: "sql-lint", sql: "delete from book" });
  assert.equal(await ds.getRepository("Book").count(), 30);
});

test("namedParameters finds :name outside strings, comments and casts", () => {
  const { namedParameters, bindNamedParameters } = require("../dist/adapter");
  const names = (sql, driver) => namedParameters(sql, driver).map((p) => p.name);
  assert.deepEqual(names("select * from t where a = :a and b > :b_2 or c = :a"), ["a", "b_2", "a"]);
  assert.deepEqual(names("select ':no', \"x:no\", `y:no`, [z:no] -- :no\n/* :no */ from t where d = :yes", "mssql"), ["yes"]);
  assert.deepEqual(names("select * from t where id = any(array[:a, :b])", "postgres"), ["a", "b"]);
  assert.deepEqual(names("select x::text, arr[1:n], '10:30', $$ :no $$, $tag$ :no $tag$ from t where y := 1", "postgres"), []);
  assert.deepEqual(names("select 'it''s :no' , :ok"), ["ok"]);
  assert.deepEqual(bindNamedParameters("select :a, :b, :a", { a: 1, b: "x" }, "postgres"), ["select $1, $2, $3", [1, "x", 1]]);
  assert.deepEqual(bindNamedParameters("select :a, :b", { a: 1, b: 2 }, "mysql"), ["select ?, ?", [1, 2]]);
  assert.deepEqual(bindNamedParameters("select :a, :b", { a: 1, b: 2 }, "mssql"), ["select @0, @1", [1, 2]]);
  assert.deepEqual(bindNamedParameters("select x::int", {}, "postgres"), ["select x::int", []]);
  assert.throws(() => bindNamedParameters("select :a, :b, :c", { b: 1 }, "postgres"), /No value for :a, :c/);
});

test("raw SQL with params binds :name values through the driver", async () => {
  const sql = "SELECT COUNT(*) AS n FROM book WHERE pages >= :min AND pages <= :max AND title <> :title";
  const r = await call({ procedure: "raw", sql, params: { min: 100, max: 200, title: "Book 15" } });
  assert.equal(Number(r.rows[0].n), 10); // 100..200 is 11 books, minus Book 15
  // a value is data, never SQL: a quote can't end the string
  const evil = await call({ procedure: "raw", sql: "SELECT COUNT(*) AS n FROM book WHERE title = :t", params: { t: "x' OR '1'='1" } });
  assert.equal(Number(evil.rows[0].n), 0);
  // the same name twice, and NULL
  const twice = await call({ procedure: "raw", sql: "SELECT COUNT(*) AS n FROM book WHERE pages = :p OR pages = :p + 10", params: { p: 0 } });
  assert.equal(Number(twice.rows[0].n), 2);
  const nul = await call({ procedure: "raw", sql: "SELECT COUNT(*) AS n FROM book WHERE pages = :p", params: { p: null } });
  assert.equal(Number(nul.rows[0].n), 0);
  await assert.rejects(call({ procedure: "raw", sql, params: { min: 1 } }), /No value for :max, :title/);
  // a script binds each statement's own values, and a missing one stops it before anything runs
  const count = "SELECT COUNT(*) AS n FROM book WHERE pages";
  const script = await call({ procedure: "raw", sql: `${count} <= :max; ${count} >= :min AND pages <= :max`, params: { min: 100, max: 200 } });
  assert.deepEqual(script.results.map((x) => Number(x.rows[0].n)), [21, 11]);
  await assert.rejects(call({ procedure: "raw", sql: "UPDATE book SET pages = :p; SELECT :gone", params: { p: 1 } }), /No value for :gone/);
  assert.equal(Number((await call({ procedure: "raw", sql: `${count} = 1` })).rows[0].n), 0, "nothing ran");
  // without params the SQL goes as written (a ':word' in it is the database's business)
  const plain = await call({ procedure: "raw", sql: "SELECT COUNT(*) AS n FROM book WHERE title = 'a:b'" });
  assert.equal(Number(plain.rows[0].n), 0);
});

test("sql-lint: :name placeholders are no error; real mistakes beside them still are (Postgres, SQLite)", async () => {
  const ok = await call({ procedure: "sql-lint", sql: "SELECT title FROM book WHERE pages >= :min AND title <> :t ORDER BY pages LIMIT :n" });
  assert.deepEqual(ok.diagnostics, []);
  assert.deepEqual((await call({ procedure: "sql-lint", sql: "SELECT :a" })).diagnostics, []);
  const bad = await call({ procedure: "sql-lint", sql: "SELECT nope FROM book WHERE pages >= :min" });
  if (DB === "postgres" || DB === "sqlite") {
    assert.equal(bad.diagnostics.length, 1);
    assert.match(bad.diagnostics[0].message, /nope/);
  } else assert.deepEqual(bad.diagnostics, [], "MySQL/MariaDB/SQL Server check it when it runs");
});

test("splitStatements ignores semicolons in strings and comments", () => {
  const parts = splitStatements("select ';' as a; -- x;y\nselect 2; /* ; */ select 3");
  assert.deepEqual(parts.map((p) => p.text), ["select ';' as a", "-- x;y\nselect 2", "/* ; */ select 3"]);
});

test("statements are split by the rules of each database", () => {
  const split = (driver, sql) => splitStatements(sql, driver).map((p) => p.text);
  assert.deepEqual(split("postgres", "select E'a\\';b' s; select 'a\\'; select 3"), ["select E'a\\';b' s", "select 'a\\'", "select 3"]);
  assert.deepEqual(split("postgres", "select /* a /* ; */ ; */ 1; select $x1$;$x1$; select a$1$b;"), ["select /* a /* ; */ ; */ 1", "select $x1$;$x1$", "select a$1$b"]);
  assert.deepEqual(split("mysql", "select 'it\\'s;'; select 5--1; select 2 # x; y\n; select 3 -- ;"), ["select 'it\\'s;'", "select 5--1", "select 2 # x; y", "select 3 -- ;"]);
  assert.deepEqual(split("mssql", "select 1 as [a;b]; select 2"), ["select 1 as [a;b]", "select 2"]);
  const trigger = "create trigger t after insert on a begin update a set n = case when n > 1 then 1 else 2 end; delete from b; end";
  assert.deepEqual(split("better-sqlite3", `${trigger}; select 1`), [trigger, "select 1"]);
  const atomic = "create function f() returns int language sql begin atomic select 1; select 2; end";
  assert.deepEqual(split("postgres", `${atomic}; select 1; begin; end; select 2`), [atomic, "select 1", "begin", "end", "select 2"]);
  assert.equal(codeOnly("/*!40101 SET x = 1 */ -- a\n", "mysql").trim(), "/*!40101 SET x = 1 */", "MySQL runs these");
  const body = "create procedure p() begin select 1; select '$$'; end";
  assert.deepEqual(split("mysql", `select 0;\n-- now\nDELIMITER $$\n${body}$$\nselect 2$$\ndelimiter ;\ncall p(); select 3`), ["select 0", body, "select 2", "call p()", "select 3"]);
  assert.deepEqual(split("mssql", "select 1; select 2\nGO\ncreate proc p as select 1; select 2;\ngo -- done\nselect 3"), ["select 1", "select 2", "create proc p as select 1; select 2;", "select 3"]);
  assert.deepEqual(splitBatches("select 1; select 2\r\nGO 3\r\nselect 'a\nGO\n' /*\nGO\n*/\ngo\n-- end\nGO").map((b) => [b.text, b.times]), [["select 1; select 2", 3], ["select 'a\nGO\n' /*\nGO\n*/", 1]]);
});

test("the UI reads SQL by the same rules as the server", () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../ui/app.js"), "utf8");
  const code = ["skipSqlToken", "sqlCode", "sqlBodyOf", "sqlToolLine", "sqlPieces"].map((name) => {
    const start = app.indexOf(`  function ${name}(`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 5);
  }).join("\n");
  const ui = new Function("S", `${code}; return { skipSqlToken, sqlPieces };`);
  const bits = ["q'", "q'[", "]'", "'", '"', "`", "--", "\n", "#", "/*", "*/", "$$", "$a$", "$", "[", "]", "\\", "E", "e'", " ", "x", ";", "1"];
  const words = [...bits, ";", ";", "\n", "\n/\n", "begin ", "declare ", "create or replace trigger ", "\nGO\n", "\nDELIMITER $$\n", "\ndelimiter ;\n", "create trigger t begin ", "create function f() begin atomic ", "create proc p as ", " end", "case ", "select 1"];
  let seed = 7;
  const pick = (from) => from[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % from.length];
  for (const driver of ["postgres", "cockroachdb", "mysql", "mariadb", "mssql", "better-sqlite3", "sqljs", "oracle"]) {
    const { skipSqlToken, sqlPieces } = ui({ meta: { driver } });
    for (let n = 0; n < 400; n++) {
      const sql = Array.from({ length: 14 }, () => pick(bits)).join("");
      for (let i = 0; i < sql.length; i++) assert.equal(skipSqlToken(sql, i), skipToken(sql, i, driver), `${driver} at ${i}: ${JSON.stringify(sql)}`);
      const script = Array.from({ length: 14 }, () => pick(words)).join("");
      const pieces = sqlPieces(script).filter((p) => script.slice(p.from, p.to).trim()).map(({ from, to }) => ({ from, to }));
      assert.deepEqual(pieces, splitStatements(script, driver).map(({ from, to }) => ({ from, to })), `${driver}: ${JSON.stringify(script)}`);
    }
  }
});

test("SQL results keep every column: equal names, order, none without rows; dates and infinity as they are", async () => {
  const raw = (sql) => call({ procedure: "raw", sql });
  const q = (name) => (/mysql|mariadb/.test(DB) ? `\`${name}\`` : `"${name}"`);
  const join = await raw(`SELECT b.id, a.id, b.title, a.id FROM book b JOIN author a ON a.id = ${q("authorId")} WHERE b.id = 1`);
  assert.deepEqual(join.columns, ["id", "id (2)", "title", "id (3)"]);
  const authorId = (await raw(`SELECT ${q("authorId")} AS a FROM book WHERE id = 1`)).rows[0].a;
  assert.deepEqual([Number(join.rows[0].id), String(join.rows[0]["id (2)"]), String(join.rows[0]["id (3)"])], [1, String(authorId), String(authorId)]);
  assert.deepEqual((await raw(`SELECT 1 AS b, 2 AS ${q("1")}, 3 AS a`)).columns, ["b", "1", "a"], "in the order asked for");
  const none = await raw("SELECT id, title FROM book WHERE id = -1");
  assert.deepEqual([none.columns, none.rows, none.rowCount], [["id", "title"], [], 0]);
  assert.deepEqual((await raw(`SELECT 1 AS ${q("a (2)")}, 2 AS a, 3 AS a`)).columns, ["a (2)", "a", "a (3)"], "a name that is taken");
  const day = { postgres: "date '2024-02-29'", mysql: "DATE '2024-02-29'", mariadb: "DATE '2024-02-29'", mssql: "CAST('2024-02-29' AS date)" }[DB];
  if (day) assert.equal((await raw(`SELECT ${day} AS d`)).rows[0].d, "2024-02-29");
  if (DB === "mssql") assert.equal((await raw("SELECT CAST('12:34:56' AS time) AS t")).rows[0].t, "12:34:56");
  if (DB === "sqlite") {
    assert.equal(String((await raw("SELECT 9007199254740993 AS n")).rows[0].n), "9007199254740993");
    const made = await raw("CREATE TABLE raw_t (n INT); CREATE TRIGGER raw_tr AFTER INSERT ON raw_t BEGIN UPDATE raw_t SET n = n + 1; END; INSERT INTO raw_t VALUES (1); SELECT n FROM raw_t; DROP TABLE raw_t");
    assert.deepEqual([made.error, made.results.length, made.results[3].rows], [null, 5, [{ n: 2 }]]);
  }
  if (DB === "postgres") {
    const far = JSON.parse(JSON.stringify((await raw("SELECT 'infinity'::timestamp AS a, '-infinity'::float8 AS b, 'NaN'::float8 AS c")).rows[0], jsonReplacer));
    assert.deepEqual(far, { a: "Infinity", b: "-Infinity", c: "NaN" });
  }
});

test("SQL view: what a script changes in its session never reaches the app's connections", { skip: DB === "sqlite" }, async () => {
  const cases = {
    postgres: [["SET search_path TO pg_catalog", "SHOW search_path"], ["SELECT pg_advisory_lock(4211)", "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 4211"], ["BEGIN; SET statement_timeout = 7", "SHOW statement_timeout"]],
    mysql: [["USE information_schema", "SELECT DATABASE()"], ["SET sql_mode = ''", "SELECT @@sql_mode"], ["START TRANSACTION; SELECT * FROM book", "SELECT @@autocommit"]],
    mssql: [["USE master", "SELECT DB_NAME()"], ["BEGIN TRAN; UPDATE book SET pages = 1", "SELECT @@TRANCOUNT"]],
  };
  const one = await new DataSource({ ...CONNECTIONS[DB], entities: [], ...(DB === "mssql" ? { pool: { max: 1 } } : { poolSize: 1 }) }).initialize();
  try {
    const run = createStudioDispatcher(one);
    const state = async (sql) => String(Object.values((await one.query(sql))[0])[0]);
    for (const [sql, probe] of cases[DB === "mariadb" ? "mysql" : DB]) {
      const before = await state(probe);
      const r = await run({ procedure: "raw", sql });
      assert.ok(r.ok, r.error?.message);
      assert.equal(await state(probe), before, sql);
      if (/^(BEGIN|START)/.test(sql)) assert.match(r.result.note, /left a transaction open/);
    }
    assert.notEqual(await state("SELECT SUM(pages) FROM book"), await state("SELECT COUNT(*) FROM book"), "rolled back");
  } finally {
    await one.destroy();
  }
});

test("SQL view: scripts written for SQL Server's and MySQL's own tools", { skip: DB === "sqlite" || DB === "postgres" }, async () => {
  const raw = (sql) => call({ procedure: "raw", sql });
  const rows = (r) => r.results.map((x) => x.error ?? x.rows.map((row) => Object.values(row).map(Number)));
  if (DB === "mssql") {
    const r = await raw("CREATE TABLE #t (n int)\nGO\nINSERT INTO #t VALUES (1), (2)\nGO 2\nCREATE PROCEDURE studio_go AS SELECT 7 AS a; SELECT 8 AS b;\nGO\nEXEC studio_go\nDROP PROCEDURE studio_go\nGO\nSELECT COUNT(*) AS n FROM #t\nGO\n");
    assert.deepEqual([r.error, rows(r)], [null, [[], [], [], [], [[7]], [[8]], [[4]]]]);
    const failed = await raw("SELECT 1 AS a\nGO\nSELECT nope\nGO\nSELECT 2 AS a");
    assert.deepEqual(rows(failed), [[[1]], "Invalid column name 'nope'."]);
    await assert.rejects(raw("SELECT 1\nGO 100000"), /at most 1000/);
    await assert.rejects(raw("ALTER TABLE book ADD CONSTRAINT x FOREIGN KEY (pages) REFERENCES author (name)"), /Could not create constraint/);
  } else {
    const r = await raw("DROP PROCEDURE IF EXISTS studio_dl;\nDELIMITER $$\nCREATE PROCEDURE studio_dl()\nBEGIN\n  SELECT 7 AS a;\n  SELECT 8 AS b;\nEND$$\nDELIMITER ;\nCALL studio_dl();\nDROP PROCEDURE studio_dl;");
    assert.deepEqual([r.error, rows(r)], [null, [[], [], [[7]], [[8]], []]]);
  }
});

test("two entities with one class name are kept apart", async () => {
  const names = ["First", "Second"].map((n) => { const f = function () {}; Object.defineProperty(f, "name", { value: "StudioUser" }); return [n, f]; });
  const [A, B] = names.map(([n, target]) => new EntitySchema({ name: "StudioUser", target, tableName: `studio_user_${n.toLowerCase()}`, columns: { id: { type: Number, primary: true }, [`only${n}`]: { type: String, nullable: true, length: 50 } } }));
  const Post = new EntitySchema({ name: "StudioUserPost", tableName: "studio_user_post", columns: { id: { type: Number, primary: true } }, relations: { author: { type: "many-to-one", target: () => names[0][1], joinColumn: { name: "authorId" }, nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [A, B, Post], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return r.result; };
    for (const t of ["studio_user_post", "studio_user_first", "studio_user_second"]) await own.query(`DELETE FROM ${t}`);
    const { tables } = await ok({ procedure: "introspect" });
    const id = (n) => tables.find((t) => t.tableName === `studio_user_${n}`).id;
    assert.match(id("first"), /^StudioUser \(.*studio_user_first\)$/);
    assert.equal(id("post"), "StudioUserPost", "a name of its own stays as it is");
    await ok({ procedure: "insert", table: id("first"), rows: [{ id: 1, onlyFirst: "a" }] });
    await ok({ procedure: "insert", table: id("second"), rows: [{ id: 1, onlySecond: "b" }, { id: 2 }] });
    assert.equal((await ok({ procedure: "query", table: id("first"), pageIndex: 0, pageSize: 5 })).rows[0].onlyFirst, "a");
    const counts = await ok({ procedure: "count" });
    assert.deepEqual([counts[id("first")], counts[id("second")]], [1, 2]);
    assert.equal(tables.find((t) => t.id === "StudioUserPost").columns.find((c) => c.name === "authorId").fk.entity, id("first"));
    assert.match((await run({ procedure: "query", table: "StudioUser", pageIndex: 0, pageSize: 5 })).error.message, /2 entities are named "StudioUser"/);
  } finally {
    for (const t of ["studio_user_post", "studio_user_first", "studio_user_second"]) await own.query(`DROP TABLE ${t}`);
    await own.destroy();
  }
});

test("columns with insert: false or update: false say so instead of dropping the value; bits", async () => {
  const bits = { mysql: { on: { type: "bit", nullable: true } }, mariadb: { on: { type: "bit", nullable: true } }, postgres: { four: { type: "bit", length: 4, nullable: true } }, mssql: { rev: { type: "rowversion" } } }[DB] ?? {};
  const Once = new EntitySchema({ name: "StudioOnce", tableName: "studio_once", columns: {
    id: { type: Number, primary: true }, sku: { type: String, length: 50, nullable: true, update: false }, later: { type: String, length: 50, nullable: true, insert: false }, note: { type: String, length: 50, nullable: true }, ...bits } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [Once], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    await own.query("DELETE FROM studio_once");
    const cols = (await ok({ procedure: "introspect" })).tables[0].columns;
    assert.deepEqual(cols.slice(0, 4).map((c) => [c.isInsertable, c.isUpdatable]), [[true, true], [true, false], [false, true], [true, true]]);
    const bad = await run({ procedure: "insert", table: "StudioOnce", rows: [{ id: 1, later: "x" }] });
    assert.match(bad.error.message, /later can't be set in a new row/);
    const [row] = (await ok({ procedure: "insert", table: "StudioOnce", rows: [{ id: 1, sku: "a", later: null, ...(DB === "postgres" ? { four: "1010" } : /mysql|mariadb/.test(DB) ? { on: "true" } : {}) }] })).rows;
    const save = (changes) => ({ procedure: "update", table: "StudioOnce", updates: [{ row, changes, original: Object.fromEntries(Object.keys(changes).map((k) => [k, row[k]])) }] });
    assert.match((await run(save({ sku: "b", note: "n" }))).error.message, /sku can't be changed/);
    assert.equal((await ok(save({ later: "x", note: "n" }))).rows[0].later, "x");
    const find = async (column) => (await ok({ procedure: "query", table: "StudioOnce", pageIndex: 0, pageSize: 5, filter: { kind: "FilterGroup", op: "and", filters: [{ kind: "ColumnFilter", column, operator: "=", value: row[column] }] } })).rows.length;
    if (DB === "postgres") {
      assert.equal(row.four, "1010");
      assert.equal((await ok(save({ four: "0110" }))).rows[0].four, "0110");
    } else if (/mysql|mariadb/.test(DB)) {
      assert.equal(row.on, true);
      assert.equal(await find("on"), 1);
      assert.equal((await ok(save({ on: false }))).rows[0].on, false);
    } else if (DB === "mssql") {
      const rev = cols.find((c) => c.name === "rev");
      assert.deepEqual([rev.group, rev.isManaged, rev.isUpdatable], ["binary", true, false]);
    }
    const { sql } = await ok({ procedure: "rows-sql", table: "StudioOnce", rows: [{ id: 1 }] });
    await own.query("DELETE FROM studio_once");
    await ok({ procedure: "raw", sql });
    const [back] = (await ok({ procedure: "query", table: "StudioOnce", pageIndex: 0, pageSize: 5 })).rows;
    assert.deepEqual([back.sku, back.later, back.note, back.on ?? null, back.four ?? null], ["a", "x", "n", /mysql|mariadb/.test(DB) ? false : null, DB === "postgres" ? "0110" : null]);
  } finally {
    await own.query("DROP TABLE studio_once");
    await own.destroy();
  }
});

test("reads skip TypeORM's cache and its replicas, and a search leaves the connection's own time limit", async () => {
  const T = new EntitySchema({ name: "StudioFresh", tableName: "studio_fresh", columns: { id: { type: Number, primary: true }, name: { type: String, length: 50, nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T], synchronize: true, cache: { alwaysEnabled: true, duration: 60000, tableName: "studio_fresh_cache" } }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return r.result; };
    await own.query("DELETE FROM studio_fresh");
    // as TypeORM asks for them: a "slave" is a server that may be behind
    const modes = [];
    const { driver } = own;
    const create = driver.createQueryRunner;
    driver.createQueryRunner = function (mode) { modes.push(mode); return create.call(this, mode); };
    const table = "StudioFresh";
    const read = async (extra) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 5, ...extra })).rows;
    await ok({ procedure: "insert", table, rows: [{ id: 1, name: "a" }] });
    assert.equal((await read())[0].name, "a");
    for (const [from, to] of [["a", "b"], ["b", "c"]]) {
      const { rows } = await ok({ procedure: "update", table, updates: [{ row: { id: 1 }, changes: { name: to }, original: { name: from } }] });
      assert.equal(rows[0].name, to, "the saved row");
      assert.equal((await read())[0].name, to);
      assert.equal((await read({ search: to })).length, 1);
    }
    await ok({ procedure: "column-stats", table, column: "name" });
    assert.equal((await ok({ procedure: "count" })).StudioFresh, 1);
    assert.match((await ok({ procedure: "rows-sql", table, rows: [{ id: 1 }] })).sql, /'c'/);
    await ok({ procedure: "delete", table, rows: [{ id: 1 }] });
    assert.deepEqual(await read(), []);
    assert.deepEqual([...new Set(modes)], ["master"]);
    driver.createQueryRunner = create;
    // save() itself looks for the new row's key first, through the cache
    assert.ok(Number(Object.values((await own.query("SELECT COUNT(*) AS n FROM studio_fresh_cache"))[0])[0]) <= 1, "nothing Studio read is cached");
    if (/mysql|mariadb/.test(DB)) {
      const name = DB === "mysql" ? "max_execution_time" : "max_statement_time";
      const one = await new DataSource({ ...CONNECTIONS[DB], entities: [T], extra: { connectionLimit: 1 } }).initialize();
      try {
        await one.query(`SET SESSION ${name} = 77`);
        const r = await createStudioDispatcher(one)({ procedure: "query", table, pageIndex: 0, pageSize: 5, search: "a" });
        assert.ok(r.ok, r.error?.message);
        assert.equal(Number((await one.query(`SELECT @@SESSION.${name} AS v`))[0].v), 77);
      } finally {
        await one.destroy();
      }
    }
  } finally {
    await own.query("DROP TABLE studio_fresh");
    await own.query(`DROP TABLE ${own.driver.escape("studio_fresh_cache")}`);
    await own.destroy();
  }
});

test("a new row never overwrites the row that has its key", async () => {
  const T = new EntitySchema({ name: "StudioTaken", tableName: "studio_taken", columns: { id: { type: Number, primary: true }, name: { type: String, length: 50, nullable: true }, gone: { type: DB === "postgres" ? "timestamp" : "datetime", nullable: true, deleteDate: true } } });
  const P = new EntitySchema({ name: "StudioTakenPair", tableName: "studio_taken_pair", columns: { a: { type: Number, primary: true }, b: { type: String, length: 20, primary: true }, name: { type: String, length: 50, nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T, P], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return r.result; };
    const table = "StudioTaken";
    for (const t of ["studio_taken", "studio_taken_pair"]) await own.query(`DELETE FROM ${t}`);
    await ok({ procedure: "insert", table, rows: [{ id: 1, name: "first" }, { id: 2, name: "deleted", gone: "2024-01-01T00:00:00Z" }] });
    const names = async () => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9, withDeleted: true })).rows.map((r) => `${r.id} ${r.name}`);
    const refused = async (t, rows, message) => { const r = await run({ procedure: "insert", table: t, rows }); assert.equal(r.ok, false); assert.equal(r.error.name, "RowExists"); assert.match(r.error.message, message); };
    await refused(table, [{ id: 1, name: "x" }], /with this key exists already: id 1$/);
    await refused(table, [{ id: "1", name: "x" }, { id: 2 }, { id: 3, name: "new" }], /2 rows of StudioTaken .*: id 1; id 2$/);
    await refused(table, [{ id: 4, name: "x" }, { id: 4, name: "y" }], /id 4$/);
    await refused(table, [{ id: 4, name: "x" }, { id: "04", name: "y" }], /id 04$/);
    assert.deepEqual(await names(), ["1 first", "2 deleted"], "nothing is saved");
    await ok({ procedure: "insert", table: "StudioTakenPair", rows: [{ a: 1, b: "x", name: "first" }, { a: 1, b: "y" }] });
    await refused("StudioTakenPair", [{ a: 1, b: "x" }], /a 1, b x$/);
    await ok({ procedure: "insert", table, rows: [{ id: 1, name: "changed" }, { id: 3, name: "new" }], existing: "update" });
    assert.deepEqual(await names(), ["1 changed", "2 deleted", "3 new"]);
    assert.match((await run({ procedure: "insert", table, rows: [], existing: "yes" })).error.message, /`existing`/);
    // deleting rows as they were loaded, as Undo does with new ones
    const loaded = JSON.parse(JSON.stringify((await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9 })).rows, jsonReplacer));
    await ok({ procedure: "update", table, updates: [{ row: { id: 3 }, changes: { name: "theirs" } }] });
    const kept = await run({ procedure: "delete", table, rows: loaded, asLoaded: true });
    assert.deepEqual([kept.ok, kept.error?.name], [false, "EditConflict"]);
    assert.match(kept.error.message, /^Not deleted: a row of StudioTaken changed since you loaded it: id 3 \(name\)\.$/);
    assert.equal((await names()).length, 3);
    assert.equal((await ok({ procedure: "delete", table, rows: [loaded[0]], asLoaded: true })).affected, 1);
  } finally {
    for (const t of ["studio_taken", "studio_taken_pair"]) await own.query(`DROP TABLE ${t}`);
    await own.destroy();
  }
});

test("new rows, edits and deletions are saved together or not at all", async () => {
  const T = new EntitySchema({ name: "StudioTogether", tableName: "studio_together", columns: { id: { type: Number, primary: true }, code: { type: String, length: 50, unique: true }, name: { type: String, length: 50, nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const table = "StudioTogether";
    await own.query("DELETE FROM studio_together");
    assert.ok((await run({ procedure: "insert", table, rows: [1, 2, 3].map((id) => ({ id, code: `c${id}`, name: "n" })) })).ok);
    const all = async () => (await run({ procedure: "query", table, pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }] })).result.rows.map((r) => `${r.id} ${r.code} ${r.name}`);
    const before = await all();
    const save = (what) => run({ procedure: "save", table, ...what });
    const edit = (id, changes, original) => ({ row: { id }, changes, original });
    const nothing = async (what, name, message) => {
      const r = await save(what);
      assert.equal(r.ok, false);
      if (name) assert.equal(r.error.name, name);
      if (message) assert.match(r.error.message, message);
      assert.deepEqual(await all(), before, `nothing is saved: ${r.error.message}`);
    };
    const added = [{ id: 4, code: "c4", name: "new" }];
    await nothing({ rows: added, updates: [edit(1, { code: "c2" })] }); // the database refuses the edit
    await nothing({ rows: added, updates: [edit(9, { name: "x" })] }, "StudioError", /no longer exists/);
    await nothing({ rows: added, updates: [edit(1, { name: "x" }, { name: "older" })] }, "EditConflict", /^Not saved: /);
    await nothing({ rows: [{ id: 1, code: "x" }], updates: [edit(2, { name: "x" })] }, "RowExists");
    await nothing({ rows: added, updates: [edit(1, { name: "x" })], deletes: [{ id: 2, code: "c2", name: "older" }], asLoaded: true }, "EditConflict", /^Not deleted: /);
    await nothing({ rows: added, updates: [edit(1, { name: "x" })], deletes: [{ code: "c2" }] }, "StudioError", /primary key/);
    for (const [what, message] of [[{ rows: {} }, /`rows`/], [{ deletes: [1] }, /`deletes`/], [{ updates: [{ row: 1 }] }, /`updates`/], [{ rows: added, existing: "no" }, /`existing`/], [{ rows: added, asLoaded: 1 }, /`asLoaded`/]]) await nothing(what, "StudioError", message);
    const ro = createStudioDispatcher(own, { readOnly: true });
    assert.match((await ro({ procedure: "save", table, rows: added })).error.message, /read-only/);
    assert.deepEqual(await all(), before);

    const done = await save({ rows: added, updates: [edit(1, { name: "edited" }, { name: "n" })], deletes: [{ id: 2 }] });
    assert.ok(done.ok, done.error?.message);
    assert.deepEqual([done.result.inserted.map((r) => r.code), done.result.updated.map((r) => r.name), done.result.affected], [["c4"], ["edited"], 1]);
    assert.deepEqual(await all(), ["1 c1 edited", "3 c3 n", "4 c4 new"]);
    assert.deepEqual((await save({ rows: null, updates: [] })).result, { inserted: [], updated: [], affected: 0 });
  } finally {
    await own.query("DROP TABLE studio_together");
    await own.destroy();
  }
});

test("rows and values with microseconds are found, saved, deleted and copied", { skip: DB === "sqlite" }, async () => {
  const at = { type: { postgres: "timestamptz", mysql: "datetime", mariadb: "datetime", mssql: "datetime2" }[DB], ...(/mysql|mariadb/.test(DB) ? { precision: 6 } : {}) };
  const T = new EntitySchema({ name: "StudioMoment", tableName: "studio_moment", columns: { dev: { type: Number, primary: true }, at: { ...at, primary: true }, seen: { ...at, nullable: true }, note: { type: String, length: 50, nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    const table = "StudioMoment";
    const time = (us) => `'2024-02-29 10:11:12.${us}'`;
    const fill = async () => {
      await own.query("DELETE FROM studio_moment");
      await own.query(`INSERT INTO studio_moment VALUES (1, ${time("123000")}, ${time("500000")}, 'exact'), (2, ${time("123456")}, ${time("500999")}, 'finer'), (3, ${time("123100")}, ${time("501000")}, 'twin'), (3, ${time("123200")}, NULL, 'twin')`);
    };
    await fill();
    const read = async (operator, value) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9, ...(operator ? { filter: { kind: "FilterGroup", id: "root", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "seen", operator, value, after: "and" }] } } : {}) })).rows;
    const all = await read();
    const seen = all[0].seen, next = all[2].seen;
    assert.equal(all[1].seen, seen, "both are shown to the millisecond");
    for (const [operator, value, n] of [["=", seen, 2], ["!=", seen, 1], [">", seen, 1], [">=", seen, 3], ["<", seen, 0], ["<=", seen, 2], ["in", [seen, next], 3], ["not in", [seen], 2], ["between", [seen, seen], 2]]) assert.equal((await read(operator, value)).length, n, operator);
    for (const row of all.slice(0, 2)) {
      const { rows } = await ok({ procedure: "update", table, updates: [{ row, changes: { note: "new" }, original: { note: row.note } }] });
      assert.equal(rows[0].note, "new");
    }
    for (const req of [{ procedure: "update", table, updates: [{ row: all[2], changes: { note: "x" } }] }, { procedure: "delete", table, rows: [all[2]] }, { procedure: "rows-sql", table, rows: [all[2]] }]) assert.match((await run(req)).error?.message ?? "", /2 rows of StudioMoment have the key dev 3.*less than a millisecond/, req.procedure);
    assert.deepEqual((await read()).map((r) => r.note), ["new", "new", "twin", "twin"]);
    const text = async () => JSON.stringify(await own.query(`SELECT dev, ${{ postgres: "at::text, seen::text", mssql: "CONVERT(VARCHAR(40), at, 126) a, CONVERT(VARCHAR(40), seen, 126) s" }[DB] ?? "CAST(at AS CHAR) a, CAST(seen AS CHAR) s"} FROM studio_moment WHERE dev < 3 ORDER BY dev`));
    const before = await text();
    const { sql } = await ok({ procedure: "rows-sql", table, rows: all.slice(0, 2) });
    assert.equal((await ok({ procedure: "delete", table, rows: all.slice(0, 2) })).affected, 2);
    await ok({ procedure: "raw", sql });
    assert.equal(await text(), before, "copied with their microseconds");
  } finally {
    await own.query("DROP TABLE studio_moment");
    await own.destroy();
  }
});

test("decimals keep every digit", { skip: DB === "sqlite" }, async () => {
  const T = new EntitySchema({ name: "StudioDecimal", tableName: "studio_decimal", columns: { id: { type: Number, primary: true }, d: { type: "decimal", precision: 28, scale: 6, nullable: true }, small: { type: "decimal", precision: 10, scale: 2, nullable: true }, fine: { type: "decimal", precision: 38, scale: 18, nullable: true }, ...(DB === "mssql" ? { cash: { type: "money", nullable: true } } : {}), v: { type: Number, version: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    const table = "StudioDecimal", big = "1234567890123456.789012", bigger = "-9876543210987654.123456";
    const cash = DB === "mssql" ? { cash: "922337203685477.5807" } : {};
    await own.query("DELETE FROM studio_decimal");
    const { rows: [row] } = await ok({ procedure: "insert", table, rows: [{ id: 1, d: big, small: "0.10", fine: 123.5, ...cash }] });
    assert.deepEqual({ ...row, small: Number(row.small), fine: Number(row.fine) }, { id: 1, d: big, small: 0.1, fine: 123.5, ...cash, v: 1 });
    if (DB === "mssql") assert.equal(row.small, 0.1, "a number, as TypeORM gives it");
    await ok({ procedure: "insert", table, rows: [{ id: 2, d: "1.5" }, { id: 3, d: null }] });
    const { rows: [saved] } = await ok({ procedure: "update", table, updates: [{ row, changes: { d: bigger, fine: "0.123456789012345678", ...(DB === "mssql" ? { cash: "-900000000000000.1234" } : {}) }, original: { d: row.d } }] });
    assert.equal(saved.d, bigger);
    assert.equal(saved.fine, "0.123456789012345678");
    assert.equal(saved.v, 2, "one save, one version");
    if (DB === "mssql") assert.equal(saved.cash, "-900000000000000.1234");
    const find = async (operator, value) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9, sortOrder: [{ column: "d", direction: "asc" }], filter: { kind: "FilterGroup", id: "root", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "d", operator, value, after: "and" }] } })).rows.map((r) => r.id);
    assert.deepEqual(await find("=", bigger), [1]);
    assert.deepEqual(await find("<", "2"), [1, 2], "sorted as numbers");
    assert.equal((await ok({ procedure: "column-stats", table, column: "d" })).min, bigger);
    assert.match((await run({ procedure: "update", table, updates: [{ row, changes: { d: "12345678901234567890123456.1234567" } }] })).error?.message ?? "", /./, "too large is an error");
  } finally {
    await own.query("DROP TABLE studio_decimal");
    await own.destroy();
  }
});

test("saves at the same moment each succeed or fail by themselves", async () => {
  const T = new EntitySchema({ name: "StudioTurn", tableName: "studio_turn", columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [T], synchronize: true }).initialize();
  try {
    const [run, other] = [createStudioDispatcher(own), createStudioDispatcher(own)]; // as with two mounts of Studio
    const table = "StudioTurn";
    await own.query("DELETE FROM studio_turn");
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? run : other)({ procedure: "insert", table, rows: i % 3 ? [{ id: i, name: "x" }] : [{ id: i, name: "x" }, { id: i + 100, name: null }] })));
    assert.deepEqual(results.map((r) => r.ok), Array.from({ length: 12 }, (_, i) => i % 3 !== 0), results.map((r) => r.error?.message).join(" | "));
    const ids = async () => (await own.query("SELECT id FROM studio_turn ORDER BY id")).map((r) => r.id);
    assert.deepEqual(await ids(), [1, 2, 4, 5, 7, 8, 10, 11]);
    // a transaction of the application's own is not joined, and rolling it back takes nothing of Studio's
    const runner = own.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query("SELECT 1");
    const saved = run({ procedure: "insert", table, rows: [{ id: 50, name: "x" }] });
    await new Promise((r) => setTimeout(r, 40));
    await runner.rollbackTransaction();
    await runner.release();
    assert.ok((await saved).ok);
    assert.ok((await ids()).includes(50));
  } finally {
    await own.query("DROP TABLE studio_turn");
    await own.destroy();
  }
});

test("PostgreSQL arrays keep every element when one changes, and copy as SQL that runs back", { skip: DB !== "postgres" }, async () => {
  const { parsePgArray } = require("../dist/pg-array");
  assert.equal(parsePgArray("{a,b", String), undefined);
  assert.equal(parsePgArray('{"a}', String), undefined);
  assert.deepEqual(parsePgArray("[0:1]={a, b }", String), ["a", "b"]);
  // as text in the database, as shown, and after its last element is changed
  const cases = {
    num: ["numeric", "{1.10,12345678901234567890.5,3}", ["1.10", "12345678901234567890.5", 3], [4, "{1.10,12345678901234567890.5,4}"]],
    grid: ["numeric", "{{1.10,2},{3,4.00}}", [["1.10", 2], [3, "4.00"]], [[5, 6], "{{1.10,2},{5,6}}"]],
    at: ["timestamptz", '{"2024-01-01 00:00:00.123456+00","2024-01-01 00:00:00.5+00"}', ["2024-01-01 00:00:00.123456+00", "2024-01-01T00:00:00.500Z"], ["2024-01-02T00:00:00.000Z", '{"2024-01-01 00:00:00.123456+00","2024-01-02 00:00:00+00"}']],
    day: ["date", "{2024-02-29,NULL}", ["2024-02-29", null], ["2024-03-01", "{2024-02-29,2024-03-01}"]],
    doc: ["jsonb", '{"{\\"a\\": \\"x,y\\"}",[2],"\\"s\\""}', [{ a: "x,y" }, [2], "s"], [[1, { b: null }], '{"{\\"a\\": \\"x,y\\"}",[2],"[1, {\\"b\\": null}]"}']],
    kind: ["enum", '{a,"n,m","q\\"x"}', ["a", "n,m", 'q"x'], ["a", '{a,"n,m",a}']],
    uid: ["uuid", "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}", ["a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"], [null, "{NULL}"]],
    span: ["int4range", '{"[1,5)"}', ["[1,5)"], ["[2,3)", '{"[2,3)"}']],
    wait: ["interval", '{"1 day"}', ["1 day"], ["2 days", '{"2 days"}']],
  };
  const list = (type) => ({ type, array: true, nullable: true, ...(type === "enum" ? { enum: ["a", "n,m", 'q"x'], enumName: "studio_kind" } : {}) });
  const A = new EntitySchema({ name: "StudioArray", tableName: "studio_array", columns: { id: { type: Number, primary: true }, ...Object.fromEntries(Object.entries(cases).map(([k, [type]]) => [k, list(type)])) } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [A], synchronize: true }).initialize();
  try {
    await own.query("SET TIME ZONE 'UTC'");
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    const table = "StudioArray";
    const utc = (text) => text?.replace(/\+00/g, "+00");
    for (const [i, [k, [, text, shown, [last, changed]]]] of Object.entries(cases).entries()) {
      const id = i + 1;
      const stored = async () => utc((await own.query(`SELECT ${k}::text AS v FROM studio_array WHERE id = ${id}`))[0].v);
      await own.query(`INSERT INTO studio_array (id, ${k}) VALUES (${id}, $1)`, [text]);
      const [row] = (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 50 })).rows.filter((r) => r.id === id);
      assert.deepEqual(row[k], shown, k);
      const { sql } = await ok({ procedure: "rows-sql", table, rows: [{ id }] });
      await ok({ procedure: "delete", table, rows: [{ id }] });
      const back = await ok({ procedure: "raw", sql });
      assert.equal(back.error, null, `${k}: ${back.error}`);
      assert.equal(await stored(), text, k);
      const next = [...shown.slice(0, -1), last];
      for (const value of [next, JSON.stringify(next)]) {
        await ok({ procedure: "update", table, updates: [{ row: { id }, changes: { [k]: shown } }] });
        assert.equal(await stored(), text, k);
        await ok({ procedure: "update", table, updates: [{ row: { id }, changes: { [k]: value }, original: { [k]: shown } }] });
        assert.equal(await stored(), changed, k);
      }
      const fresh = await ok({ procedure: "insert", table, rows: [{ id: id + 100, [k]: shown }] });
      assert.deepEqual(fresh.rows[0][k], shown, k);
    }
    // digits typed into the editor are not read as a JavaScript number on the way
    const typed = await ok({ procedure: "insert", table, rows: [{ id: 99, num: '[12345678901234567890.5, -0.10, null]' }] });
    assert.deepEqual(typed.rows[0].num, ["12345678901234567890.5", "-0.10", null]);
    assert.match((await run({ procedure: "update", table, updates: [{ row: { id: 99 }, changes: { num: "{1,2" } }] })).error.message, /Invalid array for num/);
  } finally {
    await own.query("DROP TABLE studio_array");
    await own.query("DROP TYPE studio_kind");
    await own.destroy();
  }
});

test("JSON keeps the digits of numbers that JavaScript would round", async () => {
  const { readJson, losesDigits, ExactJson } = require("../dist/exact-json");
  for (const t of ["1234567890123456", "[1.50, 15e-1, 0.000, -0, 1e21, 0.30000000000000004]", '{"a":"12345678901234567890"}', "100000000000000000000", '"\\"12345678901234567890"']) assert.equal(losesDigits(t), false, t);
  for (const t of ["12345678901234567890", '{"a":[9007199254740993]}', "0.12345678901234567890", "1e400", "-12345678901234567.5"]) assert.equal(losesDigits(t), true, t);
  assert.ok(readJson('{"$json":"1"}') instanceof ExactJson);
  assert.throws(() => readJson("{12345678901234567890"));
  const types = { postgres: ["json", "jsonb", "simple-json"], mysql: ["json", "simple-json"], mariadb: ["json", "simple-json"] }[DB] ?? ["simple-json"];
  for (const type of types) {
    const E = new EntitySchema({ name: "StudioDoc", tableName: "studio_doc", columns: { id: { type: Number, primary: true }, doc: { type, nullable: true } } });
    const own = await new DataSource({ ...CONNECTIONS[DB], entities: [E], synchronize: true }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
      const table = "StudioDoc";
      const text = DB === "postgres" ? "doc::text" : DB === "mssql" ? "CAST(doc AS NVARCHAR(MAX))" : "CAST(doc AS CHAR)";
      const stored = async (id) => (await own.query(`SELECT CONCAT('', ${text}) AS v FROM studio_doc WHERE id = ${id}`))[0].v.replace(/\s/g, "");
      const big = '{"id": 1234567890123456789, "name": "a"}';
      const given = [big, { $json: big }, '"text"', "12345678901234567890", { name: "x", n: 1.5 }, { $json: "[1]" }, '{"$json": "2"}'];
      const rows = (await ok({ procedure: "insert", table, rows: given.map((doc, i) => ({ id: i + 1, doc })) })).rows;
      assert.deepEqual(rows.map((r) => (r.doc.$json ? { $json: r.doc.$json.replace(/\s/g, "") } : r.doc)), [{ $json: '{"id":1234567890123456789,"name":"a"}' }, { $json: '{"id":1234567890123456789,"name":"a"}' }, "text", { $json: "12345678901234567890" }, { name: "x", n: 1.5 }, [1], { $json: '{"$json":"2"}' }], type);
      assert.equal(await stored(1), '{"id":1234567890123456789,"name":"a"}');
      const changes = { doc: { $json: rows[0].doc.$json.replace('"a"', '"b"') } };
      await ok({ procedure: "update", table, updates: [{ row: { id: 1 }, changes, original: { doc: rows[0].doc } }] });
      assert.equal(await stored(1), '{"id":1234567890123456789,"name":"b"}');
      const late = await run({ procedure: "update", table, updates: [{ row: { id: 1 }, changes, original: { doc: { $json: rows[0].doc.$json.replace("789", "788") } } }] });
      assert.equal(late.error?.name, "EditConflict");
      // values that lose nothing may be given as text too
      await ok({ procedure: "update", table, updates: [{ row: { id: 3 }, changes: { doc: "[2]" }, original: { doc: { $json: '"text"' } } }] });
      assert.equal((await ok({ procedure: "query", table, pageIndex: 0, pageSize: 9, search: "1234567890123456789" })).rows.length, 3);
      assert.equal((await run({ procedure: "update", table, updates: [{ row: { id: 3 }, changes: { doc: { $json: "{" } } }] })).ok, false);
      const { sql } = await ok({ procedure: "rows-sql", table, rows: [{ id: 1 }] });
      assert.match(sql, /1234567890123456789/);
    } finally {
      await own.query("DROP TABLE studio_doc");
      await own.destroy();
    }
  }
});

test("geometry is read, saved, filtered and copied as TypeORM reads it", { skip: !/postgres|mysql|mariadb|mssql/.test(DB) }, async (t) => {
  if (DB === "postgres") {
    const [ext] = await ds.query("SELECT 1 FROM pg_available_extensions WHERE name = 'postgis'");
    if (!ext) return t.skip("no PostGIS on this server");
  }
  const point = (...coordinates) => ({ type: "Point", coordinates });
  // [column options, a value as the application has it, another one, one the database can't read]
  const cases = {
    postgres: { at: [{ type: "geometry" }, { type: "LineString", coordinates: [[0, 0], [1.123456789012, 1]] }, point(1, 2), { type: "Pt" }], spot: [{ type: "geography", spatialFeatureType: "Point", srid: 4326 }, point(-122.3, 47.6), point(3, 4), { type: "Pt" }], map: [{ type: "geometry", srid: 3857 }, point(1, 2), point(5, 6), { type: "Pt" }] },
    mssql: { at: [{ type: "geometry" }, "LINESTRING (0 0, 1 1)", "POINT (1 2)", "POINT(1)"], spot: [{ type: "geography", srid: 4326 }, "POINT (-122.3 47.6)", "POINT (3 4)", "POINT(1)"] },
  }[DB] ?? { at: [{ type: "geometry" }, "LINESTRING(0 0,1 1)", "POINT(1 2)", "POINT(1)"], spot: [{ type: "point" }, "POINT(-122.3 47.6)", "POINT(3 4)", "nowhere"], area: [{ type: "polygon" }, "POLYGON((0 0,1 0,1 1,0 0))", "POLYGON((0 0,2 0,2 2,0 0))", "POLYGON(0 0)"], way: [{ type: "linestring" }, "LINESTRING(0 0,1 1)", "LINESTRING(0 0,2 2)", "LINESTRING(1)"] };
  const names = Object.keys(cases);
  const of = (i) => Object.fromEntries(names.map((n) => [n, cases[n][i]]));
  const Place = new EntitySchema({ name: "StudioPlace", tableName: "studio_place", columns: { id: { type: Number, primary: true }, ...Object.fromEntries(names.map((n) => [n, { ...cases[n][0], nullable: true }])) } });
  const own = await new DataSource({ ...CONNECTIONS[DB], legacySpatialSupport: false, entities: [Place], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    await own.query("DELETE FROM studio_place");
    await own.getRepository("StudioPlace").save({ id: 1, ...of(1) });
    const read = async (extra) => (await ok({ procedure: "query", table: "StudioPlace", pageIndex: 0, pageSize: 5, ...extra })).rows;
    const where = (column, operator, value) => ({ filter: { kind: "FilterGroup", id: "root", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column, operator, value, after: "and" }] } });
    const [row] = await read();
    for (const n of names) assert.deepEqual({ ...row[n], crs: undefined }, { ...cases[n][1], crs: undefined }, n);
    for (const n of names) {
      assert.equal((await read(where(n, "=", row[n]))).length, 1, `${n} =`);
      assert.equal((await read(where(n, "!=", row[n]))).length, 0, `${n} !=`);
      assert.equal((await read(where(n, "in", [row[n], cases[n][2]]))).length, 1, `${n} in`);
      assert.equal((await read(where(n, "contains", "1"))).length, /122/.test(JSON.stringify(row[n])) || /1/.test(JSON.stringify(row[n])) ? 1 : 0, `${n} contains`);
      assert.equal((await read({ sortOrder: [{ column: n, direction: "desc" }] })).length, 1, `${n} sorted`);
      const save = (value) => run({ procedure: "update", table: "StudioPlace", updates: [{ row, changes: { [n]: value }, original: { [n]: row[n] } }] });
      assert.equal((await save(cases[n][3])).ok, false, `${n}: a value the database can't read is refused`);
      assert.deepEqual((await read())[0][n], row[n], `${n} is kept`);
      const same = await save(row[n]);
      assert.ok(same.ok, same.error?.message);
    }
    const { sql } = await ok({ procedure: "rows-sql", table: "StudioPlace", rows: [row] });
    await own.query("DELETE FROM studio_place");
    await ok({ procedure: "raw", sql });
    assert.deepEqual((await read())[0], row, "copied as SQL");
    await ok({ procedure: "update", table: "StudioPlace", updates: [{ row, changes: of(2) }] });
    const now = await own.getRepository("StudioPlace").findOneByOrFail({ id: 1 });
    for (const n of names) assert.deepEqual({ ...now[n], crs: undefined }, { ...cases[n][2], crs: undefined }, `${n} as the application reads it`);
    await ok({ procedure: "update", table: "StudioPlace", updates: [{ row, changes: Object.fromEntries(names.map((n) => [n, null])) }] });
    assert.deepEqual((await read())[0], { id: 1, ...Object.fromEntries(names.map((n) => [n, null])) });
  } finally {
    await own.query("DROP TABLE studio_place");
    await own.destroy();
  }
});

test("PostgreSQL: infinite dates and floats are shown, copied, filtered and saved", { skip: DB !== "postgres" }, async () => {
  const Far = new EntitySchema({ name: "StudioFar", tableName: "studio_far", columns: {
    id: { type: Number, primary: true }, at: { type: "timestamp", nullable: true }, tz: { type: "timestamptz", nullable: true },
    day: { type: "date", nullable: true }, f: { type: "float8", nullable: true }, n: { type: "numeric", nullable: true } } });
  const own = await new DataSource({ ...CONNECTIONS.postgres, entities: [Far], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (req) => { const r = await run(req); assert.ok(r.ok, r.error?.message); return JSON.parse(JSON.stringify(r.result, jsonReplacer)); };
    await own.query("DELETE FROM studio_far");
    await own.query("INSERT INTO studio_far VALUES (1, 'infinity', '-infinity', 'infinity', '-infinity', 'NaN'), (2, NULL, NULL, NULL, 'NaN', 1)");
    const page = (filters = []) => ok({ procedure: "query", table: "StudioFar", pageIndex: 0, pageSize: 5, filter: { kind: "FilterGroup", op: "and", filters } });
    const [row] = (await page()).rows;
    assert.deepEqual(row, { id: 1, at: "Infinity", tz: "-Infinity", day: "Infinity", f: "-Infinity", n: "NaN" });
    await ok({ procedure: "insert", table: "StudioFar", rows: [{ ...row, id: 3 }] });
    await ok({ procedure: "update", table: "StudioFar", updates: [{ row: { id: 2 }, changes: { at: row.at, tz: row.tz, day: row.day, f: row.f, n: row.n } }] });
    const stored = await own.query("SELECT DISTINCT at::text, tz::text, day::text, f::text, n::text FROM studio_far");
    assert.deepEqual(stored, [{ at: "infinity", tz: "-infinity", day: "infinity", f: "-Infinity", n: "NaN" }]);
    for (const [column, value] of [["at", "Infinity"], ["day", "infinity"], ["f", "-Infinity"], ["n", "NaN"]]) {
      assert.equal((await page([{ kind: "ColumnFilter", column, operator: "=", value }])).rows.length, 3, column);
    }
    const bad = await run({ procedure: "update", table: "StudioFar", updates: [{ row: { id: 2 }, changes: { at: "NaN" } }] });
    assert.match(bad.error.message, /not a valid date/);
  } finally {
    await own.query("DROP TABLE studio_far");
    await own.destroy();
  }
});

test("query insights record app queries separately from Studio's own", async () => {
  await call({ procedure: "insights", reset: true });
  await ds.getRepository("Book").find({ where: { published: true } });
  await ds.getRepository("Book").find({ where: { published: false } });
  await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 5 });
  const app = await call({ procedure: "insights" });
  const q = app.queries.find((x) => x.tables.includes("book"));
  assert.ok(q, "app query recorded");
  assert.equal(q.count, 2, "same statement shape grouped");
  assert.equal(q.rowsReturned, 30);
  assert.ok(app.queries.every((x) => x.source === "app"));
  const all = await call({ procedure: "insights", includeStudio: true });
  assert.ok(all.queries.some((x) => x.source === "studio"));
  // the totals say how many of them Studio ran, so the UI can tell what the list leaves out
  assert.ok(all.studioQueries >= 2 && all.studioQueries < all.totalQueries, `${all.studioQueries} of ${all.totalQueries}`);
  assert.equal(all.totalQueries - all.studioQueries, app.queries.reduce((n, x) => n + x.count, 0));
  const fresh = await call({ procedure: "insights", reset: true });
  assert.equal(fresh.studioQueries, 0);
});

test("query insights: median and p95 of recent calls, and sort orders", async () => {
  const { QueryInsights } = require("../dist/insights");
  const ins = new QueryInsights();
  // 100 calls of one statement taking 1..100 ms, 3 slow calls of another
  for (let i = 1; i <= 100; i++) ins.record("SELECT * FROM a WHERE id = 1", i, 1, null);
  for (let i = 0; i < 3; i++) ins.record("SELECT * FROM b", 500, 10, i === 0 ? "boom" : null);
  const snap = ins.snapshot();
  const a = snap.queries.find((q) => q.tables.includes("a"));
  assert.equal(a.p50DurationMs, 50);
  assert.equal(a.p95DurationMs, 95);
  assert.equal(a.minDurationMs, 1);
  assert.deepEqual(snap.queries.map((q) => q.tables[0]), ["a", "b"], "total time first by default (5050 ms against 1500)");
  assert.deepEqual(ins.snapshot({ sort: "avg" }).queries.map((q) => q.tables[0]), ["b", "a"]);
  assert.deepEqual(ins.snapshot({ sort: "count" }).queries.map((q) => q.tables[0]), ["a", "b"]);
  assert.deepEqual(ins.snapshot({ sort: "p95" }).queries.map((q) => q.tables[0]), ["b", "a"]);
  assert.deepEqual(ins.snapshot({ sort: "rows" }).queries.map((q) => q.tables[0]), ["a", "b"]);
  assert.deepEqual(ins.snapshot({ sort: "errors" }).queries.map((q) => q.tables[0]), ["b", "a"]);
  // only the most recent 256 calls count toward the percentiles
  for (let i = 0; i < 300; i++) ins.record("SELECT * FROM a WHERE id = 1", 2, 1, null);
  assert.equal(ins.snapshot().queries.find((q) => q.tables.includes("a")).p95DurationMs, 2);
  // through the dispatcher: sort is checked
  await assert.rejects(call({ procedure: "insights", sort: "nope" }), /Unknown sort/);
  const r = await call({ procedure: "insights", sort: "avg", includeStudio: true });
  assert.ok(r.queries.every((q) => typeof q.p95DurationMs === "number"));
});

test("schema-diff reports in sync, then the DDL for an out-of-sync database", async () => {
  const r = await call({ procedure: "schema-diff" });
  // Opened as `type: "mysql"` against MariaDB, TypeORM alone reports `CHANGE … NULL` drift;
  // Studio diffs such servers as MariaDB, so every database must report a clean sync.
  assert.deepEqual(r.up.map((q) => q.query), []);
  assert.equal(r.inSync, true);
  assert.ok(!r.up.some((q) => /pages/.test(q.query)));
  // dropColumn also drops the column's DEFAULT constraint, which SQL Server requires first
  const qr = ds.createQueryRunner();
  try {
    await qr.dropColumn("book", "pages");
  } finally {
    await qr.release();
  }
  const drift = await call({ procedure: "schema-diff" });
  assert.equal(drift.inSync, false);
  assert.ok(drift.up.some((q) => /pages/.test(q.query)));
  await ds.synchronize();
  const m = await call({ procedure: "migrations" });
  assert.equal(m.configured, false);
});

test("unknown procedures are rejected", async () => {
  const r = await (createStudioDispatcher(ds))({ procedure: "ai", prompt: "books" });
  assert.equal(r.ok, false);
  assert.match(r.error.message, /Unknown procedure "ai"/);
  const meta = await call({ procedure: "introspect" });
  assert.equal("ai" in meta.capabilities, false);
});

test("full-table search runs under the dialect's guardrails", async () => {
  const r = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, search: "book 1" });
  assert.equal(r.filteredRowCount, 11); // Book 1, Book 10..19
  assert.equal(r.rows.length, 5);
});

test("every dispatcher on a DataSource shares one insights recorder", async () => {
  const second = createStudioDispatcher(ds);
  await call({ procedure: "insights", reset: true });
  await ds.getRepository("Author").find();
  const viaFirst = await call({ procedure: "insights" });
  const viaSecond = (await second({ procedure: "insights" })).result;
  assert.ok(viaFirst.queries.some((q) => q.tables.includes("author")));
  assert.equal(viaSecond.totalQueries, viaFirst.totalQueries);
});

test("responses carry the SQL each operation ran (Console view)", async () => {
  const d = createStudioDispatcher(ds);
  const r = await d({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 3, filter: g([f("pages", ">", 100)]) });
  assert.equal(r.ok, true);
  assert.ok(r.queries.length >= 2, "select + count");
  assert.ok(r.queries.some((q) => /COUNT\(\*\)/i.test(q.sql)));
  assert.ok(r.queries.every((q) => Array.isArray(q.parameters) && typeof q.durationMs === "number"));
  const bad = await d({ procedure: "raw", sql: "select * from nope" });
  assert.equal(bad.ok, false);
  assert.ok(bad.queries[0].error, "failed statement is logged with its error");
});

test("SQL WHERE filters combine with column filters; single expression only; off in read-only", async () => {
  const esc = (n) => ds.driver.escape(n);
  // (pages was reset by the drift test, so filter on id: ids 1-30, published when id is odd)
  const sqlF = { kind: "SqlFilter", id: "s", sql: `${esc("id")} >= 25`, after: "and" };
  const r = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, filter: g([sqlF, f("published", "=", true)]) });
  assert.deepEqual(r.rows.map((x) => x.id).sort((a, b) => a - b), [25, 27, 29]);
  await assert.rejects(call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, filter: g([{ ...sqlF, sql: "1=1; delete from book" }]) }), /single expression/);
  const ro = createStudioDispatcher(ds, { readOnly: true });
  // every procedure that takes a filter, also with the SQL inside a group
  for (const procedure of ["query", "export", "column-stats"]) {
    for (const filter of [g([sqlF]), g([g([sqlF])])]) {
      const denied = await ro({ procedure, table: "Book", column: "title", pageIndex: 0, pageSize: 5, filter });
      assert.equal(denied.ok, false, `${procedure} ran a SQL filter in read-only mode`);
      assert.match(denied.error.message, /read-only/);
    }
  }
});

test("HTTP: only same-origin JSON requests reach the API; foreign Host headers are refused", async () => {
  const { startStudio } = require("../dist");
  const server = await startStudio(ds, { port: 0, host: "127.0.0.1" });
  const { port } = server.address();
  const http = require("http");
  const req = (opts, body) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api", ...opts }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      });
      r.on("error", reject);
      r.end(body);
    });
  const json = JSON.stringify({ procedure: "count" });
  try {
    const ok = await req({ headers: { "content-type": "application/json" } }, json);
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).ok, true);
    // a cross-site page can send text/plain without a CORS preflight: must be refused
    assert.equal((await req({ headers: { "content-type": "text/plain" } }, json)).status, 415);
    assert.equal((await req({ headers: { "content-type": "application/json", origin: "https://evil.example" } }, json)).status, 403);
    assert.equal((await req({ headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" } }, json)).status, 403);
    assert.equal((await req({ headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } }, json)).status, 200);
    // a proxy that puts its own name in Host: the browser says that the page is Studio's own
    const proxied = (origin, site) => req({ headers: { "content-type": "application/json", origin, ...(site && { "sec-fetch-site": site }) } }, json).then((r) => r.status);
    assert.equal(await proxied("http://localhost:3000", "same-origin"), 200);
    assert.equal(await proxied("http://localhost:3000"), 403, "without the browser's word");
    assert.equal(await proxied("http://localhost:3000", "same-site"), 403);
    assert.equal(await proxied("http://localhost:3000", "none"), 403);
    assert.equal(await proxied("https://evil.example", "same-origin"), 403, "a name that Studio doesn't answer to");
    // DNS rebinding: a foreign hostname resolving to 127.0.0.1
    assert.equal((await req({ headers: { "content-type": "application/json", host: `evil.example:${port}` } }, json)).status, 403);
    assert.equal((await req({ method: "GET", path: "/", headers: { host: `evil.example:${port}` } })).status, 403);
    assert.equal((await req({ method: "GET", path: "/", headers: { host: `localhost:${port}` } })).status, 200);
    // static files never escape the UI folder
    const trav = await req({ method: "GET", path: "/../package.json" });
    assert.ok(!trav.body.includes('"name": "typeorm-studio"'));
    const vendor = await req({ method: "GET", path: "/vendor/codemirror.js" });
    assert.equal(vendor.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("HTTP: large API replies are gzipped when the client accepts it; small ones and other clients get plain JSON", async () => {
  const { startStudio } = require("../dist");
  const zlib = require("zlib");
  const http = require("http");
  const server = await startStudio(ds, { port: 0, host: "127.0.0.1" });
  const { port } = server.address();
  const post = (body, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api", headers: { "content-type": "application/json", ...headers } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ headers: res.headers, raw: Buffer.concat(chunks) }));
      });
      r.on("error", reject);
      r.end(JSON.stringify(body));
    });
  const text = "typeorm studio ".repeat(2000); // 30 000 characters
  const big = { procedure: "raw", sql: `SELECT '${text}' AS s` };
  try {
    const packed = await post(big, { "accept-encoding": "gzip, deflate, br" });
    assert.equal(packed.headers["content-encoding"], "gzip");
    assert.match(packed.headers.vary, /accept-encoding/i);
    assert.ok(packed.raw.length < text.length / 10, `${packed.raw.length} bytes`);
    const r = JSON.parse(zlib.gunzipSync(packed.raw).toString());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(JSON.stringify(r).includes(text), true);
    const plain = await post(big);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(JSON.parse(plain.raw.toString()).ok, true);
    const small = await post({ procedure: "count" }, { "accept-encoding": "gzip" });
    assert.equal(small.headers["content-encoding"], undefined);
    assert.equal(JSON.parse(small.raw.toString()).ok, true);
  } finally {
    server.close();
  }
});

test("lint never sends text that could hold a second statement; SQL filters refuse ';'", async () => {
  const before = await ds.getRepository("Book").count();
  // On Postgres (standard strings) 'a\' ends at the backslash, so a naive split would hide the DELETE.
  const r = await call({ procedure: "sql-lint", sql: "select 'a\\'; delete from book; --'" });
  assert.ok(Array.isArray(r.diagnostics));
  assert.equal(await ds.getRepository("Book").count(), before);
  await assert.rejects(
    call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: g([{ kind: "SqlFilter", id: "x", sql: "1=1; delete from book", after: "and" }]) }),
    /without ';'/,
  );
  await assert.rejects(
    call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: g([{ kind: "SqlFilter", id: "x", sql: "1=1) or (1=1 -- ", after: "and" }]) }),
    /comments/,
  );
  const quoted = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: g([{ kind: "SqlFilter", id: "x", sql: "'a--b' = 'a--b'", after: "and" }]) });
  assert.equal(quoted.filteredRowCount, before, "comment markers inside string literals are fine");
});

test("a page can start at any row, whatever its size", async () => {
  const page = (extra) => call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1000, sortOrder: [{ column: "title", direction: "desc" }], ...extra });
  const ids = (await page()).rows.map((r) => r.id);
  const from = async (extra) => (await page({ pageSize: 2, ...extra })).rows.map((r) => r.id);
  assert.deepEqual(await from({ offset: 1 }), ids.slice(1, 3));
  assert.deepEqual(await from({ offset: 1, joins: ["author.name"] }), ids.slice(1, 3));
  assert.deepEqual(await from({ pageIndex: 1, offset: 0 }), ids.slice(0, 2), "offset wins");
  assert.deepEqual(await from({ pageIndex: 1 }), ids.slice(2, 4));
  for (const offset of [-5, "x", {}, NaN, null]) assert.deepEqual(await from({ offset }), ids.slice(0, 2), String(offset));
  assert.deepEqual(await from({ offset: 1e6 }), []);
});

test("export returns every matching row, across pages, with key tie-breakers and a row limit", async () => {
  // More rows than one query page (1000), all with one of two `published` values, so the sort has ties.
  const N = 2100;
  const rows = Array.from({ length: N }, (_, i) => ({ title: `bulk ${i}`, pages: i, published: i % 2 === 0 }));
  for (let i = 0; i < rows.length; i += 300) await ds.createQueryBuilder().insert().into("Book").values(rows.slice(i, i + 300)).execute();
  try {
    const filter = g([f("title", "starts with", "bulk ")]);
    const r = await call({ procedure: "export", table: "Book", filter, sortOrder: [{ column: "published", direction: "desc" }] });
    assert.equal(r.total, N);
    assert.equal(r.rows.length, N);
    assert.equal(r.truncated, false);
    // pages by offset would skip or repeat rows when others add or delete some in between
    const { queries } = await createStudioDispatcher(ds)({ procedure: "export", table: "Book", filter, sortOrder: [{ column: "published", direction: "desc" }] });
    assert.equal(queries.filter((x) => !/COUNT\(/i.test(x.sql) && /LIKE/i.test(x.sql)).length, 1, "sorted rows come from one query");
    assert.ok(r.columns.includes("title") && r.columns.includes("authorId"));
    assert.equal(new Set(r.rows.map((x) => x.id)).size, N, "no row repeated or skipped between pages");
    assert.equal(r.rows[0].published, true);
    assert.equal(r.rows[N - 1].published, false);
    const firstHalf = r.rows.slice(0, N / 2).map((x) => x.id);
    assert.deepEqual(firstHalf, [...firstHalf].sort((a, b) => a - b), "ties are ordered by primary key");

    // default order pages by key (id > last) instead of offsets; an OR filter stays grouped
    const keyed = await call({ procedure: "export", table: "Book", filter: g([f("title", "starts with", "bulk 1", "or"), f("title", "starts with", "bulk 2")]) });
    const expected = rows.filter((x) => /^bulk [12]/.test(x.title)).length;
    assert.equal(keyed.total, expected);
    assert.equal(keyed.rows.length, expected);
    assert.equal(new Set(keyed.rows.map((x) => x.id)).size, expected, "keyset pages neither repeat nor skip");
    assert.ok(keyed.rows.every((x, i) => i === 0 || x.id > keyed.rows[i - 1].id), "in key order");
    assert.ok(keyed.rows.every((x) => /^bulk [12]/.test(x.title)));

    const limited = await call({ procedure: "export", table: "Book", filter, limit: 5 });
    assert.equal(limited.rows.length, 5);
    assert.equal(limited.total, N);
    assert.equal(limited.truncated, true);

    const searched = await call({ procedure: "export", table: "Book", search: "bulk 209" });
    assert.deepEqual(searched.rows.map((x) => x.title).sort(), ["bulk 209", "bulk 2090", "bulk 2091", "bulk 2092", "bulk 2093", "bulk 2094", "bulk 2095", "bulk 2096", "bulk 2097", "bulk 2098", "bulk 2099"]);
  } finally {
    await ds.createQueryBuilder().delete().from("Book").where("title LIKE :p", { p: "bulk %" }).execute();
  }
});

test("export works in read-only mode, but not with SQL filters, and rejects unknown tables", async () => {
  const ro = createStudioDispatcher(ds, { readOnly: true });
  const ok = await ro({ procedure: "export", table: "Author" });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.rows.length, 2);
  assert.deepEqual(ok.result.rows.map((x) => x.name).sort(), ["Ann", "Bob_%"]);
  const sql = await ro({ procedure: "export", table: "Author", filter: g([{ kind: "SqlFilter", id: "s", sql: "1 = 1", after: "and" }]) });
  assert.equal(sql.ok, false);
  assert.match(sql.error.message, /read-only/);
  await assert.rejects(call({ procedure: "export", table: "Nope" }), /Unknown entity/);
});

test("embedded: the page is found without the slash at the end, and by its token link", async () => {
  const http = require("node:http");
  const { createStudioHandler } = require("../dist");
  const token = "s3cret";
  const studio = createStudioHandler(ds, { token });
  // as Express mounts a handler: url without the mount path, originalUrl with it; or a router that leaves it in
  const server = http.createServer((req, res) => {
    if (req.headers["x-mount"]) {
      req.originalUrl = req.url;
      req.url = req.url.slice(req.headers["x-mount"].length).replace(/^(?!\/)/, "/");
    }
    studio(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const mount of ["/admin/studio", ""]) {
      const get = async (path, cookie) => {
        const r = await fetch(base + path, { redirect: "manual", headers: { ...(mount && { "x-mount": mount }), ...(cookie && { cookie }) } });
        const to = r.headers.get("location");
        return { status: r.status, to: to && new URL(to, base + path).href.slice(base.length), cookie: r.headers.get("set-cookie")?.split(";")[0], page: (await r.text()).includes("app.js") };
      };
      const link = await get(`/admin/studio?token=${token}&x=1`);
      assert.deepEqual([link.status, link.to], [303, "/admin/studio/?x=1"]);
      assert.equal((await get(`/admin/studio/?token=${token}`)).to, "/admin/studio/");
      assert.equal((await get(`/admin/studio/index.html?token=${token}`)).to, "/admin/studio/index.html");
      const bare = await get("/admin/studio?x=1", link.cookie);
      assert.deepEqual([bare.status, bare.to], [302, "/admin/studio/?x=1"]);
      for (const p of ["/admin/studio/", "/admin/studio/index.html"]) {
        const page = await get(p, link.cookie);
        assert.deepEqual([page.status, page.page], [200, true], p);
      }
      assert.equal((await get("/admin/studio/theme.js")).status, 200);
      assert.equal((await get("/admin/studio")).status, 401, "still locked without the token");
    }
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("the handler also answers when the app has read the request's body already", async () => {
  const http = require("node:http");
  const { createStudioHandler } = require("../dist");
  const handler = createStudioHandler(ds, { authenticated: true });
  // what the app's body parser leaves in req.body: express.json(), express.text(), express.raw(), or nothing
  const parsers = { json: (b) => JSON.parse(b), text: (b) => String(b), raw: (b) => b, none: () => undefined, unread: null };
  const server = http.createServer(async (req, res) => {
    const parse = parsers[req.headers["x-parser"]];
    if (parse) {
      const parts = [];
      for await (const c of req) parts.push(c);
      req.body = parse(Buffer.concat(parts));
    }
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const ask = async (parser, body, type = "application/json") => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api`, { method: "POST", headers: { "content-type": type, "x-parser": parser }, body, signal: AbortSignal.timeout(5000) });
      return { status: r.status, ...(await r.json()) };
    };
    const good = JSON.stringify({ procedure: "table-structure", table: ds.entityMetadatas.find((m) => m.tableType === "regular").name });
    for (const p of ["json", "text", "raw", "unread"]) {
      const r = await ask(p, good);
      assert.ok(r.ok, `${p}: ${r.error?.message}`);
      assert.ok(r.result.primaryKey, p);
      assert.equal((await ask(p, good, "text/plain")).status, 415, `${p}: still only JSON requests`);
    }
    const none = await ask("none", good);
    assert.equal(none.ok, false);
    assert.match(none.error.message, /read this request before Studio/);
    assert.match((await ask("json", "[1]")).error.message, /must be a JSON object/);
    assert.equal((await ask("text", "{oops")).error.name, "BadRequest");
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("HTTP security: Host allowlist by default (DNS rebinding), page headers, 413, read-only insights", async () => {
  const http = require("http");
  const { createStudioHandler, startStudio } = require("../dist");
  const { hostAllowed } = require("../dist/server");
  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(s)); });
  const send = (port, { method = "POST", path = "/api", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on("error", reject);
      r.end(body);
    });
  const api = (host, body = JSON.stringify({ procedure: "count" })) => ({ headers: { "content-type": "application/json", host, origin: `http://${host}` }, body });

  // the rule itself
  for (const h of ["localhost:5555", "studio.localhost", "127.0.0.1:1", "[::1]:5555", "192.168.1.20", "[fe80::1]", "127.1", "0x7f.0.0.1", "[::ffff:127.0.0.1]"]) assert.equal(hostAllowed(h, []), true, h);
  for (const h of ["evil.example", "localhost.evil.example", "127.0.0.1.nip.io", "1.2.3.999", "1.2.3.4.5", "a.1", "", undefined]) assert.equal(hostAllowed(h, []), false, String(h));
  assert.equal(hostAllowed("admin.example.com", ["admin.example.com"]), true);
  assert.equal(hostAllowed("a.example.com", [".example.com"]), true);
  assert.equal(hostAllowed("example.com", [".example.com"]), true);
  assert.equal(hostAllowed("badexample.com", [".example.com"]), false);

  // an embedded handler with no token, not read-only and not marked authenticated warns, once per process;
  // startStudio (a server you start yourself) and protected handlers stay quiet
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  let embedded, ro, named, open, cli;
  try {
    createStudioHandler(ds, { token: "t" });
    createStudioHandler(ds, { authenticated: true });
    ro = await listen(createStudioHandler(ds, { readOnly: true }));
    cli = await startStudio(ds, { port: 0, host: "0.0.0.0" });
    assert.deepEqual(warnings, []);
    // embedded with default options: a rebound domain can no longer reach the API or the page
    embedded = await listen(createStudioHandler(ds));
    named = await listen(createStudioHandler(ds, { allowedHosts: ["admin.example.com"] }));
    open = await listen(createStudioHandler(ds, { allowedHosts: "all" }));
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no access token.*run any SQL/);
  const port = (s) => s.address().port;
  try {
    const rebound = await send(port(embedded), api(`evil.example:${port(embedded)}`, JSON.stringify({ procedure: "raw", sql: "select 1" })));
    assert.equal(rebound.status, 403);
    assert.match(JSON.parse(rebound.body).error.message, /allowedHosts/);
    assert.equal((await send(port(embedded), { method: "GET", path: "/", headers: { host: "evil.example" } })).status, 403);
    assert.equal((await send(port(embedded), api(`localhost:${port(embedded)}`))).status, 200);
    assert.equal((await send(port(embedded), api(`127.0.0.1:${port(embedded)}`))).status, 200);
    assert.equal((await send(port(named), api("admin.example.com"))).status, 200);
    assert.equal((await send(port(named), api("other.example.com"))).status, 403);
    assert.equal((await send(port(open), api("anything.example"))).status, 200);
    // the CLI on 0.0.0.0 was open to rebinding too
    assert.equal((await send(port(cli), api(`evil.example:${port(cli)}`))).status, 403);
    assert.equal((await send(port(cli), api(`127.0.0.1:${port(cli)}`))).status, 200);

    // the page can't be framed by other sites, and only loads Studio's own scripts
    const page = await send(port(embedded), { method: "GET", path: "/", headers: { host: "localhost" } });
    assert.equal(page.status, 200);
    assert.equal(page.headers["x-frame-options"], "SAMEORIGIN");
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'self'/);
    // and the page's one inline script, by its hash: nothing else that got into the page runs
    const inline = [...require("fs").readFileSync(`${__dirname}/../ui/index.html`, "utf8").replace(/\r\n/g, "\n").matchAll(/<script>([^]*?)<\/script>/g)];
    assert.equal(inline.length, 1);
    const hash = require("crypto").createHash("sha256").update(inline[0][1]).digest("base64");
    assert.equal(/script-src ([^;]*)/.exec(page.headers["content-security-policy"])[1], `'self' 'sha256-${hash}'`);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    const apiRes = await send(port(embedded), api("localhost"));
    assert.equal(apiRes.headers["x-content-type-options"], "nosniff");

    // an oversized body gets a clear 413 instead of a dropped connection
    const big = await send(port(embedded), api("localhost", JSON.stringify({ procedure: "count", pad: "x".repeat(11 * 1024 * 1024) })));
    assert.equal(big.status, 413);
    assert.match(JSON.parse(big.body).error.message, /larger than 10 MiB/);

    // read-only can look at query insights but not wipe them
    const reset = JSON.parse((await send(port(ro), api("localhost", JSON.stringify({ procedure: "insights", reset: true })))).body);
    assert.equal(reset.ok, false);
    assert.match(reset.error.message, /read-only/);
    assert.equal(JSON.parse((await send(port(ro), api("localhost", JSON.stringify({ procedure: "insights" })))).body).ok, true);
  } finally {
    for (const s of [embedded, ro, named, open, cli]) s?.close();
  }
});

test("HTTP security: access token", async () => {
  const http = require("http");
  const { createStudioHandler, createStudioToken } = require("../dist");
  const token = createStudioToken();
  assert.ok(token.length >= 32);
  assert.notEqual(token, createStudioToken());
  const server = await new Promise((resolve) => { const s = http.createServer(createStudioHandler(ds, { token })).listen(0, "127.0.0.1", () => resolve(s)); });
  const port = server.address().port;
  const send = ({ method = "POST", path = "/api", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      r.on("error", reject);
      r.end(body);
    });
  const api = (headers = {}) => send({ headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ procedure: "raw", sql: "select 1" }) });
  try {
    // no token, or a wrong one: no API, no page
    const none = await api();
    assert.equal(none.status, 401);
    assert.equal(JSON.parse(none.body).error.name, "Unauthorized");
    assert.equal((await api({ "x-studio-token": token.slice(1) + "x" })).status, 401);
    assert.equal((await send({ method: "GET", path: "/" })).status, 401);
    assert.equal((await send({ method: "GET", path: "/?token=wrong" })).status, 401);
    // static assets are not secret
    assert.equal((await send({ method: "GET", path: "/styles.css" })).status, 200);

    // the header works for API clients
    assert.equal(JSON.parse((await api({ "x-studio-token": token })).body).ok, true);

    // the printed link sets an HttpOnly cookie and drops the token from the address bar
    const open = await send({ method: "GET", path: `/?token=${token}&x=1` });
    assert.equal(open.status, 303);
    assert.equal(open.headers.location, "./?x=1");
    const cookie = open.headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const pair = cookie.split(";")[0];
    assert.equal((await send({ method: "GET", path: "/", headers: { cookie: pair } })).status, 200);
    assert.equal(JSON.parse((await api({ cookie: `other=1; ${pair}` })).body).ok, true);
    assert.equal((await api({ cookie: pair.replace(/=.*/, "=nope") })).status, 401);
    // a broken %-escape in the cookie is a wrong token, not a 500
    assert.equal((await api({ cookie: pair.replace(/=.*/, "=%E0%A4%A") })).status, 401);
    assert.equal((await send({ method: "GET", path: "/", headers: { cookie: pair.replace(/=.*/, "=%zz") } })).status, 401);
  } finally {
    server.close();
  }
});

test("joined columns: LEFT JOIN through to-one relations, with filter, sort, search and export", async () => {
  const q = (req) => call({ procedure: "query", pageIndex: 0, pageSize: 50, ...req });
  // many-to-one, and a second hop: every book stays, books by Bob have no agency (NULL)
  const r = await q({ table: "Book", joins: ["author.name", "author.agency.name"] });
  assert.equal(r.filteredRowCount, 30);
  assert.deepEqual(r.rows[0], { ...r.rows[0], "author.name": "Ann", "author.agency.name": "Acme" });
  assert.equal(r.rows[1]["author.name"], "Bob_%");
  assert.equal(r.rows[1]["author.agency.name"], null);
  assert.match(r.sql, /LEFT JOIN/);

  // filter and sort by a joined column (joined on demand, even when it isn't shown), and a book without an author
  const lone = await ds.getRepository("Book").save({ title: "Anonymous", author: null });
  try {
    const all = await q({ table: "Book", joins: ["author.name"] });
    assert.equal(all.filteredRowCount, 31, "LEFT JOIN keeps rows without a related row");
    assert.equal(all.rows.find((x) => x.title === "Anonymous")["author.name"], null);
    const ann = await q({ table: "Book", filter: g([f("author.agency.name", "=", "Acme")]) });
    assert.equal(ann.filteredRowCount, 15);
    const none = await q({ table: "Book", filter: g([f("author.name", "is null")]), joins: ["author.name"] });
    assert.deepEqual(none.rows.map((x) => x.title), ["Anonymous"]);
    const sorted = await q({ table: "Book", joins: ["author.name"], sortOrder: [{ column: "author.name", direction: "desc" }, { column: "id", direction: "asc" }], filter: g([f("author.name", "is not null")]) });
    assert.equal(sorted.rows[0]["author.name"], "Bob_%");
    assert.equal(sorted.rows.at(-1)["author.name"], "Ann");
    // search covers the joined columns on screen
    const s = await q({ table: "Book", joins: ["author.agency.name"], search: "acme" });
    assert.equal(s.filteredRowCount, 15);
  } finally {
    await ds.getRepository("Book").delete(lone.id);
  }

  // one-to-one from the owning side and from the inverse side
  const p = await q({ table: "Passport", joins: ["author.name"] });
  assert.equal(p.rows[0]["author.name"], "Ann");
  const a = await q({ table: "Author", joins: ["passport.number"], sortOrder: [{ column: "id", direction: "asc" }] });
  assert.deepEqual(a.rows.map((x) => x["passport.number"]), ["P-1", null]);

  // values are typed by the related column (numbers stay numbers)
  const typed = await q({ table: "Passport", joins: ["author.id"] });
  assert.equal(typeof typed.rows[0]["author.id"], "number");

  // export carries the joined columns
  const e = await call({ procedure: "export", table: "Book", joins: ["author.name"], filter: g([f("author.name", "=", "Bob_%")]) });
  assert.equal(e.rows.length, 15);
  assert.ok(e.columns.includes("author.name"));
  assert.ok(e.rows.every((x) => x["author.name"] === "Bob_%"));
});

test("sorting by a column with repeated values pages without repeats or gaps (key tie-breaker)", async () => {
  const ids = [];
  for (let p = 0; p < 6; p++) {
    const r = await call({ procedure: "query", table: "Book", pageIndex: p, pageSize: 5, sortOrder: [{ column: "published", direction: "asc" }], joins: ["author.name"] });
    ids.push(...r.rows.map((x) => x.id));
  }
  assert.equal(new Set(ids).size, 30);
  const falses = ids.slice(0, 15);
  assert.deepEqual(falses, [...falses].sort((a, b) => a - b), "ties in key order");
});

test("count: false skips the row count (paging reuses a known total)", async () => {
  const r = await call({ procedure: "query", table: "Book", pageIndex: 1, pageSize: 5, count: false });
  assert.equal(r.filteredRowCount, -1);
  assert.equal(r.rows.length, 5);
  const c = await call({ procedure: "query", table: "Book", pageIndex: 1, pageSize: 5, joins: ["author.name"], filter: g([f("author.name", "=", "Ann")]) });
  assert.equal(c.filteredRowCount, 15, "a filter on a joined column still joins in the count");
});

test("joined columns refuse to-many relations, unknown names, SQL in names and long paths", async () => {
  const q = (req) => call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, ...req });
  await assert.rejects(call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 5, joins: ["books.title"] }), /Only to-one relations/);
  await assert.rejects(q({ joins: ["author.nope"] }), /Unknown column "nope"/);
  await assert.rejects(q({ joins: ["writer.name"] }), /Unknown relation "writer"/);
  await assert.rejects(q({ joins: ['author.name" FROM x; --'] }), /Unknown column/);
  await assert.rejects(q({ sortOrder: [{ column: "author.name;drop", direction: "asc" }] }), /Unknown column/);
  await assert.rejects(q({ joins: ["title"] }), /not a related column/);
  await assert.rejects(q({ joins: ["author.agency.x.y.name"] }), /more than 3 relations/);
  await assert.rejects(q({ joins: Array.from({ length: 30 }, (_, i) => `author.c${i}`) }), /At most 24/);
});

test("raw runs a script statement by statement, with every result, and ends what it leaves open", async () => {
  const raw = (sql) => call({ procedure: "raw", sql });
  const values = (r) => r.results.map((x) => x.rows.map((row) => Object.values(row).map(String)));

  const two = await raw("SELECT 1 AS a; SELECT 2 AS b");
  assert.deepEqual(values(two), [[["1"]], [["2"]]]);
  assert.deepEqual(two.rows.map((r) => Number(Object.values(r)[0])), [2], "rows are the last statement's");
  assert.equal(two.error, null);
  if (DB !== "mssql") {
    assert.deepEqual(two.results.map((r) => r.statement), ["SELECT 1 AS a", "SELECT 2 AS b"]);
    assert.equal("SELECT 1 AS a; SELECT 2 AS b".slice(two.results[1].from, two.results[1].to).trim(), "SELECT 2 AS b");
  }
  assert.deepEqual(values(await raw("SELECT ';' AS x; -- a comment; still one\nSELECT 'it''s' AS y; -- done")), [[[";"]], [["it's"]]], "quotes and comments");
  assert.equal((await raw("SELECT 1 AS a;")).results.length, 1, "a trailing semicolon");
  if (DB !== "mssql") {
    const counted = await raw("INSERT INTO book (title, pages, published) VALUES ('c1', 1, false), ('c2', 2, false); DELETE FROM book WHERE title IN ('c1', 'c2')");
    assert.deepEqual(counted.results.map((r) => r.rowCount), [2, 2], "rows an INSERT and a DELETE changed");
  }

  // one connection: session state carries over
  const state = {
    postgres: "CREATE TEMP TABLE tmp_x (i int); INSERT INTO tmp_x VALUES (7); SELECT i FROM tmp_x",
    sqlite: "CREATE TEMP TABLE tmp_x (i int); INSERT INTO tmp_x VALUES (7); SELECT i FROM tmp_x",
    mssql: "DECLARE @v int = 7; SELECT @v AS i",
  }[DB] || "SET @v = 7; SELECT @v AS i";
  assert.deepEqual(values(await raw(state)).pop(), [["7"]]);
  if (DB === "sqlite") await raw("DROP TABLE tmp_x"); // elsewhere it ended with the script's session

  if (DB !== "mssql") {
    // a failed statement stops the script, with what ran before it
    const failed = await raw("SELECT 1 AS a; SELECT nope FROM book; SELECT 3 AS c");
    assert.equal(failed.results.length, 2);
    assert.match(failed.error, /nope/);
    assert.equal(failed.results[1].error, failed.error);
    // a single statement still throws
    await assert.rejects(raw("SELECT nope FROM book"), /nope/);

    // what a script leaves open is rolled back, so the pooled connection comes back clean
    const pages = async () => Number((await ds.query("SELECT pages FROM book WHERE id = 1"))[0].pages);
    const before = await pages();
    const begin = DB === "mysql" || DB === "mariadb" ? "START TRANSACTION" : "BEGIN";
    const open = await raw(`${begin}; UPDATE book SET pages = pages + 50 WHERE id = 1`);
    assert.match(open.note, /rolled it back/);
    assert.equal(await pages(), before);
    const broken = await raw(`${begin}; UPDATE book SET pages = pages + 50 WHERE id = 1; SELECT nope FROM book`);
    assert.match(broken.error, /nope/);
    assert.equal(await pages(), before, "a failure inside a transaction is rolled back too");
    const committed = await raw(`${begin}; UPDATE book SET pages = pages + 50 WHERE id = 1; COMMIT`);
    assert.equal(committed.note, null);
    assert.equal(await pages(), before + 50);
    await raw("UPDATE book SET pages = pages - 50 WHERE id = 1");
    if (DB === "postgres") {
      // a lone BEGIN used to go back to the pool still open
      assert.match((await raw("BEGIN")).note, /rolled it back/);
      const fresh = await ds.query("SELECT now() = statement_timestamp() AS ok");
      assert.equal(fresh[0].ok, true);
    }
  } else {
    const r = await raw("SELECT 1 AS a; UPDATE book SET pages = pages WHERE id IN (1, 2); SELECT 3 AS c");
    assert.deepEqual(values(r), [[["1"]], [["3"]]], "every result set of the batch");
  }
});

test("sql-explain: a plan per statement, without running them; analyze rolls back", async () => {
  const explain = (sql, analyze) => call({ procedure: "sql-explain", sql, analyze });
  const caps = (await call({ procedure: "introspect" })).capabilities;
  assert.equal(caps.sqlExplain, true);
  assert.equal(caps.sqlExplainAnalyze, ["postgres", "mysql", "mariadb"].includes(DB));

  const pages = async () => Number((await ds.query("SELECT pages FROM book WHERE id = 1"))[0].pages);
  const before = await pages();
  const sql = "SELECT * FROM book WHERE id = 1;\n  UPDATE book SET pages = pages + 100 WHERE id = 1;\nCREATE TABLE never_made (id int);";
  const { plans } = await explain(sql);
  assert.equal(plans.length, 3);
  const [select, update, create] = plans;
  assert.equal(select.statement, "SELECT * FROM book WHERE id = 1");
  assert.equal(sql.slice(update.from, update.to).trim(), "UPDATE book SET pages = pages + 100 WHERE id = 1", "offsets point at the statement");
  for (const p of [select, update]) {
    assert.equal(p.error, null, p.error);
    if (DB === "mariadb" || (DB === "mysql" && p === update)) assert.ok(p.rows.length && "select_type" in p.rows[0], JSON.stringify(p.rows));
    else assert.match(p.text, /\w/, "a text plan");
  }
  if (DB === "postgres") assert.match(select.text, /Index Scan|Seq Scan/);
  if (DB === "sqlite") assert.match(select.text, /SEARCH|SCAN/);
  if (DB === "mssql") assert.match(select.text, /Clustered Index|Table Scan/);
  assert.match(create.error, /Only SELECT, INSERT, UPDATE and DELETE/);
  assert.equal(await pages(), before, "explaining an UPDATE doesn't run it");
  const tables = await call({ procedure: "raw", sql: DB === "sqlite" ? "SELECT name FROM sqlite_master WHERE name = 'never_made'" : "SELECT table_name FROM information_schema.tables WHERE table_name = 'never_made'" });
  assert.equal(tables.rows.length, 0, "nor the CREATE");

  const broken = (await explain("SELECT nope FROM book")).plans[0];
  assert.match(broken.error, /nope/);
  assert.match((await explain("SELECT ';' AS x")).plans[0].error, /semicolon/);
  await assert.rejects(explain("   "), /Write a statement/);
  await assert.rejects(explain(Array.from({ length: 21 }, () => "SELECT 1").join(";")), /at most 20/);

  if (caps.sqlExplainAnalyze) {
    const analyzed = (await explain("UPDATE book SET pages = pages + 100 WHERE id = 1", true)).plans[0];
    assert.equal(analyzed.error, null, analyzed.error);
    if (DB === "postgres") assert.match(analyzed.text, /actual time/);
    if (DB === "mysql") {
      assert.ok(analyzed.rows.length && /analyzes only SELECT/.test(analyzed.note), "a single-table UPDATE gets the estimated table");
      assert.match((await explain("SELECT * FROM book WHERE pages > 0", true)).plans[0].text, /actual time/);
    }
    if (DB === "mariadb") assert.ok("r_rows" in analyzed.rows[0], JSON.stringify(analyzed.rows));
    assert.equal(await pages(), before, "analyze rolls the UPDATE back");
  } else {
    await assert.rejects(explain("SELECT 1", true), /can't analyze/);
  }
  const ro = createStudioDispatcher(ds, { readOnly: true });
  assert.match((await ro({ procedure: "sql-explain", sql: "SELECT 1" })).error.message, /read-only/);
});

test("update refuses to save over a change made since the row was loaded, unless asked to overwrite", async () => {
  // rows as the browser has them: the JSON of a query reply
  const load = async () => JSON.parse(JSON.stringify((await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, sortOrder: [{ column: "id", direction: "asc" }] })).rows));
  const [first, second] = await load();
  const original = (row, changes) => Object.fromEntries(Object.keys(changes).map((k) => [k, row[k] ?? null]));
  const edit = (row, changes) => ({ row: { id: row.id }, changes, original: original(row, changes) });

  // the values as loaded match, dates and booleans included: no false conflict
  const stamp = new Date("2026-01-02T03:04:05Z").toISOString();
  await call({ procedure: "update", table: "Book", updates: [edit(first, { pages: first.pages + 1, published: !first.published, created: stamp })] });
  const [saved] = await load();
  assert.equal(saved.pages, first.pages + 1);
  assert.equal(new Date(saved.created).toISOString(), stamp);

  // someone else changes the title; a save based on the old title is refused, and nothing in it is saved
  await ds.query(`UPDATE book SET title = 'changed elsewhere' WHERE id = ${saved.id}`);
  const stale = { ...saved, title: first.title };
  const err = await call({ procedure: "update", table: "Book", updates: [edit(second, { pages: 999 }), edit(stale, { title: "mine" })] }).then(() => null, (e) => e);
  assert.ok(err, "refused");
  assert.equal(err.name, "EditConflict");
  assert.match(err.message, new RegExp(`id ${saved.id} \\(title\\)`));
  const [afterFirst, afterSecond] = await load();
  assert.equal(afterFirst.title, "changed elsewhere");
  assert.equal(afterSecond.pages, second.pages, "the other row in the same save is not saved either");

  // a change to another column of the row is no conflict
  await call({ procedure: "update", table: "Book", updates: [edit(stale, { pages: 5 })] });
  // without `original` the save overwrites, as before
  await call({ procedure: "update", table: "Book", updates: [{ row: { id: saved.id }, changes: { title: first.title, pages: first.pages, published: first.published } }] });
  assert.equal((await load())[0].title, first.title);
});

test("raw UPDATE reports the affected rows, and RETURNING its rows", { skip: DB === "mssql" || DB === "sqlite" }, async () => {
  const r = await call({ procedure: "raw", sql: `UPDATE book SET pages = pages + 1 WHERE id IN (1, 2, 3)${DB === "postgres" ? " RETURNING id" : ""}` });
  assert.equal(r.rowCount, 3);
  assert.equal(r.rows.length, DB === "postgres" ? 3 : 0);
  await call({ procedure: "raw", sql: "UPDATE book SET pages = pages - 1 WHERE id IN (1, 2, 3)" });
});

/* ---------- database objects ---------- */

test("sql-lint leaves the bodies of procedures and triggers alone", async () => {
  const body = "CREATE TRIGGER t AFTER UPDATE ON book BEGIN SELECT NEW.pages; UPDATE book SET pages = NEW.pages; SELECT 1; END";
  if (DB !== "postgres") assert.deepEqual((await call({ procedure: "sql-lint", sql: body })).diagnostics, []);
  // the words alone, in a comment or a string, don't turn checking off
  const r = await call({ procedure: "sql-lint", sql: "SELECT 'create function' FROM no_such_table -- create trigger" });
  assert.equal(r.diagnostics.length, 1);
});

// Names and bodies per database. `drop` also runs first: a failed run leaves them behind, and dropSchema keeps routines.
const OBJECTS = {
  sqlite: {
    create: [
      `CREATE VIEW "odd ""view" AS SELECT id, title FROM book WHERE pages > 100`,
      `CREATE TRIGGER book_touch AFTER UPDATE ON book BEGIN UPDATE book SET pages = pages WHERE id = 0; END`,
    ],
    drop: [`DROP TRIGGER IF EXISTS book_touch`, `DROP VIEW IF EXISTS "odd ""view"`],
    view: 'odd "view',
    types: ["view", "trigger"],
  },
  postgres: {
    create: [
      `CREATE VIEW "odd ""view" AS SELECT id, title FROM book WHERE pages > 100`,
      `CREATE MATERIALIZED VIEW book_totals AS SELECT count(*) AS n FROM book`,
      `CREATE FUNCTION add_pages(a integer, b integer DEFAULT 2) RETURNS integer LANGUAGE sql AS $$ SELECT a + b $$`,
      `CREATE FUNCTION add_pages(a text) RETURNS text LANGUAGE sql AS $$ SELECT a $$`,
      `CREATE AGGREGATE sum_pages(integer) (SFUNC = int4pl, STYPE = integer)`,
      `CREATE PROCEDURE close_book(book_id integer, INOUT done boolean) LANGUAGE plpgsql AS $$ BEGIN done := true; END $$`,
      `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
      `CREATE TRIGGER book_touch BEFORE UPDATE ON book FOR EACH ROW EXECUTE FUNCTION touch()`,
      `CREATE SEQUENCE ticket START 5`,
      `CREATE TYPE mood AS ENUM ('ok', 'it''s')`,
      `CREATE DOMAIN positive AS integer NOT NULL CHECK (VALUE > 0)`,
      `CREATE TYPE pair AS (a integer, b text)`,
      `CREATE EXTENSION IF NOT EXISTS pgcrypto`,
    ],
    drop: [
      `DROP TRIGGER IF EXISTS book_touch ON book`, `DROP FUNCTION IF EXISTS touch()`, `DROP PROCEDURE IF EXISTS close_book`,
      `DROP AGGREGATE IF EXISTS sum_pages(integer)`, `DROP FUNCTION IF EXISTS add_pages(integer, integer)`, `DROP FUNCTION IF EXISTS add_pages(text)`,
      `DROP MATERIALIZED VIEW IF EXISTS book_totals`, `DROP VIEW IF EXISTS "odd ""view"`, `DROP SEQUENCE IF EXISTS ticket`,
      `DROP TYPE IF EXISTS mood`, `DROP DOMAIN IF EXISTS positive`, `DROP TYPE IF EXISTS pair`, `DROP EXTENSION IF EXISTS pgcrypto`,
    ],
    view: 'odd "view',
    types: ["view", "materialized-view", "procedure", "function", "trigger", "sequence", "type", "extension"],
  },
  mysql: {
    create: [
      "CREATE VIEW `odd ``view` AS SELECT id, title FROM book WHERE pages > 100",
      "CREATE FUNCTION add_pages(a INT, b INT) RETURNS INT DETERMINISTIC RETURN a + b",
      "CREATE PROCEDURE close_book(IN book_id INT, OUT done INT) BEGIN UPDATE book SET pages = pages WHERE id = book_id; SET done = 1; END",
      "CREATE TRIGGER book_touch BEFORE UPDATE ON book FOR EACH ROW SET NEW.pages = NEW.pages",
      "CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM book WHERE id = 0",
    ],
    drop: [
      "DROP EVENT IF EXISTS nightly", "DROP TRIGGER IF EXISTS book_touch", "DROP PROCEDURE IF EXISTS close_book",
      "DROP FUNCTION IF EXISTS add_pages", "DROP VIEW IF EXISTS `odd ``view`",
    ],
    view: "odd `view",
    types: ["view", "procedure", "function", "trigger", "event"],
  },
  mssql: {
    create: [
      "CREATE VIEW [odd ]]view] AS SELECT id, title FROM book WHERE pages > 100",
      "CREATE FUNCTION add_pages(@a int, @b int) RETURNS decimal(10,2) AS BEGIN RETURN @a + @b END",
      "CREATE FUNCTION long_books() RETURNS TABLE AS RETURN (SELECT id FROM book WHERE pages > 100)",
      "CREATE PROCEDURE close_book @book_id int, @done nvarchar(20) OUTPUT AS BEGIN UPDATE book SET pages = pages WHERE id = @book_id; SET @done = 'yes'; END",
      "CREATE PROCEDURE secret_proc WITH ENCRYPTION AS SELECT 1 AS one",
      "CREATE TRIGGER book_touch ON book AFTER UPDATE AS BEGIN SET NOCOUNT ON; END",
      "CREATE TRIGGER ddl_watch ON DATABASE FOR DROP_TABLE AS BEGIN SET NOCOUNT ON; END",
      "CREATE SEQUENCE ticket AS bigint START WITH 5",
      "CREATE TYPE short_code FROM varchar(12) NOT NULL",
      "CREATE TYPE id_list AS TABLE (id int NOT NULL, label nvarchar(30) NULL)",
      "CREATE SYNONYM tome FOR dbo.book",
    ],
    drop: [
      "DROP TRIGGER IF EXISTS ddl_watch ON DATABASE", "DROP TRIGGER IF EXISTS book_touch", "DROP PROCEDURE IF EXISTS secret_proc", "DROP PROCEDURE IF EXISTS close_book",
      "DROP FUNCTION IF EXISTS long_books", "DROP FUNCTION IF EXISTS add_pages", "DROP VIEW IF EXISTS [odd ]]view]", "DROP SEQUENCE IF EXISTS ticket",
      "DROP TYPE IF EXISTS short_code", "DROP TYPE IF EXISTS id_list", "DROP SYNONYM IF EXISTS tome",
    ],
    view: "odd ]view",
    types: ["view", "procedure", "function", "trigger", "sequence", "type", "synonym", "assembly"],
  },
};
OBJECTS.mariadb = {
  ...OBJECTS.mysql,
  create: [...OBJECTS.mysql.create, "CREATE SEQUENCE ticket START WITH 5"],
  drop: [...OBJECTS.mysql.drop, "DROP SEQUENCE IF EXISTS ticket"],
  types: [...OBJECTS.mysql.types, "sequence"],
};

test("database objects", async (t) => {
  const spec = OBJECTS[DB];
  for (const sql of spec.drop) await ds.query(sql);
  try {
    for (const sql of spec.create) await ds.query(sql);
    const list = await call({ procedure: "db-objects" });
    const find = (type, name, signature) => list.objects.find((o) => o.type === type && o.name === name && (!signature || o.signature === signature));
    const open = (type, name, signature) => {
      const o = find(type, name, signature);
      assert.ok(o, `${type} ${name} is listed`);
      return call({ procedure: "db-object", type, id: o.id });
    };
    const prop = (d, label) => d.properties.find((p) => p.label === label)?.value;

    await t.test("lists every type the database has", () => {
      assert.deepEqual(list.types, spec.types);
      assert.deepEqual(list.errors, []);
      assert.equal(list.truncated, false);
      for (const type of spec.types) if (type !== "assembly") assert.ok(list.objects.some((o) => o.type === type), `has a ${type}`);
    });

    await t.test("views with odd names, and triggers with their table", async () => {
      const view = await open("view", spec.view);
      assert.match(view.definition, /create[\s\S]*view[\s\S]*pages[\s\S]*100/i);
      const trigger = await open("trigger", "book_touch");
      assert.equal(trigger.parent, "book");
      assert.match(trigger.definition, /create[\s\S]*trigger[\s\S]*book_touch/i);
    });

    await t.test("procedures and functions with parameters", { skip: DB === "sqlite" }, async () => {
      const proc = await open("procedure", "close_book");
      assert.match(proc.definition, /close_book/);
      assert.equal(proc.returns, null);
      const strip = (n) => n.replace("@", "");
      const done = { postgres: ["boolean", "inout"], mssql: ["nvarchar(20)", "inout"] }[DB] || ["int", "out"];
      // MySQL before 8.0.19 and MariaDB add a display width: int(11)
      assert.deepEqual(proc.parameters.map((p) => [strip(p.name), p.type.replace(/^int\(\d+\)/, "int"), p.mode]), [
        ["book_id", DB === "postgres" ? "integer" : "int", "in"],
        ["done", ...done],
      ]);
      const fn = await open("function", "add_pages", DB === "postgres" ? "(a integer, b integer)" : undefined);
      assert.match(fn.definition, /a \+ @?`?b/);
      assert.equal(fn.parameters.length, 2);
      assert.match(fn.returns, DB === "mssql" ? /^decimal\(10,2\)$/ : /^int/);
    });

    await t.test("call statements run, and show the result", { skip: DB === "sqlite" }, async () => {
      for (const o of list.objects.filter((x) => x.type === "procedure" || x.type === "function")) {
        const { callSql } = await call({ procedure: "db-object", type: o.type, id: o.id });
        if (o.name === "sum_pages" || o.name === "touch") assert.equal(callSql, null, o.name);
        else await call({ procedure: "raw", sql: callSql });
      }
      assert.equal((await open("view", spec.view)).callSql, null);
      const fn = await open("function", "add_pages", DB === "postgres" ? "(a integer, b integer)" : undefined);
      const sum = await call({ procedure: "raw", sql: fn.callSql.replace(/NULL/g, "3") });
      assert.equal(Number(Object.values(sum.rows[0])[0]), 6);
      if (DB === "postgres" || DB === "mssql") {
        const closed = await call({ procedure: "raw", sql: (await open("procedure", "close_book")).callSql });
        assert.deepEqual(closed.rows, [{ done: DB === "postgres" ? true : "yes" }]);
      }
    });

    await t.test("MySQL and MariaDB: CALL returns every result set", { skip: DB !== "mysql" && DB !== "mariadb" }, async () => {
      await ds.query("DROP PROCEDURE IF EXISTS two_books");
      await ds.query("CREATE PROCEDURE two_books() BEGIN SELECT id FROM book ORDER BY id LIMIT 2; SELECT 1 AS other; END");
      try {
        const r = await call({ procedure: "raw", sql: "CALL two_books()" });
        assert.deepEqual(r.results.map((x) => [x.columns, x.rows.map((row) => Object.values(row).map(Number))]), [[["id"], [[1], [2]]], [["other"], [[1]]]]);
      } finally {
        await ds.query("DROP PROCEDURE two_books");
      }
    });

    await t.test("PostgreSQL: overloads, defaults, aggregates, types, no extension functions", { skip: DB !== "postgres" }, async () => {
      assert.equal(list.objects.filter((o) => o.name === "add_pages").length, 2);
      assert.equal((await open("function", "add_pages", "(a integer, b integer)")).parameters[1].default, "2");
      const aggregate = await open("function", "sum_pages");
      assert.equal(aggregate.definition, null);
      assert.match(aggregate.definitionNote, /aggregate/);
      assert.match((await open("type", "mood")).definition, /ENUM \(\n  'ok',\n  'it''s'\n\)/);
      assert.match((await open("type", "positive")).definition, /AS integer\n  NOT NULL\n  CONSTRAINT .* CHECK \(VALUE > 0\)/);
      assert.match((await open("type", "pair")).definition, /a integer,\n  b text/);
      assert.equal(prop(await open("sequence", "ticket"), "Start"), "5");
      assert.match((await open("materialized-view", "book_totals")).definition, /^CREATE MATERIALIZED VIEW/);
      assert.ok(prop(await open("extension", "pgcrypto"), "Version"));
      assert.equal(find("function", "crypt"), undefined, "functions of an extension are left out");
      assert.equal(find("type", "book"), undefined, "row types of tables are left out");
    });

    await t.test("MySQL and MariaDB: events, MariaDB sequences", { skip: DB !== "mysql" && DB !== "mariadb" }, async () => {
      const event = await open("event", "nightly");
      assert.equal(prop(event, "Schedule"), "every 1 day");
      assert.match(event.definition, /CREATE[\s\S]*EVENT/);
      if (DB === "mariadb") assert.match((await open("sequence", "ticket")).definition, /start with 5/i);
    });

    await t.test("SQL Server: encrypted code, database triggers, types, synonyms", { skip: DB !== "mssql" }, async () => {
      const secret = await open("procedure", "secret_proc");
      assert.equal(secret.definition, null);
      assert.match(secret.definitionNote, /encrypted/);
      assert.equal((await open("function", "long_books")).returns, "TABLE");
      const ddl = await open("trigger", "ddl_watch");
      assert.equal(ddl.parent, null);
      assert.equal(ddl.detail, "database");
      assert.match(ddl.definition, /ON DATABASE/);
      assert.equal(prop(await open("trigger", "book_touch"), "Runs"), "after update");
      assert.equal(prop(await open("sequence", "ticket"), "Start"), "5");
      assert.match((await open("type", "short_code")).definition, /FROM varchar\(12\) NOT NULL/);
      assert.match((await open("type", "id_list")).definition, /\[label\] nvarchar\(30\) NULL/);
      assert.match((await open("synonym", "tome")).definition, /FOR \[dbo\]\.\[book\]/);
    });

    const objects = async () => (await call({ procedure: "db-objects" })).objects;
    const named = async (type, name) => (await objects()).find((o) => o.type === type && o.name === name);
    const fresh = async (type, name) => call({ procedure: "db-object", type, id: (await named(type, name)).id });
    const save = (type, sql, extra = {}) => call({ procedure: "db-object-save", type, sql, ...extra });
    // what TypeORM made for the entities, and extensions
    const ours = (o) => o.type !== "extension" && !/_(seq|enum)$/.test(o.name);

    await t.test("run: arguments, defaults, output parameters and result sets", { skip: DB === "sqlite" }, async () => {
      const run = async (type, name, args, signature) => call({ procedure: "db-object-run", type, id: find(type, name, signature).id, args });
      const v = (value) => ({ value });
      const def = { useDefault: true };
      const one = (r) => Number(Object.values(r.sets[0][0])[0]);
      const addPages = DB === "postgres" ? "(a integer, b integer)" : undefined;
      assert.equal(one(await run("function", "add_pages", [v("3"), v("4")], addPages)), 7);
      assert.equal(Object.values((await run("function", "add_pages", [v("3"), v(null)], addPages)).sets[0][0])[0], null);
      // values are bound, so SQL in them is only text
      await assert.rejects(run("function", "add_pages", [v("1); DROP TABLE book; --"), v("1")], addPages).then((r) => { if (one(r) === 2) throw new Error("read as 1"); }));
      assert.ok((await call({ procedure: "count", tables: ["Book"] })).Book > 0);

      const closed = await run("procedure", "close_book", [v("1"), v(null)]);
      if (DB === "postgres") assert.deepEqual([closed.sets, closed.out], [[], [{ name: "done", value: true }]], "OUT values are output parameters");
      else {
        const [done, ...others] = closed.out;
        assert.deepEqual([done.name, String(done.value), others.length], DB === "mssql" ? ["@done", "yes", 0] : ["done", "1", 0]);
      }

      await assert.rejects(run("function", "add_pages", [v("3")], addPages), /Expected 2 arguments/);
      for (const bad of [v(3), {}, null, { useDefault: "yes" }]) await assert.rejects(run("function", "add_pages", [bad, v("1")], addPages), /needs a text value/);
      await assert.rejects(call({ procedure: "db-object-run", type: "view", id: find("view", spec.view).id, args: [] }), /can't run/);
      const ro = createStudioDispatcher(ds, { readOnly: true });
      assert.match((await ro({ procedure: "db-object-run", type: "procedure", id: find("procedure", "close_book").id, args: [v("1"), v(null)] })).error.message, /read-only/);

      if (DB === "postgres") {
        assert.equal(one(await run("function", "add_pages", [v("3"), def], addPages)), 5, "default");
        await assert.rejects(run("function", "add_pages", [def, v("1")], addPages), /has no default/);
        await assert.rejects(run("function", "touch", []), /can't run/);
      } else if (DB !== "mssql") await assert.rejects(run("function", "add_pages", [v("3"), def]), /has no default/);

      const create = {
        postgres: ["CREATE FUNCTION many(a integer DEFAULT 1, \"B c\" text DEFAULT 'x', VARIADIC rest integer[] DEFAULT '{}') RETURNS TABLE(x integer, y text, z integer) LANGUAGE sql AS $$ SELECT a, \"B c\", cardinality(rest) $$"],
        mssql: ["CREATE PROCEDURE many @a int = 5, @b nvarchar(10) = N'x', @c int OUTPUT AS BEGIN SELECT @a AS a, @b AS b; SELECT 1 AS n UNION ALL SELECT 2; SET @c = @c + 1; RETURN 7; END"],
      }[DB] || ["CREATE PROCEDURE many(IN a INT, INOUT c INT) BEGIN SELECT a; SELECT 1 AS n UNION ALL SELECT 2; SET c = c + 1; END"];
      const type = DB === "postgres" ? "function" : "procedure";
      await ds.query(create[0]);
      try {
        const d = await fresh(type, "many");
        const go = (args) => call({ procedure: "db-object-run", type, id: d.id, args });
        if (DB === "postgres") {
          assert.deepEqual((await go([def, v("né'e"), def, v(null), v(null), v(null)])).sets, [[{ x: 1, y: "né'e", z: 0 }]]);
          assert.deepEqual((await go([v("2"), def, v("{1,2,3}"), v(null), v(null), v(null)])).sets, [[{ x: 2, y: "x", z: 3 }]]);
        } else if (DB === "mssql") {
          const r = await go([def, v("né'e"), v("41")]);
          assert.deepEqual(r.sets, [[{ a: 5, b: "né'e" }], [{ n: 1 }, { n: 2 }]]);
          assert.deepEqual(r.out, [{ name: "@c", value: 42 }, { name: "Return code", value: 7 }]);
          await assert.rejects(go([def, def, def]), /@c/, "an argument without a default can't be left out");
        } else {
          const r = await go([v("3"), v("41")]);
          assert.deepEqual(r.sets.map((s) => s.map((x) => Object.entries(x).map(([k, n]) => [k, Number(n)]))), [[[["a", 3]]], [[["n", 1]], [["n", 2]]]]);
          assert.deepEqual(r.out.map((o) => [o.name, Number(o.value)]), [["c", 42]]); // a variable's integer comes back as text
        }
      } finally {
        await ds.query(`DROP ${type.toUpperCase()} many`);
      }
    });

    await t.test("run: row limit, rollback, cancel, timeout, messages and call statements", { skip: DB === "sqlite" }, async () => {
      const v = (value) => ({ value });
      const def = { useDefault: true };
      const pages = async () => Number((await ds.query(`SELECT pages FROM book WHERE id = 1`))[0].pages);
      const setup = {
        postgres: [
          "CREATE FUNCTION studio_rows(n integer) RETURNS SETOF integer LANGUAGE sql AS $$ SELECT generate_series(1, n) $$",
          "CREATE FUNCTION studio_bump(n integer) RETURNS integer LANGUAGE sql AS $$ UPDATE book SET pages = pages + n WHERE id <= 2 RETURNING 1 $$",
          "CREATE PROCEDURE studio_bump_p(n integer) LANGUAGE sql AS $$ UPDATE book SET pages = pages + n WHERE id = 1 $$",
          "CREATE PROCEDURE studio_wait() LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(30); END $$",
          "CREATE PROCEDURE studio_say() LANGUAGE plpgsql AS $$ BEGIN RAISE NOTICE 'hello %', 1; END $$",
          "CREATE FUNCTION studio_echo(s text) RETURNS text IMMUTABLE LANGUAGE sql AS $$ SELECT s $$",
        ],
        mssql: [
          "CREATE FUNCTION studio_rows(@n int) RETURNS TABLE AS RETURN SELECT TOP (@n) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects a CROSS JOIN sys.all_objects b",
          "CREATE PROCEDURE studio_bump_p @n int AS UPDATE book SET pages = pages + @n WHERE id = 1",
          "CREATE PROCEDURE studio_commit AS BEGIN UPDATE book SET pages = pages WHERE id = 1; COMMIT; END",
          "CREATE PROCEDURE studio_wait AS WAITFOR DELAY '00:00:30'",
          "CREATE PROCEDURE studio_say AS BEGIN PRINT 'hello 1'; RAISERROR('careful', 10, 1); END",
          "CREATE FUNCTION studio_echo(@s nvarchar(50)) RETURNS nvarchar(50) AS BEGIN RETURN @s END",
        ],
      }[DB] || [
        "CREATE PROCEDURE studio_rows(IN n INT) BEGIN WITH d AS (SELECT 0 AS x UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9) SELECT a.x + b.x * 10 + c.x * 100 + e.x * 1000 AS i FROM d a, d b, d c, d e WHERE a.x + b.x * 10 + c.x * 100 + e.x * 1000 < n; END",
        "CREATE PROCEDURE studio_bump_p(IN n INT) UPDATE book SET pages = pages + n WHERE id = 1",
        "CREATE PROCEDURE studio_wait() UPDATE book SET pages = pages WHERE id = 1",
        "CREATE PROCEDURE studio_say() SIGNAL SQLSTATE '01000' SET MESSAGE_TEXT = 'hello 1'",
        "CREATE FUNCTION studio_echo(s VARCHAR(50)) RETURNS VARCHAR(50) DETERMINISTIC RETURN s",
      ];
      const routines = setup.map((sql) => [/CREATE (\w+) (\w+)/.exec(sql)[1].toLowerCase(), /CREATE \w+ (\w+)/.exec(sql)[1]]);
      for (const sql of setup) await ds.query(sql);
      try {
        const id = async (type, name) => (await named(type, name)).id;
        const run = async (type, name, args, extra = {}) => call({ procedure: "db-object-run", type, id: await id(type, name), args, ...extra });
        const rowsType = DB === "mysql" || DB === "mariadb" ? "procedure" : "function";

        // at most RUN_MAX_ROWS rows per set, and a flag where there were more
        const many = await run(rowsType, "studio_rows", [v("1500")]);
        assert.equal(many.sets[0].length, RUN_MAX_ROWS);
        assert.deepEqual(many.truncated, [true]);
        const few = await run(rowsType, "studio_rows", [v("5")]);
        assert.deepEqual([few.sets[0].length, few.truncated], [5, [false]]);

        // what may change data, and what can be rolled back
        const bump = await fresh("procedure", "studio_bump_p");
        assert.deepEqual([bump.changesData, bump.canRollback], [true, DB === "postgres" || DB === "mssql"]);
        const echo = await fresh("function", "studio_echo");
        assert.equal(echo.changesData, DB === "mysql" || DB === "mariadb", "MySQL doesn't enforce what a function declares");

        const start = await pages();
        if (bump.canRollback) {
          const r = await run("procedure", "studio_bump_p", [v("5")], { rollback: true });
          assert.equal(r.rolledBack, true);
          if (DB === "postgres") assert.equal(r.affected, 1, "counted within the transaction");
          assert.equal(await pages(), start, "rolled back");
        } else {
          await assert.rejects(run("procedure", "studio_bump_p", [v("5")], { rollback: true }), /can't roll back/);
        }
        const kept = await run("procedure", "studio_bump_p", [v("5")]);
        assert.equal(kept.rolledBack, false);
        assert.equal(await pages(), start + 5, "kept");
        await run("procedure", "studio_bump_p", [v("-5")]);
        if (DB === "postgres") {
          const f = await run("function", "studio_bump", [v("1")]);
          assert.equal(f.affected, 2, "a function's changes are counted");
          await run("function", "studio_bump", [v("-1")]);
        }
        if (DB === "mssql") {
          await assert.rejects(run("procedure", "studio_commit", [], { rollback: true }), /ended Studio's transaction/);
        }

        // cancel and time out: the database is asked to stop the statement
        let holder = null;
        if (DB === "mysql" || DB === "mariadb") {
          // a row lock to wait on: KILL QUERY lets an interrupted SLEEP return without an error
          holder = ds.createQueryRunner();
          await holder.connect();
          await holder.startTransaction();
          await holder.query("SELECT id FROM book WHERE id = 1 FOR UPDATE");
        }
        try {
          const started = Date.now();
          const going = run("procedure", "studio_wait", [], { runId: "r1" });
          await new Promise((r) => setTimeout(r, 500));
          await assert.rejects(run("procedure", "studio_wait", [], { runId: "r1" }), /already going/);
          assert.deepEqual(await call({ procedure: "db-object-run-cancel", runId: "r1" }), { cancelled: true });
          await assert.rejects(going, (e) => e.message === "Cancelled. What it changed before it stopped may have been kept.");
          assert.ok(Date.now() - started < 10_000, "stopped well before it would have ended");
          assert.deepEqual(await call({ procedure: "db-object-run-cancel", runId: "r1" }), { cancelled: false }, "the run is gone");

          const limited = createStudioDispatcher(ds, { runTimeoutMs: 400 });
          const r = await limited({ procedure: "db-object-run", type: "procedure", id: await id("procedure", "studio_wait"), args: [] });
          assert.match(r.error.message, /^Stopped after 0\.4 s\./);
        } finally {
          if (holder) {
            await holder.rollbackTransaction();
            await holder.release();
          }
        }

        // what the routine reported
        const said = await run("procedure", "studio_say", []);
        assert.deepEqual(said.messages, { postgres: ["hello 1"], mssql: ["hello 1", "careful"] }[DB] || ["Warning: hello 1"]);

        // a call statement with the values typed in, which runs as written
        const echoed = async (text) => {
          const { sql } = await call({ procedure: "db-object-call", type: "function", id: echo.id, args: [v(text)] });
          assert.ok(sql.includes(DB === "mssql" ? "N'" : "'"), sql);
          return Object.values((await call({ procedure: "raw", sql })).rows[0])[0];
        };
        for (const text of ["it's", "back\\slash \\' and \\n", "né"]) assert.equal(await echoed(text), text);
        const add = find("function", "add_pages", DB === "postgres" ? "(a integer, b integer)" : undefined);
        const sum = async (args) => Number(Object.values((await call({ procedure: "raw", sql: (await call({ procedure: "db-object-call", type: "function", id: add.id, args })).sql })).rows[0])[0]);
        assert.equal(await sum([v("3"), v("4")]), 7);
        if (DB === "postgres") assert.equal(await sum([v("3"), def]), 5, "the default is written out");
        const closeBook = (await call({ procedure: "db-object-call", type: "procedure", id: find("procedure", "close_book").id, args: [v("1"), v(DB === "postgres" ? "false" : DB === "mssql" ? "no" : null)] })).sql;
        assert.ok(!/NULL/.test(closeBook.split("\n").find((l) => /1/.test(l)) ?? ""), closeBook);
        await call({ procedure: "raw", sql: closeBook });
        await assert.rejects(call({ procedure: "db-object-call", type: "function", id: add.id, args: [v("1")] }), /Expected 2 arguments/);
      } finally {
        for (const [type, name] of routines.reverse()) await ds.query(`DROP ${type.toUpperCase()} ${name}`);
      }
    });

    await t.test("create, edit and drop a view", async () => {
      assert.ok(list.templates.view && list.templates.trigger);
      await save("view", "-- new\nCREATE VIEW short_books AS SELECT id FROM book WHERE pages < 50");
      const d = await fresh("view", "short_books");
      const sql = d.edit.sql.replace("50", "60");
      assert.notEqual(sql, d.edit.sql);
      await save("view", sql, { id: d.id, base: d.edit.sql });
      const now = await fresh("view", "short_books");
      assert.match(now.definition, /60/);
      await assert.rejects(save("view", sql, { id: now.id, base: d.edit.sql }), /Someone changed/);
      assert.equal((await call({ procedure: "db-object-drop", type: "view", id: now.id })).sql, d.dropSql);
      assert.equal(await named("view", "short_books"), undefined);
    });

    await t.test("objects can be saved unchanged, and a failed edit keeps them", async () => {
      const before = (await objects()).filter(ours);
      const plain = (sql) => sql.replace(/^CREATE\s+(OR\s+ALTER\s+)?/i, "CREATE ").trim();
      const same = (a) => (b) => b.type === a.type && b.name === a.name && b.signature === a.signature;
      let edited = 0;
      for (const o of before) {
        const what = `${o.type} ${o.name}`;
        const d = await call({ procedure: "db-object", type: o.type, id: o.id });
        if (!d.edit || d.edit.mode === "alter") continue;
        await save(o.type, d.edit.sql, { id: o.id, base: d.edit.sql });
        const again = (await objects()).find(same(o));
        assert.ok(again, `${what} is still there`);
        assert.equal(plain((await call({ procedure: "db-object", type: o.type, id: again.id })).definition), plain(d.definition), what);
        await assert.rejects(save(o.type, `${d.edit.sql.replace(/;\s*$/, "")} !! broken`, { id: again.id }), undefined, what);
        const kept = (await objects()).find(same(o));
        assert.ok(kept, `${what} survives a failed edit`);
        assert.equal(plain((await call({ procedure: "db-object", type: o.type, id: kept.id })).definition), plain(d.definition), what);
        edited++;
      }
      assert.ok(edited >= 2);
      assert.equal((await objects()).filter(ours).length, before.length, "nothing left behind");
    });

    await t.test("SQL Server: an edit keeps QUOTED_IDENTIFIER and ANSI_NULLS", { skip: DB !== "mssql" }, async () => {
      const settings = async () => (await ds.query("SELECT uses_quoted_identifier AS q, uses_ansi_nulls AS n FROM sys.sql_modules WHERE object_id = OBJECT_ID('old_style')"))[0];
      // "text" is a string and NULL = NULL is true only with both settings off
      const body = `CREATE PROCEDURE old_style AS SELECT "it's old" AS word, CASE WHEN NULL = NULL THEN 1 ELSE 0 END AS same`;
      for (const [flag, on] of [["OFF", false], ["ON", true]]) {
        const sql = on ? "CREATE PROCEDURE old_style AS SELECT 1 AS word" : body;
        await ds.query(`SET QUOTED_IDENTIFIER ${flag}; SET ANSI_NULLS ${flag}; DECLARE @s nvarchar(max) = @0; EXEC sys.sp_executesql @s`, [sql]);
        try {
          assert.deepEqual(await settings(), { q: on, n: on });
          const d = await fresh("procedure", "old_style");
          assert.equal(prop(d, "QUOTED_IDENTIFIER"), on ? undefined : "off");
          await save("procedure", `${d.edit.sql} -- ${"long ".repeat(2000)}`, { id: d.id });
          assert.deepEqual(await settings(), { q: on, n: on });
          if (!on) assert.deepEqual(await ds.query("EXEC old_style"), [{ word: "it's old", same: 1 }]);
        } finally {
          await ds.query("DROP PROCEDURE old_style");
        }
      }
      const [{ q, n }] = await ds.query("SELECT SESSIONPROPERTY('QUOTED_IDENTIFIER') AS q, SESSIONPROPERTY('ANSI_NULLS') AS n");
      assert.deepEqual([q, n], [1, 1], "the app's connections keep their settings");
    });

    await t.test("MySQL and MariaDB: an edit keeps sql_mode and an event's time zone", { skip: DB !== "mysql" && DB !== "mariadb" }, async () => {
      const mode = "ANSI_QUOTES,PIPES_AS_CONCAT";
      const runner = ds.createQueryRunner();
      await runner.connect();
      const [old] = await runner.query("SELECT @@SESSION.sql_mode AS m, @@SESSION.time_zone AS z");
      const names = [["function", "old_style"], ["trigger", "old_trigger"], ["event", "old_event"]];
      try {
        await runner.query("SET SESSION sql_mode = ?, SESSION time_zone = '+07:00'", [mode]);
        await runner.query(`CREATE FUNCTION old_style(a VARCHAR(9), b VARCHAR(9)) RETURNS VARCHAR(20) DETERMINISTIC RETURN "a" || "b"`);
        await runner.query(`CREATE TRIGGER old_trigger BEFORE INSERT ON book FOR EACH ROW SET NEW."title" = NEW.title || ''`);
        await runner.query(`CREATE EVENT old_event ON SCHEDULE EVERY 1 DAY DISABLE DO DELETE FROM "book" WHERE id = 0`);
      } finally {
        await runner.query("SET SESSION sql_mode = ?, SESSION time_zone = ?", [old.m, old.z]);
        await runner.release();
      }
      try {
        for (const [type, name] of names) {
          const before = await fresh(type, name);
          assert.equal(prop(before, "SQL mode").replace(/\s/g, "").split(",").sort().join(), mode.split(",").sort().join(), type);
          await save(type, before.edit.sql, { id: before.id, base: before.edit.sql });
          const after = await fresh(type, name);
          assert.equal(prop(after, "SQL mode"), prop(before, "SQL mode"), type);
          assert.equal(after.definition, before.definition);
          if (type === "event") assert.equal(prop(after, "Time zone"), "+07:00");
          await assert.rejects(save(type, `${after.edit.sql} !! broken`, { id: after.id }), undefined, type);
          assert.equal(prop(await fresh(type, name), "SQL mode"), prop(before, "SQL mode"), `${type} restored`);
        }
        assert.equal((await ds.query("SELECT old_style('x', 'y') AS v"))[0].v, "xy");
        // every pooled connection, as edits may have used any of them
        const sessions = await Promise.all(Array.from({ length: 10 }, () => ds.query("SELECT @@SESSION.sql_mode AS m, @@SESSION.time_zone AS z, SLEEP(0.05) AS s")));
        for (const [s] of sessions) assert.deepEqual([s.m, s.z], [old.m, old.z], "the app's connections keep their settings");
      } finally {
        for (const [type, name] of names) await ds.query(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
      }
    });

    await t.test("suggested ALTER statements work", { skip: DB === "sqlite" || DB === "mysql" }, async () => {
      let altered = 0;
      for (const o of (await objects()).filter(ours)) {
        const d = await call({ procedure: "db-object", type: o.type, id: o.id });
        if (d.edit?.mode !== "alter") continue;
        await save(o.type, d.edit.sql, { id: o.id });
        altered++;
      }
      assert.ok(altered);
    });

    await t.test("saving needs a statement of the right kind, and is off in read-only mode", async () => {
      const { id } = await named("view", spec.view);
      for (const sql of ["DROP TABLE book", "SELECT 1", "CREATE TABLE view (id int)", "CREATE TRIGGER view AFTER", "-- CREATE VIEW x"]) {
        await assert.rejects(save("view", sql, { id }), /Expected a CREATE/, sql);
      }
      await assert.rejects(save("view", " "), /empty/);
      const ro = createStudioDispatcher(ds, { readOnly: true });
      assert.equal((await ro({ procedure: "introspect" })).result.capabilities.dbObjectsEdit, false);
      for (const req of [{ procedure: "db-object-save", type: "view", sql: "CREATE VIEW nope AS SELECT 1 AS a" }, { procedure: "db-object-drop", type: "view", id }]) {
        assert.match((await ro(req)).error.message, /read-only/);
      }
      assert.ok(await named("view", spec.view));
      if (DB !== "postgres") await assert.rejects(call({ procedure: "db-object-drop", type: "view", id, cascade: true }), /CASCADE/);
    });

    await t.test("PostgreSQL: view options and indexes survive an edit, CASCADE drops dependents", { skip: DB !== "postgres" }, async () => {
      await ds.query("CREATE VIEW base_view WITH (security_barrier=true) AS SELECT id FROM book");
      await ds.query("CREATE VIEW top_view AS SELECT id FROM base_view");
      await ds.query("CREATE UNIQUE INDEX totals_n ON book_totals (n)");
      const base = await fresh("view", "base_view");
      await save("view", base.edit.sql, { id: base.id });
      assert.match((await fresh("view", "base_view")).definition, /security_barrier=true/);
      const totals = await fresh("materialized-view", "book_totals");
      await save("materialized-view", totals.edit.sql, { id: totals.id });
      assert.match((await fresh("materialized-view", "book_totals")).definition, /CREATE UNIQUE INDEX totals_n/);
      await assert.rejects(call({ procedure: "db-object-drop", type: "view", id: base.id }), /depend/);
      await call({ procedure: "db-object-drop", type: "view", id: base.id, cascade: true });
      assert.equal(await named("view", "top_view"), undefined);
    });

    await t.test("PostgreSQL: a view that a failed edit has dropped is put back, where a DROP isn't rolled back", { skip: DB !== "postgres" }, async () => {
      const before = await fresh("materialized-view", "book_totals");
      const own = Object.getOwnPropertyDescriptor(ds, "transaction");
      ds.transaction = (work) => work({ query: (...args) => ds.query(...args) }); // as YugabyteDB does
      try {
        await assert.rejects(save("materialized-view", before.edit.sql.replace(/\bAS\b/, "AS broken"), { id: before.id }), /the old version was restored/);
        assert.equal((await fresh("materialized-view", "book_totals")).definition, before.definition);
      } finally {
        if (own) Object.defineProperty(ds, "transaction", own);
        else delete ds.transaction;
      }
    });

    await t.test("SQLite: a view keeps its INSTEAD OF triggers", { skip: DB !== "sqlite" }, async () => {
      await ds.query("CREATE VIEW book_ids AS SELECT id FROM book");
      await ds.query("CREATE TRIGGER book_ids_del INSTEAD OF DELETE ON book_ids BEGIN SELECT 1; END");
      await save("view", (await fresh("view", "book_ids")).edit.sql, { id: "book_ids" });
      assert.ok(await named("trigger", "book_ids_del"));
      await call({ procedure: "db-object-drop", type: "view", id: "book_ids" });
    });

    await t.test("every type can be dropped", async () => {
      // dependents first: triggers before the functions they run
      for (const type of ["trigger", "view", "materialized-view", "procedure", "function", "sequence", "event", "synonym", "type", "extension"]) {
        for (const o of await objects()) {
          if (o.type !== type || !(ours(o) || o.name === "pgcrypto")) continue;
          await call({ procedure: "db-object-drop", type, id: o.id });
          assert.equal((await objects()).some((x) => x.type === type && x.id === o.id), false, `${type} ${o.name}`);
        }
      }
      for (const sql of spec.create) await ds.query(sql);
    });

    await t.test("unknown and hostile ids and types are refused", async () => {
      for (const id of ["nope", "x'; DROP TABLE book; --", "x` y", "", "1 OR 1=1"]) {
        await assert.rejects(call({ procedure: "db-object", type: "view", id }), /no longer exists/);
      }
      await assert.rejects(call({ procedure: "db-object", type: "view" }), /id is required/);
      for (const type of ["constructor", "table", undefined]) await assert.rejects(call({ procedure: "db-object", type, id: "1" }), /Unknown object type/);
      assert.equal((await call({ procedure: "count", tables: ["Book"] })).Book > 0, true);
    });

    await t.test("works in read-only mode, and dbObjects: false turns it off", async () => {
      const ro = createStudioDispatcher(ds, { readOnly: true });
      assert.equal((await ro({ procedure: "introspect" })).result.capabilities.dbObjects, true);
      assert.equal((await ro({ procedure: "db-objects" })).ok, true);
      const off = createStudioDispatcher(ds, { dbObjects: false });
      assert.equal((await off({ procedure: "introspect" })).result.capabilities.dbObjects, false);
      for (const req of [{ procedure: "db-objects" }, { procedure: "db-object", type: "view", id: find("view", spec.view).id }]) {
        assert.match((await off(req)).error.message, /disabled/);
      }
    });

    await t.test("a type that can't be read doesn't hide the others", async () => {
      const original = ds.query;
      ds.query = function (sql, ...rest) {
        return /relkind = 'v'|information_schema\.VIEWS|IN \('V'\)/.test(sql) || (DB === "sqlite" && rest[0]?.[0] === "view")
          ? Promise.reject(new Error("permission denied"))
          : original.call(this, sql, ...rest);
      };
      try {
        const partial = await call({ procedure: "db-objects" });
        assert.deepEqual(partial.errors, [{ type: "view", message: "permission denied" }]);
        assert.ok(partial.objects.some((o) => o.type === "trigger"));
      } finally {
        delete ds.query;
      }
    });
  } finally {
    for (const sql of spec.drop) await ds.query(sql);
  }
});

test("Postgres arrays: insert, update and filter take JSON, {…} literals and comma lists", { skip: DB !== "postgres" }, async () => {
  const Shelf = new EntitySchema({
    name: "Shelf",
    tableName: "studio_shelf",
    columns: {
      id: { type: Number, primary: true, generated: true },
      nums: { type: "int", array: true, nullable: true },
      words: { type: "text", array: true, nullable: true },
    },
  });
  const own = new DataSource({ ...CONNECTIONS.postgres, entities: [Shelf], synchronize: true });
  await own.initialize();
  try {
    const run = async (req) => {
      const r = await createStudioDispatcher(own)(req);
      if (!r.ok) throw new Error(r.error.message);
      return r.result;
    };
    const ins = await run({ procedure: "insert", table: "Shelf", rows: [{ nums: "[1, 2, 3]", words: '{a,"b, c",NULL}' }, { nums: "4, 5", words: '["x"]' }, { nums: "{}" }] });
    assert.deepEqual(ins.rows.map((r) => r.nums), [[1, 2, 3], [4, 5], []]);
    assert.deepEqual(ins.rows[0].words, ["a", "b, c", null]);
    const up = await run({ procedure: "update", table: "Shelf", updates: [{ row: { id: ins.rows[2].id }, changes: { nums: "{7,8}" } }] });
    assert.deepEqual(up.rows[0].nums, [7, 8]);
    const eq = (column, value) => run({ procedure: "query", table: "Shelf", pageIndex: 0, pageSize: 10, filter: g([f(column, "=", value)]) });
    assert.equal((await eq("nums", "[4,5]")).filteredRowCount, 1);
    assert.equal((await eq("words", '["x"]')).filteredRowCount, 1);
    await assert.rejects(run({ procedure: "insert", table: "Shelf", rows: [{ nums: "[1," }] }), /write it as JSON/);
    await assert.rejects(run({ procedure: "insert", table: "Shelf", rows: [{ nums: "[1, \"x\"]" }] }), /not a number/);
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_shelf");
    await own.destroy();
  }
});

test("table-ddl: CREATE TABLE with foreign keys in the database's dialect, nothing run", async () => {
  const before = (await call({ procedure: "count", tables: ["Book"] })).Book;
  const r = await call({ procedure: "table-ddl", table: "Book" });
  const all = r.statements.join("\n");
  assert.match(r.statements[0], /^CREATE TABLE/i);
  assert.match(all, /authorId/);
  assert.match(all, /REFERENCES/i, "the foreign key to Author is included");
  assert.match(all, /ON DELETE SET NULL/i);
  // the runner only remembered the SQL: the table is untouched and nothing new exists
  assert.equal((await call({ procedure: "count", tables: ["Book"] })).Book, before);
  await assert.rejects(call({ procedure: "table-ddl", table: "Nope" }), /Unknown entity/);
});

test("a column typed by the property (`@Column() at: Date`) keeps its time, and filters by day", async () => {
  const Visit = new EntitySchema({ name: "StudioVisit", tableName: "studio_visit", columns: { id: { type: Number, primary: true }, at: { type: Date, nullable: true } } });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Visit] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_visit");
    await own.synchronize();
    const run = async (req) => {
      const r = await createStudioDispatcher(own)(req);
      if (!r.ok) throw new Error(r.error.message);
      return r.result;
    };
    const repo = own.getRepository("StudioVisit");
    await repo.insert([{ id: 1, at: new Date(2026, 0, 5, 13, 30) }, { id: 2, at: new Date(2026, 0, 6, 0, 0) }, { id: 3, at: null }, { id: 4, at: new Date(2026, 0, 8, 9, 0) }]);
    const at = (await run({ procedure: "introspect" })).tables[0].columns.find((c) => c.name === "at");
    assert.equal(at.group, "datetime");
    assert.notEqual(at.type, "date", "the UI would edit it without a time");

    const later = new Date(2026, 0, 5, 14, 45, 30);
    await run({ procedure: "update", table: "StudioVisit", updates: [{ row: { id: 1 }, changes: { at: later.toISOString() } }] });
    assert.equal(new Date((await repo.findOneBy({ id: 1 })).at).getTime(), later.getTime());

    const ids = async (operator, value) => (await run({ procedure: "query", table: "StudioVisit", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }], filter: g([f("at", operator, value)]) })).rows.map((r) => r.id);
    assert.deepEqual(await ids("=", "2026-01-05"), [1]);
    assert.deepEqual(await ids(">", "2026-01-05"), [2, 4]);
    assert.deepEqual(await ids("between", "2026-01-05..2026-01-06"), [1, 2]);
    assert.deepEqual(await ids("in", "2026-01-05, 2026-01-08"), [1, 4]);
    assert.deepEqual(await ids("not in", "2026-01-05, 2026-01-08"), [2, 3]);
    assert.deepEqual(await ids("in", ["2026-01-05", new Date(2026, 0, 6).toISOString()]), [1, 2], "a day and a moment");
    assert.deepEqual(await ids("in", "today"), []);
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_visit");
    await own.destroy();
  }
});

test("filters find the rows that show a value, whatever the column's type", async () => {
  const types = {
    sqlite: { real: ["386.56", "-0.1", "1e20"], "simple-json": ['{"a":1}', '{"a":2}'] },
    postgres: {
      real: ["386.56", "-0.1", "1e20"], json: ['{"a":1}', '{"a":2}'], xml: ["<a/>", "<b/>"], point: ["(1,2)", "(3,4)"], circle: ["<(0,0),2>", "<(9,9),2>"],
      box: ["(2,2),(0,0)", "(7,7),(5,5)"], path: ["[(0,0),(1,1)]", "[(5,5),(8,8)]"], polygon: ["((0,0),(1,0),(1,1))", "((0,0),(2,0),(2,2))"], line: ["{1,-1,0}", "{1,-1,5}"], lseg: ["[(0,0),(1,1)]", "[(0,0),(2,2)]"],
    },
    mysql: { float: ["386.56", "-0.1", "1234570", "1e20"], json: ['{"a":1}', '{"a":2}'], point: ["POINT(1 2)", "POINT(3 4)"] },
    mssql: { real: ["386.56", "-0.1", "1e20"], xml: ["<a/>", "<b/>"], ntext: ["one", "two"], hierarchyid: ["/1/2/", "/1/10/"] },
  };
  types.mariadb = types.mysql;
  const own = new DataSource({ ...CONNECTIONS[DB], ...(DB === "mysql" ? { legacySpatialSupport: false } : {}), entities: [new EntitySchema({
    name: "StudioTypes", tableName: "studio_types",
    columns: { id: { type: Number, primary: true }, ...Object.fromEntries(Object.keys(types[DB]).map((type) => [`c_${type.replace("-", "_")}`, { type, nullable: true }])) },
  })] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_types");
    await own.synchronize();
    const run = async (req) => {
      const r = await createStudioDispatcher(own)(req);
      if (!r.ok) throw new Error(`${JSON.stringify(req).slice(0, 200)}: ${r.error.message}`);
      return JSON.parse(JSON.stringify(r.result));
    };
    const query = async (filter, column = "id") => (await run({ procedure: "query", table: "StudioTypes", pageIndex: 0, pageSize: 50, sortOrder: [{ column, direction: "asc" }], filter })).rows;
    const n = Math.max(...Object.values(types[DB]).map((v) => v.length));
    await run({ procedure: "insert", table: "StudioTypes", rows: [...Array(n + 1).keys()].map((i) => ({ id: i + 1, ...Object.fromEntries(Object.entries(types[DB]).map(([type, v]) => [`c_${type.replace("-", "_")}`, v[i] ?? null])) })) });
    const all = await query();
    const text = (v) => (v !== null && typeof v === "object" ? v.$json ?? JSON.stringify(v) : String(v));
    for (const type of Object.keys(types[DB])) {
      const c = `c_${type.replace("-", "_")}`;
      const having = (want) => all.filter(want).map((r) => r.id);
      const ids = async (operator, value) => (await query(g([f(c, operator, value)]))).map((r) => r.id);
      assert.equal((await query(undefined, c)).length, all.length, `${type}: sorts`);
      for (const v of all.filter((r) => r[c] !== null).map((r) => text(r[c]))) {
        const same = (r) => r[c] !== null && text(r[c]) === v;
        assert.deepEqual(await ids("=", v), having(same), `${type} = ${v}`);
        assert.deepEqual(await ids("!=", v), having((r) => r[c] !== null && !same(r)), `${type} != ${v}`);
        assert.deepEqual(await ids("in", [v]), having(same), `${type} in ${v}`);
        assert.deepEqual(await ids("not in", [v]), having((r) => !same(r)), `${type} not in ${v}`);
        if (/real|float/.test(type)) {
          assert.deepEqual(await ids(">=", v), having((r) => r[c] !== null && Number(r[c]) >= Number(v)), `${type} >= ${v}`);
          assert.deepEqual(await ids("<", v), having((r) => r[c] !== null && Number(r[c]) < Number(v)), `${type} < ${v}`);
        }
      }
      // as shown, a value can be saved back
      const row = all[0];
      await run({ procedure: "update", table: "StudioTypes", updates: [{ row: { id: row.id }, changes: { [c]: text(row[c]) }, original: { [c]: row[c] } }] });
      assert.deepEqual((await query(g([f("id", "=", row.id)])))[0], row, type);
    }
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_types");
    await own.destroy();
  }
});

test("the SQL of a view finds the rows the view shows, in any time zone", async () => {
  const zone = process.env.TZ;
  const pg = DB === "postgres";
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({
    name: "StudioMoment", tableName: "studio_moment",
    columns: { id: { type: Number, primary: true }, at: { type: Date }, day: { type: "date" }, ...(pg ? { zoned: { type: "timestamptz" }, words: { type: "text", array: true } } : {}), ...(DB === "mssql" ? { zoned: { type: "datetimeoffset" }, fine: { type: "datetime2" }, clock: { type: "time" } } : {}) },
  })] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_moment");
    await own.synchronize();
    for (const tz of ["Asia/Phnom_Penh", "America/St_Johns"]) {
      process.env.TZ = tz;
      const run = async (req) => {
        const r = await createStudioDispatcher(own)(req);
        if (!r.ok) throw new Error(r.error.message);
        return JSON.parse(JSON.stringify(r.result));
      };
      await own.getRepository("StudioMoment").clear();
      const row = (id, hour) => ({
        id, at: new Date(2026, 0, id, hour, 30).toISOString(), day: `2026-01-0${id}`,
        ...(pg ? { zoned: new Date(2026, 0, id, hour, 30).toISOString(), words: JSON.stringify([`it's "${id}"`, "a\\b, c", null]) } : {}),
        ...(DB === "mssql" ? { zoned: new Date(2026, 0, id, hour, 30).toISOString(), fine: new Date(2026, 0, id, hour, 30).toISOString(), clock: `0${id}:15:00` } : {}),
      });
      await run({ procedure: "insert", table: "StudioMoment", rows: [row(1, 1), row(2, 13), row(3, 23)] });
      const base = { table: "StudioMoment", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }] };
      const two = (await run({ procedure: "query", ...base })).rows[1];
      for (const [column, value] of Object.entries(two)) {
        const text = Array.isArray(value) ? JSON.stringify(value) : String(value);
        for (const [operator, want] of [["=", [2]], ["in", [2]], ["not in", [1, 3]]]) {
          const filter = g([f(column, operator, operator === "=" ? text : [text])]);
          assert.deepEqual((await run({ procedure: "query", ...base, filter })).rows.map((r) => r.id), want, `${tz}: ${column} ${operator}`);
          const { sql } = await run({ procedure: "view-sql", ...base, filter });
          assert.deepEqual((await own.query(sql)).map((r) => r.id), want, `${tz}: ${sql}`);
        }
      }
      const day = await run({ procedure: "view-sql", ...base, filter: g([f("at", "=", "2026-01-02")]) });
      assert.deepEqual((await own.query(day.sql)).map((r) => r.id), [2], `${tz}: ${day.sql}`);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    await own.query("DROP TABLE IF EXISTS studio_moment");
    await own.destroy();
  }
});

test("the SQL view shows PostgreSQL's date lists and intervals as they are", { skip: DB !== "postgres" }, async () => {
  const zone = process.env.TZ;
  try {
    for (const tz of ["Asia/Phnom_Penh", "America/St_Johns"]) {
      process.env.TZ = tz;
      const r = await call({ procedure: "raw", sql: "SELECT date '2026-06-17' AS d, ARRAY[date '2026-06-17', NULL] AS ds, interval '1 day 02:00' AS i, ARRAY[interval '17 days'] AS list, interval '0' AS none" });
      const { rows } = r.results ? r.results[0] : r;
      assert.deepEqual(JSON.parse(JSON.stringify(rows)), [{ d: "2026-06-17", ds: ["2026-06-17", null], i: "2 hours 1 days", list: ["17 days"], none: "0" }], tz);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("a request's timeZone says which day a date names", async () => {
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioZone", tableName: "studio_zone", columns: { id: { type: Number, primary: true }, at: { type: Date }, day: { type: "date", nullable: true } } })] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_zone");
    await own.synchronize();
    const run = async (req) => {
      const r = await createStudioDispatcher(own)(req);
      if (!r.ok) throw new Error(r.error.message);
      return r.result;
    };
    const moments = ["2026-01-05T16:59:00.000Z", "2026-01-05T17:00:00.000Z", "2026-01-06T16:59:00.000Z", "2026-01-06T17:00:00.000Z"];
    await run({ procedure: "insert", table: "StudioZone", rows: moments.map((at, i) => ({ id: i + 1, at })) });
    const ids = async (timeZone, operator, value) => (await run({ procedure: "query", timeZone, table: "StudioZone", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }], filter: g([f("at", operator, value)]) })).rows.map((r) => r.id);
    assert.deepEqual(await ids("Asia/Phnom_Penh", "=", "2026-01-06"), [2, 3]);
    assert.deepEqual(await ids("Asia/Phnom_Penh", "in", ["2026-01-06"]), [2, 3]);
    assert.deepEqual(await ids("Asia/Phnom_Penh", "between", "2026-01-06..2026-01-06"), [2, 3]);
    assert.deepEqual(await ids("Asia/Phnom_Penh", ">", "2026-01-06 23:00"), [3, 4]);
    assert.deepEqual(await ids("UTC", "=", "2026-01-06"), [3, 4]);
    assert.deepEqual(await ids("Nowhere/Atall", "=", "2026-01-06"), await ids(undefined, "=", "2026-01-06"), "an unknown zone is the server's");
    await assert.rejects(ids(7, "=", "2026-01-06"), /`timeZone` must be a name/);
    // a time without a zone, pasted or imported; a date column has none
    await run({ procedure: "update", timeZone: "Asia/Phnom_Penh", table: "StudioZone", updates: [{ row: { id: 1 }, changes: { at: "2026-03-01 10:30", day: "2026-03-01" } }, { row: { id: 2 }, changes: { at: "2026-03-01" } }] });
    const [one, two] = await own.getRepository("StudioZone").find({ order: { id: "ASC" } });
    assert.equal(new Date(one.at).toISOString(), "2026-03-01T03:30:00.000Z");
    assert.equal(one.day, "2026-03-01");
    assert.equal(new Date(two.at).toISOString(), "2026-02-28T17:00:00.000Z");
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_zone");
    await own.destroy();
  }
});

test("dates in a request's zone, also where the clock changes", () => {
  const { inZone, momentOf, wallOf, dayStart, readMoment } = require("../dist/zone");
  const { relativeDate, relativeDay } = require("../dist/relative-date");
  const iso = (d) => d.toISOString();
  inZone("America/New_York", () => {
    assert.equal(iso(dayStart(2026, 0, 6)), "2026-01-06T05:00:00.000Z");
    assert.equal(iso(momentOf(new Date("2026-03-08T02:30:00Z"))), "2026-03-08T07:30:00.000Z", "skipped: 3:30");
    assert.equal(iso(momentOf(new Date("2026-11-01T01:30:00Z"))), "2026-11-01T05:30:00.000Z", "comes twice: the first");
    assert.equal(iso(wallOf(new Date("2026-07-01T12:00:00Z"))), "2026-07-01T08:00:00.000Z");
    const now = new Date("2026-11-01T06:30:00Z"); // the second 1:30
    assert.equal(iso(relativeDate("now", false, now)), iso(now));
    assert.equal(iso(relativeDate("now-1h", false, now)), "2026-11-01T05:30:00.000Z");
    assert.equal(iso(relativeDate("tomorrow", false, now)), "2026-11-02T05:00:00.000Z");
    assert.equal(relativeDate("today", true, new Date("2026-01-06T03:00:00Z")), "2026-01-05");
  });
  inZone("Asia/Beirut", () => assert.equal(iso(dayStart(2026, 2, 29)), "2026-03-28T22:00:00.000Z", "a day without a midnight"));
  inZone("Pacific/Kiritimati", () => {
    const day = relativeDay("today");
    assert.equal(day, iso(new Date(Date.now() + 14 * 3_600_000)).slice(0, 10));
    for (const [text, at] of [
      ["2026-01-06", "2026-01-05T10:00:00.000Z"], ["2026-01-06 10:00", "2026-01-05T20:00:00.000Z"], ["2026-01-06T10:00:00.5", "2026-01-05T20:00:00.500Z"], ["1/6/2026 10:00", "2026-01-05T20:00:00.000Z"],
      ["2026-01-06T10:00:00Z", "2026-01-06T10:00:00.000Z"], ["2026-01-06 10:00:00+02:00", "2026-01-06T08:00:00.000Z"], ["Tue Jan 06 2026 10:00:00 GMT+0700 (Indochina Time)", "2026-01-06T03:00:00.000Z"],
    ]) assert.equal(iso(readMoment(text)), at, text);
    assert.ok(Number.isNaN(readMoment("2026-02-31").getTime()));
    // no error at the first moment a Date can hold, and no work for long text that only looks like a date
    for (const d of ["-271821-04-20", "-271821-04-19", "+275760-09-13"]) wallOf(readMoment(d));
    const began = Date.now();
    assert.ok(Number.isNaN(readMoment("Z" + " ".repeat(1e6) + "x").getTime()));
    assert.ok(Date.now() - began < 1000);
  });
});

test("text for a column with a transformer is read as what the transformer shows", () => {
  const { readTransformed } = require("../dist/transformed");
  const { inZone } = require("../dist/zone");
  const { StudioError } = require("../dist/adapter");
  const number = (v) => {
    if (Number.isNaN(Number(v))) throw new StudioError(`"${v}" is not a number (c)`);
    return Number(v);
  };
  const stored = (transformer, text, read = (v) => v) => {
    const x = readTransformed({ transformer, databasePath: "c" }, text, read);
    return [].concat(transformer).reduce((v, t) => t.to(v), x);
  };
  const yn = { to: (v) => (v ? "Y" : "N"), from: (v) => v === "Y" };
  assert.deepEqual(["true", "false", "FALSE", "1", "0", "Y", "N"].map((t) => stored(yn, t)), ["Y", "N", "N", "Y", "N", "Y", "N"]);
  assert.throws(() => stored(yn, "maybe"), /"maybe" is not a value of c, which is true or false/);
  const list = { to: (v) => v.join(";"), from: (v) => v.split(";") };
  assert.equal(stored(list, '["a","b"]'), "a;b");
  assert.equal(stored(list, "a;b"), "a;b");
  class Point { constructor(x, y) { this.x = x; this.y = y; } }
  const point = { to: (p) => `${p.x},${p.y}`, from: (v) => new Point(...v.split(",").map(Number)) };
  assert.equal(stored(point, '{ "y": 2, "x": 1 }'), "1,2");
  assert.equal(stored(point, "1,2"), "1,2", "as it is stored");
  for (const text of ["here", "[1]", "1"]) assert.throws(() => stored(point, text), /is not a value of c, which is an object/);
  const json = { to: (v) => JSON.stringify(v), from: (v) => JSON.parse(v) };
  assert.equal(stored(json, '{"a": 1}'), '{"a":1}');
  assert.equal(stored(json, "text"), '"text"');
  assert.equal(stored([json, { to: (v) => Buffer.from(v).toString("base64"), from: (v) => Buffer.from(v, "base64").toString() }], "[1]"), Buffer.from("[1]").toString("base64"), "several, in order");
  // text stays text, whatever it looks like
  const same = { to: (v) => v, from: (v) => v };
  const trim = { to: (v) => (typeof v === "string" ? v.trim() : v), from: (v) => v };
  const lower = { to: (v) => v.toLowerCase(), from: (v) => v };
  const hash = { to: (v) => `#${v.length}`, from: (v) => v };
  for (const text of ['{"a":1}', "[1]", "true", "0", "12.50", "2026-01-06", "", "null"]) {
    assert.equal(stored(same, text), text);
    assert.equal(stored(trim, ` ${text} `), text);
    assert.equal(stored(lower, text.toUpperCase()), text);
    assert.equal(stored(hash, text), `#${text.length}`);
    for (const from of [() => null, () => undefined, () => "••••", () => { throw new Error("write-only"); }]) assert.equal(stored({ ...hash, from }, text), `#${text.length}`, String(from));
  }
  assert.equal(stored({ to: (v) => Math.round(v * 100), from: (v) => v / 100 }, "12.34", number), 1234);
  assert.equal(stored({ to: (v) => v.toFixed(2), from: (v) => parseFloat(v) }, "2.5"), "2.50", "a number that is stored as text");
  assert.equal(stored({ to: (v) => v.getTime(), from: (v) => new Date(Number(v)) }, "2026-01-06T10:00:00.000Z"), Date.UTC(2026, 0, 6, 10));
  inZone("Asia/Tokyo", () => assert.equal(stored({ to: (v) => v.toISOString(), from: (v) => new Date(v) }, "2026-01-06 10:00"), "2026-01-06T01:00:00.000Z"));
  const seconds = { to: (v) => Math.floor(v.getTime() / 1000), from: (v) => new Date(v * 1000) };
  assert.equal(stored(seconds, "2026-01-06T10:00:00.000Z", number), Date.UTC(2026, 0, 6, 10) / 1000, "a date in a column of numbers");
  assert.equal(stored(seconds, "1767693600", number), 1767693600);
  assert.throws(() => stored(seconds, "soon", number), /"soon" is not a number/);
  const bit = { to: (v) => (v ? 1 : 0), from: (v) => v === 1 };
  assert.deepEqual(["true", "false", "1", "0"].map((t) => stored(bit, t, number)), [1, 0, 1, 0]);
  class Money {
    constructor(n) { this.n = n; }
    times(k) { return this.n * k; }
    toJSON() { return `$${this.n}`; }
  }
  const money = { to: (m) => m.times(100), from: (v) => new Money(v / 100) };
  assert.equal(stored(money, "600", number), 600, "a class, from the stored number");
  class Decimal {
    constructor(v) { this.v = Number(v); }
    twoDigits() { return this.v.toFixed(2); }
    toJSON() { return String(this.v); }
  }
  assert.equal(stored({ to: (d) => d.twoDigits(), from: (v) => new Decimal(v) }, "2.5"), "2.50");
  assert.throws(() => stored(money, "$6", number), /"\$6" is not a number/);
});

test("columns with a transformer: filter, edit and copy what is shown", async () => {
  const text = { type: "varchar", length: 100, nullable: true };
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({
    name: "StudioShown", tableName: "studio_shown",
    columns: {
      id: { type: Number, primary: true },
      active: { ...text, transformer: { to: (v) => (v === null || v === undefined ? v : v ? "Y" : "N"), from: (v) => (v === null ? v : v === "Y") } },
      tags: { ...text, transformer: { to: (v) => v && v.join(";"), from: (v) => v && v.split(";") } },
      spot: { ...text, transformer: { to: (v) => v && `${v.x},${v.y}`, from: (v) => v && { x: Number(v.split(",")[0]), y: Number(v.split(",")[1]) } } },
    },
  })] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_shown");
    await own.synchronize();
    const run = async (req) => {
      const r = await createStudioDispatcher(own)({ table: "StudioShown", ...req });
      if (!r.ok) throw new Error(r.error.message);
      return JSON.parse(JSON.stringify(r.result));
    };
    const inDb = async (id) => {
      const [r] = await own.query(`SELECT * FROM studio_shown WHERE id = ${id}`);
      return [r.active, r.tags, r.spot];
    };
    await run({ procedure: "insert", rows: [{ id: 1, active: "true", tags: '["a","b"]', spot: '{"x":1,"y":2}' }, { id: 2, active: "false", tags: '["c"]', spot: '{"x":3,"y":4}' }, { id: 3 }] });
    assert.deepEqual([await inDb(1), await inDb(2), await inDb(3)], [["Y", "a;b", "1,2"], ["N", "c", "3,4"], [null, null, null]]);
    const base = { procedure: "query", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }] };
    const { rows } = await run(base);
    assert.deepEqual(rows[1], { id: 2, active: false, tags: ["c"], spot: { x: 3, y: 4 } });
    const ids = async (column, operator, value) => (await run({ ...base, filter: g([f(column, operator, value)]) })).rows.map((r) => r.id);
    for (const [column, value] of [["active", "false"], ["tags", '["c"]'], ["spot", '{"x":3,"y":4}']]) {
      assert.deepEqual([await ids(column, "=", value), await ids(column, "in", [value]), await ids(column, "!=", value), await ids(column, "not in", [value])], [[2], [2], [1], [1, 3]], column);
      const { sql } = await run({ ...base, procedure: "view-sql", filter: g([f(column, "=", value)]) });
      assert.deepEqual((await own.query(sql)).map((r) => r.id), [2], sql);
    }
    await run({ procedure: "update", updates: [{ row: { id: 1 }, changes: { active: "false", tags: '["x","y"]', spot: '{"x":5,"y":6}' }, original: { active: true, tags: ["a", "b"], spot: { x: 1, y: 2 } } }] });
    assert.deepEqual(await inDb(1), ["N", "x;y", "5,6"]);
    await assert.rejects(run({ procedure: "update", updates: [{ row: { id: 1 }, changes: { spot: "here" } }] }), /"here" is not a value of spot/);
    assert.deepEqual(await inDb(1), ["N", "x;y", "5,6"]);
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_shown");
    await own.destroy();
  }
});

test("a MySQL SET is a list of its values: filter, edit, copy", { skip: !/mysql|mariadb/.test(DB) }, async () => {
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioSet", tableName: "studio_set", columns: { id: { type: Number, primary: true }, days: { type: "set", enum: ["mon", "tue", "all day"], nullable: true } } })] });
  await own.initialize();
  try {
    await own.query("DROP TABLE IF EXISTS studio_set");
    await own.synchronize();
    const run = async (req) => {
      const r = await createStudioDispatcher(own)({ table: "StudioSet", ...req });
      if (!r.ok) throw new Error(r.error.message);
      return JSON.parse(JSON.stringify(r.result));
    };
    const c = (await run({ procedure: "introspect" })).tables[0].columns.find((x) => x.name === "days");
    assert.deepEqual([c.type, c.group, c.isArray, c.enumValues], ["set", "string", true, ["mon", "tue", "all day"]]);
    await run({ procedure: "insert", rows: [{ id: 1, days: '["all day","mon"]' }, { id: 2, days: "tue" }, { id: 3, days: "" }, { id: 4 }] });
    const base = { procedure: "query", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }] };
    assert.deepEqual((await run(base)).rows.map((r) => r.days), [["mon", "all day"], ["tue"], [], null]);
    const ids = async (operator, value) => (await run({ ...base, filter: g([f("days", operator, value)]) })).rows.map((r) => r.id);
    assert.deepEqual(await ids("=", '["mon","all day"]'), [1]);
    assert.deepEqual(await ids("=", "all day, mon"), [1], "in any order");
    assert.deepEqual(await ids("!=", "tue"), [1, 3]);
    assert.deepEqual(await ids("in", ['["tue"]', "[]"]), [2, 3]);
    assert.deepEqual(await ids("contains", "mon"), [1]);
    assert.deepEqual((await run({ procedure: "column-stats", column: "days" })).top.length, 3);
    await run({ procedure: "update", updates: [{ row: { id: 2 }, changes: { days: '["tue","mon"]' }, original: { days: ["tue"] } }] });
    assert.equal((await own.query("SELECT days FROM studio_set WHERE id = 2"))[0].days, "mon,tue");
    await assert.rejects(run({ procedure: "update", updates: [{ row: { id: 2 }, changes: { days: "sun" } }] }), /"sun" is not one of mon, tue, all day \(days\)/);
    const { sql } = await run({ procedure: "rows-sql", rows: [{ id: 1 }] });
    assert.match(sql, /'mon,all day'/);
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_set");
    await own.destroy();
  }
});

test("long text is read in one pass", async () => {
  const { losesDigits, trimEndOf } = require("../dist/exact-json");
  const { quoteNumbers, isExactMoment } = require("../dist/pg-array");
  const { relativeDate } = require("../dist/relative-date");
  const n = 200_000;
  const where = (sql) => ({ kind: "FilterGroup", id: "root", after: "and", filters: [{ kind: "SqlFilter", id: "f", sql, after: "and" }] });
  const zeros = "0".repeat(n);
  const began = Date.now();
  assert.equal(trimEndOf("a;;", ";"), "a");
  assert.equal(losesDigits(`${zeros}1${zeros}1`), true);
  losesDigits("12345678901234567" + 'E\\"\\'.repeat(n));
  quoteNumbers('"\\'.repeat(n) + '"0');
  assert.equal(isExactMoment(`2026-01-01 00:00:00.${"1".repeat(n)}x`), false);
  assert.equal(relativeDate(`now${" ".repeat(n)}x`), undefined);
  await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 1, filter: where(";".repeat(n) + "x;") }).catch(() => {});
  await call({ procedure: "sql-lint", sql: "create ".repeat(n / 10) }).catch(() => {});
  assert.ok(Date.now() - began < 8000, `took ${Date.now() - began} ms`);
});

test("sql-lint marks the name that is wrong, not the whole statement", async () => {
  const marked = async (sql) => (await call({ procedure: "sql-lint", sql })).diagnostics.map((d) => sql.slice(d.from, d.to));
  assert.deepEqual(await marked("SELECT title, nope FROM book"), ["nope"]);
  assert.deepEqual(await marked("SELECT 1 AS x;\nSELECT 'nope' AS a, 2 AS nopes, b.nope FROM book b -- nope"), [DB === "mssql" ? "nope" : "b.nope"], "not in a string, a comment or a longer name");
  const [table] = await marked("SELECT * FROM no_such_table WHERE 1 = 1");
  assert.equal(table, "no_such_table");
  if (DB !== "postgres") assert.deepEqual(await marked("SELECT 1 AS a, no_such_function(1) AS b"), ["no_such_function"]);
});

test("SQLite: a script's open transaction is ended, and the application's own is left alone", { skip: DB !== "sqlite" }, async () => {
  const r = await call({ procedure: "raw", sql: "BEGIN; UPDATE book SET pages = -1 WHERE id = 1" });
  assert.match(r.note, /rolled it back/);
  await ds.query("UPDATE book SET pages = pages WHERE id = 1");
  await ds.transaction(async () => undefined); // fails when one is still open
  // the word alone, with nothing open
  assert.equal((await call({ procedure: "raw", sql: "SELECT 'begin' AS a" })).note, null);

  const runner = ds.createQueryRunner();
  await runner.startTransaction();
  try {
    await runner.query("UPDATE book SET pages = 12345 WHERE id = 2");
    const waiting = call({ procedure: "raw", sql: "SELECT 'begin' AS a" });
    await new Promise((ok) => setTimeout(ok, 50));
    await runner.commitTransaction();
    assert.equal((await waiting).error, null);
    assert.equal((await ds.query("SELECT pages FROM book WHERE id = 2"))[0].pages, 12345);
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await ds.query("UPDATE book SET pages = 10 WHERE id = 2");
  }
});

test("Oracle scripts: PL/SQL blocks go up to a line with a slash, and :new and :old are no parameters", () => {
  const { namedParameters } = require("../dist/adapter");
  const texts = (sql) => splitStatements(sql, "oracle").map((s) => s.text);
  assert.deepEqual(texts("SELECT 1 FROM dual; SELECT 2 FROM dual;"), ["SELECT 1 FROM dual", "SELECT 2 FROM dual"]);
  assert.deepEqual(texts("BEGIN a; b; END;\n/\nSELECT 1 FROM dual"), ["BEGIN a; b; END;", "SELECT 1 FROM dual"]);
  assert.deepEqual(texts("-- a block\nDECLARE x NUMBER; BEGIN x := 4\n/ 2; END;"), ["-- a block\nDECLARE x NUMBER; BEGIN x := 4\n/ 2; END;"], "a division");
  assert.deepEqual(texts("CREATE OR REPLACE TRIGGER t BEFORE INSERT ON b BEGIN x; END;\r\n/\r\nSELECT 1 FROM dual\r\n/"), ["CREATE OR REPLACE TRIGGER t BEFORE INSERT ON b BEGIN x; END;", "SELECT 1 FROM dual"]);
  assert.deepEqual(texts("SELECT q'[it's; ]' FROM dual; SELECT q'!;'!' FROM dual"), ["SELECT q'[it's; ]' FROM dual", "SELECT q'!;'!' FROM dual"]);
  assert.deepEqual(texts("CREATE TABLE t (a NUMBER); INSERT INTO t VALUES (1)"), ["CREATE TABLE t (a NUMBER)", "INSERT INTO t VALUES (1)"]);
  assert.deepEqual(namedParameters("BEGIN :new.a := :old.a + :x; END;", "oracle").map((p) => p.name), ["x"]);
});

test("the UI tells entities that are kept in one table apart, also in its links", () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../ui/app.js"), "utf8");
  const from = app.indexOf("  const sharesTable = "), end = app.indexOf("\n  }\n", app.indexOf("  function findTable(")) + 5;
  const ui = new Function("S", "schemaOf", `${app.slice(from, end)}; return { titleOf, tableParams, findTable };`);
  const t = (id, tableName, schema = "public") => ({ id, tableName, schema });
  const tables = [t("Content", "content"), t("Photo", "content"), t("User", "users"), t("Old", "users", "archive")];
  const { titleOf, tableParams, findTable } = ui({ meta: { tables } }, (x) => x.schema);
  assert.deepEqual(tables.map(titleOf), ["content (Content)", "content (Photo)", "users", "users"]);
  assert.deepEqual(tables.map(tableParams)[2], { table: "users" }, "other links stay as they were");
  for (const x of tables) {
    const { table, entity } = tableParams(x);
    assert.equal(findTable(table, x.schema, entity), x);
  }
  assert.equal(findTable("content", "public", undefined), tables[0], "an older link");
  assert.equal(findTable("content", "public", "Gone"), tables[0]);
});

test("\"Query in SQL\" lists the table it was asked for, whatever its name is", async () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../ui/app.js"), "utf8");
  const code = ["quoteIdent", "selectStatement"].map((name) => {
    const start = app.indexOf(`  function ${name}(`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 5);
  }).join("\n");
  const names = ["user", "order", "group", "CamelCase", "with space", "1st"];
  const own = new DataSource({ ...CONNECTIONS[DB], entities: names.map((tableName, i) => new EntitySchema({ name: `StudioName${i}`, tableName, columns: { id: { type: Number, primary: true }, mark: { type: String } } })), synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const { result: meta } = await run({ procedure: "introspect" });
    const statement = new Function("S", "isMongo", `${code}; return selectStatement;`)({ meta }, () => false);
    for (const [i, mark] of names.entries()) await own.getRepository(`StudioName${i}`).insert({ id: 1, mark });
    for (const t of meta.tables) {
      const r = await run({ procedure: "raw", sql: statement(t) });
      assert.deepEqual(r.ok ? r.result.rows.map((x) => x.mark) : r.error.message, [t.tableName]);
    }
    const [t] = meta.tables;
    const there = statement({ ...t, tableName: "t", database: "other" });
    if (DB === "mssql") assert.match(there, /FROM \[other\]\.\.\[t\];/);
    if (DB === "mysql" || DB === "mariadb") assert.match(there, /FROM `other`\.`t`\s/);
  } finally {
    const q = (name) => (DB === "mysql" || DB === "mariadb" ? `\`${name}\`` : `"${name}"`);
    for (const name of names) await own.query(`DROP TABLE ${q(name)}`);
    await own.destroy();
  }
});

test("the SQL editor puts every word that the database keeps for itself in quotes", async (t) => {
  const reserved = DB === "postgres"
    ? "SELECT word FROM pg_get_keywords() WHERE catcode IN ('R', 'T')"
    : DB === "mysql" ? "SELECT LOWER(word) AS word FROM information_schema.keywords WHERE reserved = 1" : null;
  if (!reserved) return t.skip("the database doesn't list them");
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../ui/app.js"), "utf8");
  const start = app.indexOf("  const SQL_WORDS = ");
  const quoteIdent = new Function("S", `${app.slice(start, app.indexOf("\n  }\n", start) + 5)}; return quoteIdent;`)({ meta: { driver: DB } });
  const words = (await ds.query(reserved)).map((r) => r.word);
  assert.ok(words.length > 50);
  assert.deepEqual(words.filter((w) => quoteIdent(w) === w), []);
  for (const plain of ["users", "name", "created_at", "title", "id", "email"]) assert.equal(quoteIdent(plain), plain);
});

test("a relation of an embedded entity can be joined, sorted by and set to NULL", async () => {
  const City = new EntitySchema({ name: "StudioTown", tableName: "studio_town", columns: { id: { type: Number, primary: true }, name: { type: String } } });
  const Address = new EntitySchema({ name: "StudioAddress", columns: { street: { type: String, nullable: true } }, relations: { city: { type: "many-to-one", target: "StudioTown", nullable: true } } });
  const Person = new EntitySchema({
    name: "StudioPerson",
    tableName: "studio_person",
    columns: { id: { type: Number, primary: true } },
    relations: { boss: { type: "many-to-one", target: "StudioPerson", nullable: true, lazy: true } },
    embeddeds: { address: { schema: Address, prefix: "addr" } },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [City, Person], synchronize: true });
  await own.initialize();
  try {
    await own.getRepository("StudioTown").save([{ id: 1, name: "Oslo" }, { id: 2, name: "Lima" }]);
    await own.getRepository("StudioPerson").save([{ id: 1, address: { city: { id: 1 } } }, { id: 2, address: { city: { id: 2 } } }]);
    await own.createQueryBuilder().update("StudioPerson").set({ boss: { id: 1 } }).where("id = 2").execute();
    const run = createStudioDispatcher(own);
    const t = (await run({ procedure: "introspect" })).result.tables.find((x) => x.id === "StudioPerson");
    const fk = t.columns.find((c) => c.fk?.entity === "StudioTown");
    assert.equal(fk.fk.relation, "address.city");
    assert.ok(t.relations.some((r) => r.name === fk.fk.relation));
    const joins = ["address.city.name", "boss.address.city.name"];
    const r = await run({ procedure: "query", table: "StudioPerson", pageIndex: 0, pageSize: 9, joins, sortOrder: [{ column: joins[0], direction: "asc" }] });
    assert.equal(r.ok, true, r.error?.message);
    assert.deepEqual(r.result.rows.map((x) => joins.map((j) => x[j])), [["Lima", "Oslo"], ["Oslo", null]]);
    const wrong = await run({ procedure: "query", table: "StudioPerson", pageIndex: 0, pageSize: 9, joins: ["address.city.nope"], sortOrder: [] });
    assert.equal(wrong.ok, false);
    const u = await run({ procedure: "update", table: "StudioPerson", updates: [{ row: { id: 1 }, changes: { [fk.name]: null } }] });
    assert.equal(u.ok, true, u.error?.message);
    assert.equal(u.result.rows[0][fk.name], null);
    const lazy = await run({ procedure: "update", table: "StudioPerson", updates: [{ row: { id: 2 }, changes: { bossId: null } }] });
    assert.equal(lazy.ok, true, lazy.error?.message);
    assert.equal(lazy.result.rows[0].bossId, null);
  } finally {
    await own.query("DROP TABLE studio_person");
    await own.query("DROP TABLE studio_town");
    await own.destroy();
  }
});

for (const embedded of [true, false]) {
  test(`a foreign key of two columns${embedded ? ", embedded where it points to," : ""} is saved as typed`, async () => {
    const parts = { org: { type: Number, primary: true, name: "k_org" }, code: { type: String, length: 20, primary: true, name: "k_code" } };
    const Key = new EntitySchema({ name: "StudioUnitKey", columns: parts });
    const Unit = new EntitySchema({ name: "StudioUnit", tableName: "studio_unit", columns: { ...(embedded ? {} : parts), title: { type: String, nullable: true } }, ...(embedded ? { embeddeds: { key: { schema: Key, prefix: "" } } } : {}) });
    const Item = new EntitySchema({
      name: "StudioItem",
      tableName: "studio_item",
      columns: { id: { type: Number, primary: true }, qty: { type: Number, nullable: true } },
      relations: { unit: { type: "many-to-one", target: "StudioUnit", nullable: true, createForeignKeyConstraints: false } },
    });
    const asked = [];
    const logger = Object.fromEntries(["logQuery", "logQueryError", "logQuerySlow", "logSchemaBuild", "logMigration", "log"].map((k) => [k, k === "logQuery" ? (sql) => asked.push(sql) : () => {}]));
    const own = new DataSource({ ...CONNECTIONS[DB], entities: [Unit, Item], synchronize: true, logging: ["query"], logger });
    await own.initialize();
    try {
      const run = createStudioDispatcher(own);
      const ok = async (request) => {
        const r = await run(request);
        assert.equal(r.ok, true, r.error?.message);
        return r.result.rows;
      };
      const { tables } = (await run({ procedure: "introspect" })).result;
      const key = tables.find((t) => t.id === "StudioItem").columns.filter((c) => c.fk).sort((a, b) => (a.fk.column < b.fk.column ? 1 : -1)).map((c) => c.name); // k_org, k_code
      assert.equal(key.length, 2);
      const whole = [{ column: key[0], references: "k_org" }, { column: key[1], references: "k_code" }];
      for (const c of tables.find((t) => t.id === "StudioItem").columns.filter((x) => x.fk)) assert.deepEqual([...c.fk.key].sort((a, b) => (a.references < b.references ? 1 : -1)), whole);
      const of = (row) => key.map((k) => row[k]);
      const give = (values) => Object.fromEntries(key.map((k, i) => [k, values[i]]).filter(([, v]) => v !== undefined));
      const [added, none] = await ok({ procedure: "insert", table: "StudioItem", rows: [{ id: "1", ...give(["1", "a"]) }, { id: "2", ...give([null, null]) }] });
      assert.deepEqual([of(added), of(none)], [[1, "a"], [null, null]]);
      const change = async (values, more = {}) => of((await ok({ procedure: "update", table: "StudioItem", updates: [{ row: { id: 2 }, changes: { ...give(values), ...more } }] }))[0]);
      assert.deepEqual(await change(["1", "a"]), [1, "a"]);
      assert.deepEqual(await change([undefined, "b"], { qty: "4" }), [1, "b"]);
      assert.deepEqual(await change(["0", undefined]), [0, "b"]);
      assert.deepEqual(await change([undefined, null]), [0, null], "the other half stays");
      // YugabyteDB makes that NULL, where it is written as itself
      if (DB === "postgres") assert.deepEqual(asked.filter((sql) => /^UPDATE/.test(sql) && /("\w+") = \1/.test(sql)), []);
      assert.deepEqual(await change([null, null]), [null, null]);
      const [after] = await ok({ procedure: "query", table: "StudioItem", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "desc" }] });
      assert.equal(after.qty, 4);
    } finally {
      await own.query("DROP TABLE studio_item");
      await own.query("DROP TABLE studio_unit");
      await own.destroy();
    }
  });
}

test("keys that share a column (a tenant) are saved whole, alone and together", async () => {
  const key = (part) => ({ tenant: { type: Number, primary: true }, [part]: { type: Number, primary: true } });
  const Room = new EntitySchema({ name: "StudioRoom", tableName: "studio_room", columns: key("no") });
  const Guest = new EntitySchema({ name: "StudioGuest", tableName: "studio_guest", columns: key("nr") });
  const to = (target, part, name) => ({
    type: "many-to-one",
    target,
    nullable: true,
    createForeignKeyConstraints: false,
    joinColumn: [{ name: "tenantId", referencedColumnName: "tenant" }, { name, referencedColumnName: part }],
  });
  const Stay = new EntitySchema({
    name: "StudioStay",
    tableName: "studio_stay",
    columns: { id: { type: Number, primary: true }, tenantId: { type: Number } },
    relations: { room: to("StudioRoom", "no", "room_no"), guest: to("StudioGuest", "nr", "guest_nr") },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Room, Guest, Stay], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const row = async (request) => {
      const r = await run({ table: "StudioStay", ...request });
      assert.equal(r.ok, true, r.error?.message);
      const { tenantId, room_no, guest_nr } = r.result.rows[0];
      return [tenantId, room_no, guest_nr];
    };
    const change = (changes) => row({ procedure: "update", updates: [{ row: { id: 1 }, changes }] });
    assert.deepEqual(await row({ procedure: "insert", rows: [{ id: "1", tenantId: "5", room_no: "1" }] }), [5, 1, null]);
    assert.deepEqual(await change({ guest_nr: "7" }), [5, 1, 7]);
    assert.deepEqual(await change({ tenantId: "6", room_no: "2" }), [6, 2, 7]);
    assert.deepEqual(await change({ tenantId: "8", room_no: "3", guest_nr: "4" }), [8, 3, 4]);
    assert.deepEqual(await change({ room_no: null }), [8, null, 4]);
    assert.deepEqual(await change({ room_no: "0", guest_nr: null }), [8, 0, null]);
    assert.deepEqual(await change({ tenantId: "0", guest_nr: "1" }), [0, 0, 1]);
  } finally {
    for (const t of ["studio_stay", "studio_guest", "studio_room"]) await own.query(`DROP TABLE ${t}`);
    await own.destroy();
  }
});

test("a decimal key of more digits than a number holds is stored as typed, also in junction tables", { skip: DB === "sqlite" && "SQLite has no such type" }, async () => {
  const Tag = new EntitySchema({ name: "StudioBigTag", tableName: "studio_big_tag", columns: { id: { type: Number, primary: true } } });
  const Doc = new EntitySchema({
    name: "StudioBig",
    tableName: "studio_big",
    columns: { nr: { type: "decimal", precision: 18, scale: 0, primary: true }, qty: { type: Number, nullable: true } },
    relations: { tags: { type: "many-to-many", target: "StudioBigTag", joinTable: { name: "studio_big_tags" } } },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [Tag, Doc], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const rows = async (request) => {
      const r = await run(request);
      assert.equal(r.ok, true, r.error?.message);
      return r.result.rows;
    };
    const all = (table) => rows({ procedure: "query", table, pageIndex: 0, pageSize: 9, sortOrder: [] });
    const [a, b, c] = ["123456789012345678", "123456789012345679", "123456789012345671"];
    assert.deepEqual(await rows({ procedure: "insert", table: "StudioBig", rows: [{ nr: a, qty: "1" }, { nr: b, qty: "2" }] }), [{ nr: a, qty: 1 }, { nr: b, qty: 2 }]);
    const taken = await run({ procedure: "insert", table: "StudioBig", rows: [{ nr: a }] });
    assert.match(taken.error.message, /exists already/);
    assert.deepEqual(await rows({ procedure: "insert", table: "StudioBig", rows: [{ nr: a, qty: "5" }], existing: "update" }), [{ nr: a, qty: 5 }]);
    assert.deepEqual(await rows({ procedure: "update", table: "StudioBig", updates: [{ row: { nr: b }, changes: { nr: c } }] }), [{ nr: c, qty: 2 }]);
    assert.deepEqual(await all("StudioBig"), [{ nr: c, qty: 2 }, { nr: a, qty: 5 }]);
    await own.getRepository("StudioBigTag").insert({ id: 1 });
    const { tables } = (await run({ procedure: "introspect" })).result;
    const junction = tables.find((t) => t.kind === "junction");
    const link = Object.fromEntries(junction.columns.map((x) => [x.name, x.fk.entity === "StudioBig" ? a : 1]));
    assert.deepEqual(await rows({ procedure: "insert", table: junction.id, rows: [link] }), [link]);
    assert.deepEqual(await all(junction.id), [link]);
  } finally {
    for (const t of ["studio_big_tags", "studio_big", "studio_big_tag"]) await own.query(`DROP TABLE ${t}`);
    await own.destroy();
  }
});

test("a row whose key the database makes by default is added and found again", async () => {
  const made = { postgres: "gen_random_uuid()", mssql: "newid()" }[DB] ?? (DB === "sqlite" || DB === "sqljs" ? "(lower(hex(randomblob(8))))" : "(uuid())");
  const E = new EntitySchema({
    name: "StudioMade",
    tableName: "studio_made",
    columns: {
      id: { type: { postgres: "uuid", mssql: "uniqueidentifier" }[DB] ?? String, primary: true, default: () => made, ...(DB === "postgres" || DB === "mssql" ? {} : { length: 40 }) },
      part: { type: Number, primary: true, default: 7 },
      name: { type: String, nullable: true },
    },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [E], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const r = await run({ procedure: "insert", table: "StudioMade", rows: [{ name: "a" }, { name: "b" }, { part: "8", name: "c" }] });
    assert.equal(r.ok, true, r.error?.message);
    assert.deepEqual(r.result.rows.map((x) => [x.part, x.name]), [[7, "a"], [7, "b"], [8, "c"]]);
    assert.equal(new Set(r.result.rows.map((x) => x.id)).size, 3);
    const all = await run({ procedure: "query", table: "StudioMade", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "name", direction: "asc" }] });
    assert.deepEqual(all.result.rows, r.result.rows);
  } finally {
    await own.query("DROP TABLE studio_made");
    await own.destroy();
  }
});

test("rows of a table whose identity is always generated can be copied as SQL and run again", { skip: DB !== "postgres" && "PostgreSQL only" }, async () => {
  const E = new EntitySchema({
    name: "StudioAlways",
    tableName: "studio_always",
    columns: { id: { type: Number, primary: true, generated: "identity", generatedIdentity: "ALWAYS" }, name: { type: String } },
  });
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [E], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const { rows } = (await run({ procedure: "insert", table: "StudioAlways", rows: [{ name: "a" }] })).result;
    const { sql } = (await run({ procedure: "rows-sql", table: "StudioAlways", rows })).result;
    await run({ procedure: "delete", table: "StudioAlways", rows });
    await own.query(sql);
    assert.deepEqual(await own.getRepository("StudioAlways").find(), rows);
  } finally {
    await own.query("DROP TABLE studio_always");
    await own.destroy();
  }
});

test("a procedure of thousands of statements is split at once, and ]] is part of a name", { skip: DB !== "sqlite" && "no database needed" }, () => {
  const { splitStatements } = require("../dist/sql-text");
  const lines = "  UPDATE t SET a = 1, b = 'x;y' WHERE id = 2; -- a line\n".repeat(6000);
  const long = {
    mssql: `CREATE PROCEDURE p AS BEGIN\n${lines}END\nGO\nSELECT 1`,
    oracle: `CREATE PROCEDURE p AS BEGIN\n${lines}END;\n/\nSELECT 1`,
    sqlite: `CREATE TRIGGER t AFTER INSERT ON x BEGIN\n${lines}END;\nSELECT 1`,
    postgres: `CREATE FUNCTION f() RETURNS int BEGIN ATOMIC\n${lines}SELECT CASE WHEN true THEN 1 END; END;\nSELECT 1`,
  };
  for (const [driver, sql] of Object.entries(long)) {
    const started = Date.now();
    const parts = splitStatements(sql, driver);
    assert.equal(parts.length, 2, driver);
    assert.equal(parts[1].text, "SELECT 1");
    assert.ok(Date.now() - started < 3000, `${driver}: ${Date.now() - started} ms`); // was a minute and a half
  }
  assert.deepEqual(splitStatements("SELECT 1 AS [a]];b]; SELECT 2", "mssql").map((p) => p.text), ["SELECT 1 AS [a]];b]", "SELECT 2"]);
});

test("Format keeps the lines that only a database's own tools read: GO, a slash, DELIMITER", { skip: DB !== "sqlite" && "no database needed" }, () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "../ui/app.js"), "utf8");
  const code = ["skipSqlToken", "sqlToolLine", "sqlSections"].map((name) => {
    const start = app.indexOf(`  function ${name}(`);
    return app.slice(start, app.indexOf("\n  }\n", start) + 5);
  }).join("\n");
  // [text] is laid out, "text" stays as it is
  const cut = (driver, sql) => new Function("S", `${code}; return sqlSections;`)({ meta: { driver } })(sql).filter((s) => s.text.trim()).map((s) => (s.keep ? s.text : [s.text.trim()]));
  assert.deepEqual(cut("mssql", "CREATE PROC p AS SELECT 1; SELECT 2\nGO\nEXEC p\n go 5 -- times\nSELECT 'a\nGO\n'"), [["CREATE PROC p AS SELECT 1; SELECT 2"], "GO", ["EXEC p"], "go 5 -- times", ["SELECT 'a\nGO\n'"]]);
  assert.deepEqual(cut("oracle", "BEGIN a := 6\n / 2; END;\n/\nSELECT 1 FROM dual"), [["BEGIN a := 6\n / 2; END;"], "/", ["SELECT 1 FROM dual"]]);
  assert.deepEqual(
    cut("mysql", "select 1;\nDELIMITER $$\n\n  create procedure p() begin\n  select 1; end$$\n\ndelimiter ;\nselect 2"),
    [["select 1;"], "DELIMITER $$", "  create procedure p() begin\n  select 1; end$$", "delimiter ;", ["select 2"]],
  );
  assert.deepEqual(cut("postgres", "SELECT 1\nGO\n/\nDELIMITER $$"), [["SELECT 1\nGO\n/\nDELIMITER $$"]]);
});

test("a request without its table or SQL, or with something else in their place, says so", async () => {
  const dispatch = createStudioDispatcher(ds);
  for (const request of [{ procedure: "query" }, { procedure: "insert", table: {}, rows: [] }, { procedure: "table-ddl", table: 5 }]) {
    assert.equal((await dispatch(request)).error.message, "`table` must be text", JSON.stringify(request));
  }
  for (const sql of [undefined, null, 5, ["SELECT 1"]]) {
    for (const procedure of ["raw", "sql-lint", "sql-explain", "db-object-save"]) assert.equal((await dispatch({ procedure, type: "view", sql })).error.message, "`sql` must be text", procedure);
  }
  assert.equal((await dispatch({ procedure: "insights", sort: {} })).error.message, "`sort` must be text");
});

test("big numbers and moments are exact however the application set up its driver", { skip: !/postgres|mysql|mariadb/.test(DB) && "other drivers have no such options" }, async () => {
  const E = new EntitySchema({
    name: "StudioExact",
    tableName: "studio_exact",
    columns: { id: { type: "bigint", primary: true }, price: { type: "decimal", precision: 24, scale: 2 }, at: { type: DB === "postgres" ? "timestamptz" : "timestamp", nullable: true }, name: { type: String } },
  });
  const { types } = DB === "postgres" ? require("pg") : {};
  const options = DB === "postgres"
    ? { extra: { types: { getTypeParser: (oid, format) => (oid === 20 || oid === 1700 ? Number : types.getTypeParser(oid, format)) } } }
    : { supportBigNumbers: false, bigNumberStrings: false, dateStrings: true, timezone: "+02:00", extra: { decimalNumbers: true } };
  const own = new DataSource({ ...CONNECTIONS[DB], ...options, entities: [E], synchronize: true });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const rows = async (request) => {
      const r = await run(request);
      assert.equal(r.ok, true, r.error?.message);
      return r.result.rows;
    };
    const at = "2024-02-29T10:20:30.000Z";
    const even = { id: 9007199254740992, price: "1234567890123456789.12", at, name: "even" }, odd = { ...even, id: "9007199254740993", name: "odd" };
    const plain = (list) => JSON.parse(JSON.stringify(list)).sort((a, b) => (a.name < b.name ? -1 : 1));
    assert.deepEqual(plain(await rows({ procedure: "insert", table: "StudioExact", rows: [even, odd] })), [even, odd]);
    const all = () => rows({ procedure: "query", table: "StudioExact", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "name", direction: "asc" }] });
    const loaded = await all();
    assert.deepEqual(plain(loaded), [even, odd], "as they are stored");
    await rows({ procedure: "update", table: "StudioExact", updates: [{ row: { id: loaded[1].id }, changes: { name: "odder" }, original: { name: "odd" } }] });
    assert.deepEqual((await all()).map((r) => r.name), ["even", "odder"], "that row, not the one its rounded key belongs to");
    assert.equal((await rows({ procedure: "insert", table: "StudioExact", rows: [{ ...odd, name: "oddest" }], existing: "update" }))[0].name, "oddest");
    assert.deepEqual((await all()).map((r) => r.name), ["even", "oddest"]);
    await run({ procedure: "delete", table: "StudioExact", rows: [{ id: loaded[1].id }] });
    assert.deepEqual((await all()).map((r) => r.name), ["even"]);
    assert.deepEqual((await rows({ procedure: "insert", table: "StudioExact", rows: [{ id: "7", price: "1.50", name: "small" }] }))[0], { id: 7, price: 1.5, at: null, name: "small" }, "as the driver gives it where nothing is lost");
  } finally {
    await own.query("DROP TABLE studio_exact");
    await own.destroy();
  }
});

test("a save is compared with the row in the table, not with the one in TypeORM's cache", async () => {
  const N = new EntitySchema({
    name: "StudioFresh",
    tableName: "studio_fresh",
    columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 } },
    relations: { parent: { type: "many-to-one", target: "StudioFresh", joinColumn: { name: "parentId" }, treeParent: true, nullable: true, onDelete: "NO ACTION" }, children: { type: "one-to-many", target: "StudioFresh", inverseSide: "parent", treeChildren: true } },
    trees: [{ type: "materialized-path" }],
  });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [N], synchronize: true, cache: { alwaysEnabled: true, duration: 60000 } }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const table = "StudioFresh";
    const save = async (row) => {
      const r = await run({ procedure: "insert", table, rows: [row], existing: "update" });
      assert.equal(r.ok, true, r.error?.message);
      return r.result.rows[0].name;
    };
    assert.equal(await save({ id: 1, name: "first" }), "first");
    assert.equal(await save({ id: 1, name: "first" }), "first", "the row is there now");
    await own.query("UPDATE studio_fresh SET name = 'theirs'");
    assert.equal(await save({ id: 1, name: "first" }), "first");
    assert.equal(await save({ id: 2, name: "below", parentId: 1 }), "below");
    assert.deepEqual((await own.query("SELECT name, mpath FROM studio_fresh ORDER BY id")).map((r) => ({ ...r })), [{ name: "first", mpath: "1." }, { name: "below", mpath: "1.2." }]);
    const repo = own.getRepository("StudioFresh");
    await repo.find();
    await own.query("UPDATE studio_fresh SET name = 'later'");
    assert.deepEqual((await repo.find()).map((r) => r.name).sort(), ["below", "first"], "the application's own cache is as it was");
  } finally {
    await own.query("DROP TABLE studio_fresh");
    await own.destroy();
  }
});

test("a day is the same day whatever zone the driver reads dates in", { skip: DB === "sqlite" && "SQLite keeps dates as text" }, async () => {
  const zone = process.env.TZ;
  const options = { postgres: {}, mssql: { options: { ...CONNECTIONS.mssql.options, useUTC: true } } }[DB] ?? { timezone: "Z" };
  const shout = { to: (v) => v && String(v).replace("!", ""), from: (v) => v && `${v}!` };
  const E = new EntitySchema({
    name: "StudioDay",
    tableName: "studio_day",
    columns: { day: { type: "date", primary: true }, utc: { type: "date", utc: true }, loud: { type: "date", transformer: shout }, at: { type: "time" }, n: { type: Number } },
  });
  const own = await new DataSource({ ...CONNECTIONS[DB], ...options, entities: [E], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => {
      const r = await run({ table: "StudioDay", ...request });
      assert.equal(r.ok, true, r.error?.message);
      return JSON.parse(JSON.stringify(r.result));
    };
    const text = { mssql: (c) => `CONVERT(varchar(10), ${c}, 23)`, postgres: (c) => `CAST(${c} AS text)` }[DB] ?? ((c) => `CAST(${c} AS char)`);
    const stored = async () => ({ ...(await own.query(`SELECT ${["day", "utc", "loud"].map((c) => `${text(c)} AS ${c}`).join(", ")}, n FROM studio_day`))[0] });
    for (const tz of ["America/St_Johns", "Asia/Phnom_Penh"]) {
      process.env.TZ = tz;
      const day = "2026-03-01", row = { day, utc: day, loud: `${day}!`, at: "04:30:00", n: 1 };
      const is = async (n, d = day) => assert.deepEqual(await stored(), { day: d, utc: d, loud: d, n }, tz);
      assert.deepEqual((await go({ procedure: "insert", rows: [row] })).rows, [row], tz);
      await is(1);
      const page = { procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [] };
      const [shown] = (await go(page)).rows;
      assert.deepEqual(shown, row, tz);
      for (const c of ["day", "utc", "loud", "at"]) assert.equal((await go({ ...page, filter: g([f(c, "=", shown[c])]) })).rows.length, 1, `${tz}: ${c}`);
      await go({ procedure: "update", updates: [{ row: shown, changes: { ...shown, n: 2 }, original: shown }] });
      await is(2);
      await go({ procedure: "insert", rows: [{ ...row, n: 3 }], existing: "update" });
      await is(3);
      const { sql } = await go({ procedure: "rows-sql", rows: [shown] });
      await own.query("DELETE FROM studio_day");
      await own.query(sql);
      await is(3);
      const next = "2026-03-02";
      await go({ procedure: "update", updates: [{ row: shown, changes: { day: next, utc: next, loud: `${next}!` } }] });
      await is(3, next);
      assert.equal((await go({ procedure: "delete", rows: [{ day: next }] })).affected, 1);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    await own.query("DROP TABLE studio_day");
    await own.destroy();
  }
});

test("a date column takes the day as it is written, and nothing that isn't a whole date", async () => {
  const zone = process.env.TZ;
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioSpelled", tableName: "studio_spelled", columns: { id: { type: Number, primary: true }, day: { type: "date" }, at: { type: Date, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    for (const tz of ["America/St_Johns", "Asia/Phnom_Penh"]) {
      process.env.TZ = tz;
      for (const timeZone of [undefined, "Europe/Paris"]) {
        const save = async (row) => run({ procedure: "insert", table: "StudioSpelled", timeZone, rows: [{ id: 1, ...row }], existing: "update" });
        for (const text of ["2026-03-05", "2026-3-5", "2026/03/05", "3/5/2026", "March 5, 2026", "5 Mar 2026", "Thu, 05 Mar 2026 10:00:00 GMT", "Thu Mar 05 2026 23:30:00 GMT-0500 (Eastern Standard Time)", "2026-03-05T23:30:00Z", "2026-03-05T01:00:00+14:00", "05.03.2026", "5.3.2026 14:30"]) {
          const r = await save({ day: text });
          assert.equal(r.ok ? r.result.rows[0].day : r.error.message, "2026-03-05", `${tz} ${timeZone}: ${text}`);
        }
        assert.equal((await save({ day: "2026" })).result.rows[0].day, "2026-01-01");
        for (const text of ["March 5", "1.5", "12/25", "45000", "2026-02-30", "31.02.2026", "13.13.2026"]) assert.match((await save({ day: text })).error?.message ?? text, /is not a valid date \(day\)/);
        const { rows } = (await save({ day: "2026-03-05", at: "05.03.2026 9:05" })).result;
        const at = new Date(rows[0].at);
        assert.equal(timeZone ? at.toISOString() : at.toString().slice(0, 24), timeZone ? "2026-03-05T08:05:00.000Z" : "Thu Mar 05 2026 09:05:00");
        assert.match((await save({ day: "2026-03-05", at: "45000" })).error?.message ?? "", /is not a valid date \(at\)/);
      }
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    await own.query("DROP TABLE studio_spelled");
    await own.destroy();
  }
});

test("a time with AM or PM, and SQL Server's times with every digit", async () => {
  for (const options of DB === "mssql" ? [{}, { options: { ...CONNECTIONS.mssql.options, useUTC: true } }] : [{}]) {
    const own = await new DataSource({ ...CONNECTIONS[DB], ...options, entities: [new EntitySchema({ name: "StudioClock", tableName: "studio_clock", columns: { id: { type: Number, primary: true }, at: { type: "time" } } })], synchronize: true }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const go = async (request) => run({ table: "StudioClock", ...request });
      const save = async (at) => { const r = await go({ procedure: "insert", rows: [{ id: 1, at }], existing: "update" }); return r.ok ? r.result.rows[0].at.padEnd(8, ":00") : r.error.message; };
      const find = async (value) => (await go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f("at", "=", value)]) })).result.rows.length;
      for (const [text, want] of [["1:30 PM", "13:30:00"], ["12:15 am", "00:15:00"], ["12:00 p.m.", "12:00:00"], ["11 PM", "23:00:00"], ["9:05:07 AM", "09:05:07"], ["13:30:15", "13:30:15"]]) {
        assert.equal(await save(text), want, text);
        assert.equal(await find(text), 1, text);
      }
      if (DB !== "mssql") continue;
      for (const text of ["13:30:15.1234567", "13:30:15.12", "13:30:15.0000001", "23:59:59.9999999"]) {
        assert.equal(await save(text), text);
        assert.equal((await own.query("SELECT CONVERT(varchar(16), at, 114) AS t FROM studio_clock"))[0].t, text.padEnd(16, "0"));
        assert.equal(await find(text), 1, text);
        const page = { pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f("at", "=", text)]) };
        assert.equal((await own.query((await go({ procedure: "view-sql", ...page })).result.sql)).length, 1, text);
        const raw = (await go({ procedure: "raw", sql: "SELECT at FROM studio_clock" })).result;
        assert.equal((raw.results?.[0] ?? raw).rows[0].at, text);
        const { sql } = (await go({ procedure: "rows-sql", rows: [{ id: 1 }] })).result;
        assert.ok(sql.includes(`N'${text}'`), sql);
        await own.query("DELETE FROM studio_clock");
        await own.query(sql);
        assert.equal(await find(text), 1, text);
      }
      for (const text of ["13.30", "25:00", "noon", "13", "-01:00"]) assert.match(await save(text), /is not a valid time \(at\)/);
    } finally {
      await own.query("DROP TABLE studio_clock");
      await own.destroy();
    }
  }
});

test("a number with separators or a fraction too many is refused, not cut", async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioSum", tableName: "studio_sum", columns: { id: { type: Number, primary: true }, price: { type: "decimal", precision: 12, scale: 2, nullable: true }, big: { type: "bigint", nullable: true }, n: { type: Number, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = (request) => run({ table: "StudioSum", ...request });
    const save = async (row) => { const r = await go({ procedure: "insert", rows: [{ id: 1, ...row }], existing: "update" }); return r.ok ? r.result.rows[0] : r.error.message; };
    const wrong = DB === "postgres" ? /invalid input syntax|is not a number/ : /is not a number/;
    for (const text of ["1,234.50", "1.234,50", "1 000", "5%", "1/2", "true"]) for (const column of ["price", "big", "n"]) assert.match(String(await save({ [column]: text })), wrong, `${column}: ${text}`);
    for (const text of ["1234.5", " 1234.50 ", "+1234.5", "1.2345e3"]) assert.equal(Number((await save({ price: text })).price), 1234.5, text);
    assert.equal(String((await save({ big: "9007199254740993" })).big), "9007199254740993");
    assert.equal((await save({ n: "5.0" })).n, 5);
    if (DB === "sqlite") return; // stores 1.5 as 1.5
    for (const row of [{ n: "1.5" }, { n: 1.5 }, { big: ".5" }]) assert.match(await save(row), DB === "postgres" ? /invalid input syntax/ : /"0?\.5" is not a whole number \(big\)|"1\.5" is not a whole number \(n\)/);
    assert.match((await go({ procedure: "update", updates: [{ row: { id: 1 }, changes: { n: "2.5" } }] })).error.message, /invalid input syntax|not a whole number/);
    const page = { procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [] };
    if (DB !== "postgres") assert.equal((await go({ ...page, filter: g([f("n", ">", "4.5")]) })).result.rows.length, 1, "in a filter it means something");
  } finally {
    await own.query("DROP TABLE studio_sum");
    await own.destroy();
  }
});

test("text that its column would store as something else is refused", async () => {
  const my = /mysql|mariadb/.test(DB), ms = DB === "mssql";
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioFits", tableName: "studio_fits", columns: {
    code: { type: "varchar", length: 10, primary: true }, name: { type: "varchar", length: 10, nullable: true }, tags: { type: "simple-array", nullable: true },
    ...(ms ? { wide: { type: "nvarchar", length: 10, nullable: true } } : {}), ...(my ? { size: { type: "enum", enum: ["s", "10"], nullable: true } } : {}),
  } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = (request) => run({ table: "StudioFits", ...request });
    const save = async (row) => { const r = await go({ procedure: "insert", rows: [{ code: "a", ...row }], existing: "update" }); return r.ok ? r.result.rows[0] : r.error.message; };
    assert.deepEqual((await save({ tags: '["x","y z"]' })).tags, ["x", "y z"]);
    assert.match(await save({ tags: '["x,y","z"]' }), /"x,y" can't be one element of tags/);
    assert.equal((await save({ name: "caf\u00e9 \u201cx\u201d?" })).name, "caf\u00e9 \u201cx\u201d?");
    if (my) {
      assert.equal((await save({ size: "10" })).size, "10");
      assert.match(await save({ size: "1" }), /"1" is not one of s, 10 \(size\)/);
    }
    if (!ms) return assert.equal((await save({ name: "\u4e2d\ud83d\ude00" })).name, "\u4e2d\ud83d\ude00");
    assert.match(await save({ name: "a \u4e2d" }), /"\u4e2d" can't be stored in name: its type, varchar,/);
    assert.match(await save({ name: "\ud83d\ude00" }), /"\ud83d\ude00" can't be stored in name/);
    assert.match(await save({ code: "\u4e2d" }), /can't be stored in code/);
    assert.match((await go({ procedure: "update", updates: [{ row: { code: "a" }, changes: { name: "\u4e2d" } }] })).error.message, /can't be stored in name/);
    assert.equal((await save({ wide: "\u4e2d\ud83d\ude00" })).wide, "\u4e2d\ud83d\ude00");
    assert.match(await save({ wide: "12345678901" }), /11 characters are too many for wide, which takes 10/);
    const { rows } = (await go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [] })).result;
    assert.deepEqual(rows.map((r) => [r.code, r.name]), [["a", "caf\u00e9 \u201cx\u201d?"]], "nothing of what was refused is stored");
  } finally {
    await own.query("DROP TABLE studio_fits");
    await own.destroy();
  }
});

test("an error in a save says which of the rows it is about", async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioWhich", tableName: "studio_which", columns: { id: { type: Number, primary: true }, n: { type: Number, nullable: true }, name: { type: String, length: 50, nullable: false, unique: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const save = async (request) => { const r = await run({ procedure: "save", table: "StudioWhich", ...request }); return r.ok ? r.result : r.error.at; };
    const row = (id, more) => ({ id, name: `row ${id}`, ...more });
    await save({ rows: [row(1), row(2), row(3)] });
    const edit = (id, changes) => ({ row: { id }, changes });
    assert.deepEqual(await save({ rows: [row(4), row(5, { n: "x" }), row(6)] }), { in: "rows", index: 1 }, "found by Studio");
    assert.deepEqual(await save({ rows: [row(4), row(5), row(6, { name: "row 4" })] }), { in: "rows", index: 2 }, "found by the database");
    assert.deepEqual(await save({ rows: [row(4)], updates: [edit(1, { n: 1 }), edit(2, { name: "row 3" })] }), { in: "updates", index: 1 });
    assert.deepEqual(await save({ updates: [edit(1, { n: 1 }), edit(2, { n: "1,5" })] }), { in: "updates", index: 1 });
    if (DB !== "sqlite" && DB !== "postgres") assert.deepEqual(await save({ rows: [row(4), row(5, { n: 1.5 })] }), { in: "rows", index: 1 });
    assert.equal(await save({ rows: [row(1), row(4)] }), undefined, "rows that exist are named by their keys");
    assert.equal(await own.getRepository("StudioWhich").count(), 3);
  } finally {
    await own.query("DROP TABLE studio_which");
    await own.destroy();
  }
});

test("a filter by a number that the column can't hold compares with that number", async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioWide", tableName: "studio_wide", columns: { id: { type: "bigint", primary: true }, i: { type: "int" }, n: { type: "decimal", precision: 12, scale: 2 } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const find = async (column, operator, value) => {
      const r = await run({ procedure: "query", table: "StudioWide", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f(column, operator, value)]) });
      return r.ok ? r.result.rows.map((x) => Number(x.i)).sort().join("") : r.error.message;
    };
    const saved = await run({ procedure: "insert", table: "StudioWide", rows: [0, 1, 2, 3].map((x) => ({ id: x + 1, i: x, n: x })) });
    assert.equal(saved.ok, true, saved.error?.message);
    const is = { "=": (a, b) => a === b, "!=": (a, b) => a !== b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b };
    for (const column of ["i", "n"]) for (const value of ["1.5", "2.999", "-0.5", "1.004", "2.0", "1e0", "99999999999", "-99999999999"]) for (const operator in is) {
      assert.equal(await find(column, operator, value), [0, 1, 2, 3].filter((x) => is[operator](x, Number(value))).join(""), `${column} ${operator} ${value}`);
    }
    for (const column of ["i", "n"]) {
      assert.equal(await find(column, "in", "1,2.999"), "1");
      assert.equal(await find(column, "not in", "1,2.999"), "023");
      assert.equal(await find(column, "between", ["0.999", "2.001"]), "12");
    }
    assert.equal(await find("id", "<=", "1.5"), "0");
    const { result } = await run({ procedure: "query", table: "StudioWide", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f("id", "=", "9007199254740993123")]) });
    assert.doesNotMatch(result.sql, /CAST\(:/, "a key is compared as it is, so that its index is used");
  } finally {
    await own.query("DROP TABLE studio_wide");
    await own.destroy();
  }
});

test("milliseconds are stored, shown, filtered by and undone", async () => {
  const type = { sqlite: "datetime", postgres: "timestamp", mysql: "datetime", mariadb: "datetime", mssql: "datetime" }[DB];
  const precision = /mysql|mariadb/.test(DB) ? { precision: 3 } : {};
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioMs", tableName: "studio_ms", columns: { at: { type, ...precision, primary: true }, v: { type, ...precision, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => { const r = await run({ table: "StudioMs", ...request }); assert.equal(r.ok, true, r.error?.message); return r.result; };
    const at = "2026-03-05T13:30:15.997Z", other = "2026-03-05T13:30:15.000Z", v = "2026-01-02T03:04:05.250Z";
    const iso = (rows) => rows.map((r) => [r.at, r.v].map((x) => x && new Date(x).toISOString()));
    assert.deepEqual(iso((await go({ procedure: "insert", rows: [{ at, v }, { at: other }] })).rows), [[at, v], [other, null]]);
    const find = async (operator, value) => iso((await go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f("at", operator, value)]) })).rows).map(([x]) => x);
    assert.deepEqual(await find("=", at), [at]);
    assert.deepEqual(await find("<", at), [other]);
    assert.deepEqual(await find("in", [at]), [at]);
    const later = "2026-01-02T03:04:05.750Z";
    const { rows } = await go({ procedure: "update", updates: [{ row: { at }, changes: { v: later }, original: { v } }] });
    assert.deepEqual(iso(rows), [[at, later]], "the row with these milliseconds is changed, to these");
    await go({ procedure: "delete", rows: [{ at }] });
    assert.deepEqual(await find("is not null"), [other]);
  } finally {
    await own.query("DROP TABLE studio_ms");
    await own.destroy();
  }
});

test("a server that isn't in strict mode doesn't store a part of a value", { skip: !/mysql|mariadb/.test(DB) }, async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioLax", tableName: "studio_lax", columns: {
    code: { type: "varchar", length: 5, primary: true }, name: { type: "varchar", length: 5, nullable: true }, pad: { type: "char", length: 5, nullable: true }, n: { type: "tinyint", nullable: true },
    price: { type: "decimal", precision: 5, scale: 2, nullable: true }, size: { type: "enum", enum: ["s", "m"], nullable: true }, slug: { type: "varchar", length: 50, nullable: true },
  } })], synchronize: true }).initialize();
  try {
    own.driver.pool.on("connection", (c) => c.query("SET sql_mode = ''"));
    await own.query("SET sql_mode = ''");
    const run = createStudioDispatcher(own);
    const save = async (request) => { const r = await run({ procedure: "save", table: "StudioLax", ...request }); return r.ok ? r.result : r.error; };
    const fine = await save({ rows: [{ code: "a", name: "abcde", pad: "ab  ", n: 127, price: "1.005", size: "m" }] });
    assert.deepEqual(fine.inserted?.map((r) => [r.name, r.pad, r.n, r.price, r.size]), [["abcde", "ab", 127, "1.01", "m"]], fine.message);
    for (const [changes, stores] of [[{ name: "abcdef" }, "abcde"], [{ n: 300 }, "127"], [{ n: "-300" }, "-128"], [{ price: "12345.6" }, "999.99"], [{ size: "xl" }, ""]]) {
      const [[column, value]] = Object.entries(changes);
      for (const [request, at] of [[{ rows: [{ code: "b" }, { code: "c", ...changes }] }, { in: "rows", index: 1 }], [{ updates: [{ row: { code: "a" }, changes }] }, { in: "updates", index: 0 }]]) {
        const { message, at: where } = await save(request);
        assert.equal(message, `"${value}" doesn't fit in ${column}: this server, which is not in strict mode, stores "${stores}"`);
        assert.deepEqual(where, at);
      }
    }
    assert.match((await save({ rows: [{ code: "abcdef" }] })).message, /"abcdef" doesn't fit in code/);
    assert.deepEqual(await own.query("SELECT code, name, n, price, size FROM studio_lax"), [{ code: "a", name: "abcde", n: 127, price: "1.01", size: "m" }], "nothing of these is stored");
    // what a trigger of the application makes shorter is no loss where the server is strict
    await own.query("CREATE TRIGGER studio_lax_slug BEFORE INSERT ON studio_lax FOR EACH ROW SET NEW.slug = LEFT(NEW.slug, 3)");
    for (const c of await Promise.all([1, 2, 3].map(() => own.driver.obtainMasterConnection()))) { await new Promise((ok) => c.query("SET sql_mode = 'STRICT_ALL_TABLES'", ok)); c.release(); }
    own.driver.pool.removeAllListeners("connection");
    const strict = await save({ rows: [{ code: "d", slug: "abcdef" }] });
    assert.equal(strict.inserted?.[0].slug, "abc", strict.message);
  } finally {
    await own.query("DROP TABLE studio_lax");
    await own.destroy();
  }
});

test("a moment keeps its digits after the milliseconds when typed, and when an edit is undone", { skip: DB === "sqlite" || /sqljs/.test(DB) }, async () => {
  const type = { postgres: "timestamptz", mysql: "datetime", mariadb: "timestamp", mssql: "datetime2" }[DB];
  const precision = /mysql|mariadb/.test(DB) ? { precision: 6 } : {};
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioMicro", tableName: "studio_micro", columns: { at: { type, ...precision, primary: true }, v: { type, ...precision, nullable: true }, low: { type, precision: 0, nullable: true }, n: { type: Number, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => { const r = await run({ table: "StudioMicro", procedure: "save", ...request }); assert.equal(r.ok, true, r.error?.message); return r.result; };
    const digits = async (column) => (await own.query(`SELECT ${DB === "mssql" ? `DATEPART(ns, ${column}) / 1000` : DB === "postgres" ? `CAST(EXTRACT(microseconds FROM ${column}) AS int) % 1000000` : `MICROSECOND(${column})`} AS d FROM studio_micro`)).map((r) => Number(r.d));
    const at = "2026-03-05T13:30:15.123456Z", v = "2026-01-02 03:04:05.250007";
    const { inserted: [row] } = await go({ rows: [{ at, v, low: v }] });
    assert.deepEqual([await digits("at"), await digits("v"), await digits("low")], [[123456], [250007], [0]]);
    assert.equal(new Date(row.at).toISOString(), "2026-03-05T13:30:15.123Z", "shown with milliseconds");
    const shown = JSON.parse(JSON.stringify(row));
    const edit = await go({ updates: [{ row: { at: shown.at }, changes: { v: "2020-01-01 00:00:00", n: 1 }, original: { v: shown.v, n: null } }] });
    assert.deepEqual(await digits("v"), [0]);
    assert.deepEqual(edit.former, [{ v: shown.v.replace(".250Z", ".250007Z") }]);
    await go({ updates: [{ row: { at: shown.at }, changes: { ...edit.former[0], n: null } }] });
    assert.deepEqual([await digits("at"), await digits("v")], [[123456], [250007]], "as it was");
    assert.equal((await go({ updates: [{ row: { at: shown.at }, changes: { n: 2 } }] })).former, undefined);
    await go({ rows: [{ at, v: "2026-01-02 03:04:05.000009" }], existing: "update" });
    assert.deepEqual([await digits("at"), await digits("v")], [[123456], [9]], "an import that updates the row");
    const again = await run({ table: "StudioMicro", procedure: "save", rows: [{ at: shown.at, n: 3 }] });
    assert.equal(again.error?.name, "RowExists", "an export's key, with milliseconds");
    await go({ rows: [{ at: shown.at, n: 3 }], existing: "update" });
    assert.deepEqual([await digits("at"), (await own.getRepository("StudioMicro").find()).map((r) => r.n)], [[123456], [3]]);
    const { inserted: [second] } = await go({ rows: [{ at: "2026-03-05T13:30:15.123457Z", v: "2026-01-02 03:04:05.000001" }] });
    assert.equal(second.n, null, "the new row, not the other one");
    assert.deepEqual((await digits("v")).sort((a, b) => a - b), [1, 9], "the other row is left alone");
    assert.deepEqual((await digits("at")).sort(), [123456, 123457], "two in one millisecond, told apart by what was typed");
  } finally {
    await own.query("DROP TABLE studio_micro");
    await own.destroy();
  }
});

test("a datetimeoffset keeps the offset that was typed, and the one it had when an edit is undone", { skip: DB !== "mssql" }, async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioOffset", tableName: "studio_offset", columns: { id: { type: Number, primary: true }, at: { type: "datetimeoffset", nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => { const r = await run({ table: "StudioOffset", procedure: "save", ...request }); assert.equal(r.ok, true, r.error?.message); return r.result; };
    const stored = async () => (await own.query("SELECT CONVERT(varchar(40), at, 121) AS at FROM studio_offset"))[0].at;
    await go({ rows: [{ id: 1 }] });
    for (const [typed, kept] of [
      ["2026-01-05T10:11:12+07:00", "2026-01-05 10:11:12.0000000 +07:00"],
      ["2026-01-05 10:11:12.1234567 -03:30", "2026-01-05 10:11:12.1234567 -03:30"],
      ["2026-01-05T23:30:00.5-09:00", "2026-01-05 23:30:00.5000000 -09:00"],
      ["2026-01-05T10:11:12+00:00", "2026-01-05 10:11:12.0000000 +00:00"],
    ]) {
      const { updated: [row] } = await go({ updates: [{ row: { id: 1 }, changes: { at: typed } }] });
      assert.equal(await stored(), kept);
      assert.equal(new Date(row.at).getTime(), new Date(typed.replace(" -", "-").replace(/(\.\d{3})\d+/, "$1")).getTime());
      const { former } = await go({ updates: [{ row: { id: 1 }, changes: { at: "2020-01-01" } }] });
      await go({ updates: [{ row: { id: 1 }, changes: { at: former[0].at } }] });
      assert.equal(await stored(), kept, "undone");
    }
  } finally {
    await own.query("DROP TABLE studio_offset");
    await own.destroy();
  }
});

test("a date in the first century, such as .NET's 0001-01-01, stays in it", async () => {
  const type = { sqlite: "datetime", postgres: "timestamptz", mysql: null, mariadb: null, mssql: "datetime2" }[DB];
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioEarly", tableName: "studio_early", columns: { id: { type: Number, primary: true }, day: { type: "date", nullable: true }, ...(type ? { at: { type, nullable: true } } : {}) } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    for (const timeZone of [undefined, "UTC"]) {
      const go = async (request) => { const r = await run({ table: "StudioEarly", timeZone, ...request }); assert.equal(r.ok, true, r.error?.message); return r.result; };
      const text = (column) => (DB === "mssql" ? `CONVERT(varchar(10), ${column}, 23)` : `CAST(${column} AS ${/mysql|mariadb/.test(DB) ? "CHAR" : "TEXT"})`);
      for (const day of ["0001-01-01", "0099-12-31", "1700-02-28", "1899-12-31"]) {
        await go({ procedure: "insert", rows: [{ id: 1, day, ...(type ? { at: `${day} 12:00:00` } : {}) }] });
        const [row] = await own.query(`SELECT ${text("day")} AS day${type ? `, ${text("at")} AS at` : ""} FROM studio_early`);
        assert.equal(row.day, day);
        if (type) assert.equal(String(row.at).slice(0, 10), day);
        const find = async (column, operator, value) => (await go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f(column, operator, value)]) })).rows.length;
        assert.deepEqual([await find("day", "=", day), await find("day", "<=", day), await find("day", "<", day), await find("day", "in", [day])], [1, 1, 0, 1], day);
        if (type) assert.deepEqual([await find("at", "=", `${day} 12:00:00`), await find("at", ">", `${day} 12:00:00`)], [1, 0], day);
        await go({ procedure: "delete", rows: [{ id: 1 }] });
      }
    }
  } finally {
    await own.query("DROP TABLE studio_early");
    await own.destroy();
  }
});

test("a date that the database's default wrote is found by its value, and is a key like others", async () => {
  const type = { sqlite: "datetime", postgres: "timestamptz", mysql: "datetime", mariadb: "datetime", mssql: "datetime2" }[DB];
  const now = { sqlite: "datetime('now')", mssql: "getdate()" }[DB] ?? "CURRENT_TIMESTAMP";
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioMade", tableName: "studio_made", columns: { at: { type, primary: true, default: () => now }, made: { type: Date, createDate: true }, n: { type: Number, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => { const r = await run({ table: "StudioMade", ...request }); assert.equal(r.ok, true, r.error?.message); return JSON.parse(JSON.stringify(r.result)); };
    await own.query("INSERT INTO studio_made (n) VALUES (1)");
    const page = (filter) => go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter });
    const [row] = (await page()).rows;
    const later = new Date(new Date(row.made).getTime() + 10).toISOString(); // `datetime` of SQL Server has steps of 3 ms
    const count = async (operator, value) => (await page(g([f("made", operator, value)]))).rows.length;
    for (const [operator, value, n] of [["=", row.made, 1], ["!=", row.made, 0], [">=", row.made, 1], [">", row.made, 0], ["<=", row.made, 1], ["<", row.made, 0], ["in", [row.made], 1], ["not in", [row.made], 0], ["between", [row.made, row.made], 1],
      ["=", later, 0], ["<", later, 1], [">=", later, 0], ["=", new Date(row.made).toLocaleDateString("sv"), 1]]) assert.equal(await count(operator, value), n, `${operator} ${value}`);
    const { rows: [saved] } = await go({ procedure: "update", updates: [{ row: { at: row.at }, changes: { n: 2 }, original: { n: 1 } }] });
    assert.equal(saved.n, 2, "the key finds the row");
    const taken = await run({ table: "StudioMade", procedure: "insert", rows: [{ at: row.at }] });
    assert.equal(taken.error?.name, "RowExists");
    assert.equal((await go({ procedure: "delete", rows: [{ at: row.at }] })).affected, 1);
  } finally {
    await own.query("DROP TABLE studio_made");
    await own.destroy();
  }
});

test("SQLite: a whole number beyond 2^53 is exact in any number column, and finds its own row", { skip: DB !== "sqlite" }, async () => {
  const [near, id] = ["9007199254740992", "9007199254740993"];
  for (const type of [Number, "integer", "int", "bigint", "numeric"]) {
    const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioWhole", tableName: "studio_whole", columns: { id: { type, primary: true }, v: { type, nullable: true }, n: { type: String, nullable: true } } })], synchronize: true }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const go = async (request) => { const r = await run({ table: "StudioWhole", ...request }); assert.equal(r.ok, true, r.error?.message); return JSON.parse(JSON.stringify(r.result)); };
      const stored = async () => (await own.query("SELECT CAST(id AS TEXT) || ' ' || CAST(v AS TEXT) || ' ' || typeof(v) || ' ' || n AS r FROM studio_whole ORDER BY id")).map((x) => x.r);
      await own.query(`INSERT INTO studio_whole VALUES (${near}, 1, 'a'), (${id}, ${id}, 'b')`);
      const page = (filter) => go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter });
      const row = (await page()).rows.find((x) => x.n === "b");
      assert.deepEqual([row.id, row.v], [id, id], String(type));
      assert.deepEqual((await page()).rows.find((x) => x.n === "a").v, 1, "small ones stay numbers");
      await go({ procedure: "update", updates: [{ row: { id: row.id }, changes: { n: "B", v: "9007199254740995" } }] });
      assert.deepEqual(await stored(), [`${near} 1 integer a`, `${id} 9007199254740995 integer B`]);
      assert.deepEqual((await page(g([f("id", "=", id)]))).rows.map((x) => x.n), ["B"]);
      assert.deepEqual((await page(g([f("id", "in", [id])]))).rows.map((x) => x.n), ["B"]);
      await go({ procedure: "insert", rows: [{ id: "9007199254740997", v: "-9223372036854775808", n: "c" }] });
      await go({ procedure: "insert", existing: "update", rows: [{ id: "9007199254740997", n: "C" }] });
      await go({ procedure: "delete", rows: [{ id: row.id }] });
      assert.deepEqual(await stored(), [`${near} 1 integer a`, "9007199254740997 -9223372036854775808 integer C"], String(type));
    } finally {
      await own.query("DROP TABLE studio_whole");
      await own.destroy();
    }
  }
});

test("SQLite: a property of type Number shows the number that is stored, with its decimals", { skip: DB !== "sqlite" }, async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioPrice", tableName: "studio_price", columns: { id: { type: Number, primary: true }, price: { type: Number, nullable: true } } })], synchronize: true }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const go = async (request) => { const r = await run({ table: "StudioPrice", ...request }); assert.equal(r.ok, true, r.error?.message); return JSON.parse(JSON.stringify(r.result)); };
    const stored = async () => (await own.query("SELECT price FROM studio_price ORDER BY id")).map((x) => x.price);
    await own.getRepository("StudioPrice").save([{ id: 1, price: 19.99 }, { id: 2, price: 1e21 }, { id: 3, price: 3 }, { id: 4, price: null }]);
    const page = (filter) => go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }], filter });
    assert.deepEqual((await page()).rows.map((x) => x.price), [19.99, 1e21, 3, null]);
    assert.deepEqual((await page(g([f("price", "=", 19.99)]))).rows.map((x) => x.id), [1]);
    await go({ procedure: "save", updates: [{ row: { id: 1 }, changes: { price: 5 }, original: { price: 19.99 } }] });
    const { updated } = await go({ procedure: "save", updates: [{ row: { id: 1 }, changes: { price: 19.99 }, original: { price: 5 } }] });
    assert.equal(updated[0].price, 19.99);
    assert.deepEqual(await stored(), [19.99, 1e21, 3, null]);
    await go({ procedure: "insert", existing: "update", rows: [{ id: 1, price: "19" }, { id: 5, price: "2.5" }] });
    assert.deepEqual(await stored(), [19, 1e21, 3, null, 2.5], "an import that takes the decimals off");
  } finally {
    await own.query("DROP TABLE studio_price");
    await own.destroy();
  }
});

test("a geometry keeps its coordinate system when it is edited, and when that is undone", { skip: !/mysql|mariadb|mssql/.test(DB) }, async () => {
  const types = DB === "mssql" ? ["geometry", "geography"] : ["geometry", "point"];
  const point = (x, y) => (DB === "mssql" ? `POINT (${x} ${y})` : `POINT(${x} ${y})`);
  for (const type of types) for (const srid of [undefined, 4326]) for (const nullable of [true, false]) {
    const own = await new DataSource({ ...CONNECTIONS[DB], ...(DB === "mysql" ? { legacySpatialSupport: false } : {}), entities: [new EntitySchema({ name: "StudioPlace", tableName: "studio_place", columns: { id: { type: Number, primary: true }, g: { type, nullable, ...(srid ? { srid } : {}) } } })], synchronize: true }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const what = `${type} ${srid} ${nullable}`;
      const go = async (request) => { const r = await run({ table: "StudioPlace", ...request }); assert.equal(r.ok, true, `${what}: ${r.error?.message}`); return r.result; };
      const stored = async () => (await own.query(DB === "mssql" ? "SELECT CONCAT(g.STSrid, ';', g.ToString()) AS g FROM studio_place" : "SELECT CONCAT(ST_SRID(g), ';', ST_AsText(g)) AS g FROM studio_place"))[0]?.g;
      const usual = srid ?? (type === "geography" ? 4326 : 0);
      await go({ procedure: "insert", rows: [{ id: 1, g: "POINT(1 2)" }] });
      assert.equal(await stored(), `${usual};${point(1, 2)}`, what);
      await go({ procedure: "delete", rows: [{ id: 1 }] });
      // declared or not, the row's own system counts
      const other = type === "geography" ? 4269 : 3857;
      await go({ procedure: "insert", rows: [{ id: 1, g: ` srid = ${other}; POINT(1.5 2)` }] });
      assert.equal(await stored(), `${other};${point(1.5, 2)}`, what);
      const { rows: [row] } = await go({ procedure: "query", pageIndex: 0, pageSize: 9, sortOrder: [], filter: g([f("g", "=", "POINT(1.5 2)")]) });
      assert.equal(row.g, point(1.5, 2));
      const { former } = await go({ procedure: "save", updates: [{ row: { id: 1 }, changes: { g: "POINT(3 4)" }, original: { g: row.g } }] });
      assert.equal(await stored(), `${other};${point(3, 4)}`, what);
      assert.equal(former[0].g, `SRID=${other};${point(1.5, 2)}`);
      if (nullable) await go({ procedure: "update", updates: [{ row: { id: 1 }, changes: { g: null } }] });
      await go({ procedure: "update", updates: [{ row: { id: 1 }, changes: former[0] }] });
      assert.equal(await stored(), `${other};${point(1.5, 2)}`, what);
      await go({ procedure: "insert", existing: "update", rows: [{ id: 1, g: "POINT(5 6)" }] });
      assert.equal(await stored(), `${other};${point(5, 6)}`, what);
      const bad = await run({ procedure: "update", table: "StudioPlace", updates: [{ row: { id: 1 }, changes: { g: "SRID=4326;POINT(5" } }] });
      assert.equal(bad.ok, false);
      assert.equal(await stored(), `${other};${point(5, 6)}`, "what isn't a geometry changes nothing");
    } finally {
      await own.query("DROP TABLE studio_place");
      await own.destroy();
    }
  }
});

test("an export has every row, whatever the key", async () => {
  const [type, options] = { sqlite: ["datetime"], postgres: ["timestamptz"], mysql: ["datetime", { precision: 6 }], mariadb: ["datetime", { precision: 6 }], mssql: ["datetime2"] }[DB];
  const upside = { to: (v) => (v === null || v === undefined ? v : 5000 - Number(v)), from: (v) => (v === null || v === undefined ? v : 5000 - Number(v)) };
  const tables = [
    ["StudioTick", { at: { type, primary: true, ...options }, n: { type: "integer" } }, (i) => `'2026-01-01 10:00:00.${String(i + 300).padStart(6, "0")}'`],
    ["StudioDown", { at: { type: "integer", primary: true, transformer: upside }, n: { type: "integer" } }, (i) => i],
  ];
  for (const [name, columns, key] of tables) {
    const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name, tableName: "studio_tick", columns })], synchronize: true }).initialize();
    try {
      const run = createStudioDispatcher(own);
      for (let at = 0; at < 2500; at += 500) await own.query(`INSERT INTO studio_tick VALUES ${Array.from({ length: 500 }, (_, i) => `(${key(at + i)}, ${at + i})`).join(", ")}`);
      const r = await run({ procedure: "export", table: name, sortOrder: [] });
      assert.equal(r.ok, true, r.error?.message);
      assert.deepEqual([r.result.rows.length, new Set(r.result.rows.map((x) => x.n)).size, r.result.truncated], [2500, 2500, false], name);
      const part = (await run({ procedure: "export", table: name, sortOrder: [], limit: 1200 })).result;
      assert.deepEqual([part.rows.length, part.total, part.truncated], [1200, 2500, true]);
    } finally {
      await own.query("DROP TABLE studio_tick");
      await own.destroy();
    }
  }
});

test("an exported file imported again gives the same data, down to microseconds, offsets and coordinate systems", { skip: DB === "sqlite" }, async () => {
  const my = { at: ["datetime", "'2026-01-05 10:11:12.123456'", "CAST(at AS CHAR)", { precision: 6 }], g: ["point", "ST_GeomFromText('POINT(1 2)', 4326)", "CONCAT(ST_SRID(g), ST_AsText(g))"] };
  const columns = {
    postgres: { at: ["timestamptz", "'2026-01-05 10:11:12.123456Z'", "CAST(at AS TEXT)"], local: ["timestamp", "'2026-01-05 10:11:12.000001'", "CAST(local AS TEXT)"] },
    mysql: my, mariadb: my,
    mssql: { at: ["datetime2", "'2026-01-05 10:11:12.1234567'", "CONVERT(varchar(40), at, 126)"], old: ["datetime", "'2026-01-05 10:11:12.997'", "CONVERT(varchar(40), old, 126)"], z: ["datetimeoffset", "'2026-01-05 10:11:12.5 +07:00'", "CONVERT(varchar(40), z, 126)"], g: ["geography", "geography::STGeomFromText('POINT(1 2)', 4269)", "CONCAT(g.STSrid, g.ToString())"] },
  }[DB];
  const names = Object.keys(columns);
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    ...(DB === "mysql" ? { legacySpatialSupport: false } : {}), // what TypeORM 0.3 needs for MySQL 8
    entities: [
      new EntitySchema({ name: "StudioOwner", tableName: "studio_owner", columns: { id: { type: Number, primary: true }, name: { type: String } } }),
      new EntitySchema({ name: "StudioKept", tableName: "studio_kept", columns: { id: { type: Number, primary: true }, ...Object.fromEntries(names.map((n) => [n, { type: columns[n][0], nullable: true, ...columns[n][3] }])) }, relations: { owner: { type: "many-to-one", target: "StudioOwner", nullable: true } } }),
    ],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const stored = () => own.query(`SELECT id, ${names.map((n) => `${columns[n][2]} AS ${n}`).join(", ")} FROM studio_kept ORDER BY id`);
    await own.query("INSERT INTO studio_owner VALUES (1, 'Ann')");
    await own.query(`INSERT INTO studio_kept (id, ${names.join(", ")}) VALUES (1, ${names.map((n) => columns[n][1]).join(", ")}), (2, ${names.map(() => "NULL").join(", ")})`);
    await own.query(DB === "postgres" ? 'UPDATE studio_kept SET "ownerId" = 1' : "UPDATE studio_kept SET ownerId = 1");
    const before = await stored();
    for (const joins of [undefined, ["owner.name"]]) for (const sortOrder of [[], [{ column: "at", direction: "desc" }]]) {
      const file = await run({ procedure: "export", table: "StudioKept", sortOrder, joins });
      assert.equal(file.ok, true, file.error?.message);
      const rows = JSON.parse(JSON.stringify(file.result.rows));
      assert.deepEqual(Object.keys(rows[0]).sort(), [...file.result.columns].sort());
      if (joins) assert.equal(rows[0]["owner.name"], "Ann");
      await own.query("DELETE FROM studio_kept");
      const r = await run({ procedure: "insert", table: "StudioKept", rows: rows.map((x) => { delete x["owner.name"]; return x; }) });
      assert.equal(r.ok, true, r.error?.message);
      assert.deepEqual(await stored(), before);
    }
  } finally {
    await own.query("DROP TABLE studio_kept");
    await own.query("DROP TABLE studio_owner");
    await own.destroy();
  }
});

test("MySQL's 0000-00-00 and its years before 1000 are shown, found, copied and undone as they are", { skip: DB !== "mysql" && DB !== "mariadb" }, async () => {
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    extra: { connectionLimit: 1 }, // for the sql_mode below
    entities: [new EntitySchema({ name: "StudioLegacy", tableName: "studio_legacy", columns: { id: { type: Number, primary: true }, d: { type: "date", nullable: true }, at: { type: "datetime", nullable: true } } })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const stored = () => own.query("SELECT id, CAST(d AS CHAR) AS d, CAST(at AS CHAR) AS at FROM studio_legacy ORDER BY id");
    await own.query("SET SESSION sql_mode = ''");
    await own.query("INSERT INTO studio_legacy VALUES (1, '0000-00-00', '0000-00-00 00:00:00'), (2, '2026-03-00', '2026-03-00 10:00:00'), (3, '0001-01-01', '0099-12-31 10:00:00'), (4, '2026-01-05', '2026-01-05 10:00:00')");
    const before = await stored();
    const page = await run({ procedure: "query", table: "StudioLegacy", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }] });
    const rows = JSON.parse(JSON.stringify(page.result.rows));
    assert.deepEqual(rows.map((r) => r.d), before.map((r) => r.d));
    assert.deepEqual(rows.slice(0, 2).map((r) => r.at), ["0000-00-00 00:00:00", "2026-03-00 10:00:00"]);
    assert.equal(new Date(rows[3].at).getTime(), new Date("2026-01-05T10:00:00").getTime());
    const raw = await run({ procedure: "raw", sql: "SELECT * FROM studio_legacy ORDER BY id" });
    assert.deepEqual(JSON.parse(JSON.stringify(raw.result.rows)), rows.map(({ id, d, at }) => ({ id, d, at })));
    const copied = await run({ procedure: "rows-sql", table: "StudioLegacy", rows: [{ id: 1 }] });
    assert.match(copied.result.sql, /'0000-00-00', '0000-00-00 00:00:00'/);

    await own.query("SET SESSION sql_mode = ''"); // the console leaves a fresh session behind

    // emptied and undone
    const emptied = await run({ procedure: "save", table: "StudioLegacy", updates: rows.map((r) => ({ row: { id: r.id }, changes: { d: null, at: null }, original: { d: r.d, at: r.at } })) });
    assert.equal(emptied.ok, true, emptied.error?.message);
    const undone = await run({ procedure: "update", table: "StudioLegacy", updates: rows.map((r) => ({ row: { id: r.id }, changes: { d: r.d, at: r.at } })) });
    assert.equal(undone.ok, true, undone.error?.message);
    assert.deepEqual(await stored(), before);
    await own.query("DELETE FROM studio_legacy");
    assert.equal((await run({ procedure: "insert", table: "StudioLegacy", rows })).ok, true);
    assert.deepEqual(await stored(), before);

    // a server that takes no such date finds and keeps those that are there
    await own.query("SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE'");
    const ids = async (column, operator, value) => {
      const r = await run({ procedure: "query", table: "StudioLegacy", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }], filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column, operator, value, after: "and" }] } });
      assert.equal(r.ok, true, r.error?.message);
      return r.result.rows.map((x) => x.id);
    };
    assert.deepEqual(await ids("d", "=", "0000-00-00"), [1]);
    assert.deepEqual(await ids("d", "!=", "0000-00-00"), [2, 3, 4]);
    assert.deepEqual(await ids("d", "in", ["0000-00-00", "2026-03-00"]), [1, 2]);
    assert.deepEqual(await ids("at", "=", "0000-00-00 00:00:00"), [1]);
    assert.deepEqual(await ids("at", "=", "2026-03-00 10:00"), [2]);
    const refused = await run({ procedure: "update", table: "StudioLegacy", updates: [{ row: { id: 4 }, changes: { d: "0000-00-00" } }] });
    assert.match(refused.error.message, /Incorrect date value/);
    assert.deepEqual(await stored(), before);
  } finally {
    await own.query("DROP TABLE studio_legacy");
    await own.destroy();
  }
});

test("PostgreSQL's dates before the year 1 and after 9999 are shown, found and undone", { skip: DB !== "postgres" }, async () => {
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({ name: "StudioEra", tableName: "studio_era", columns: { id: { type: Number, primary: true }, d: { type: "date", nullable: true } } })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const stored = () => own.query("SELECT id, CAST(d AS TEXT) AS d FROM studio_era ORDER BY id");
    await own.query("INSERT INTO studio_era VALUES (1, '0044-03-15 BC'), (2, '0001-12-31 BC'), (3, '0001-01-01'), (4, '12026-01-05'), (5, 'infinity')");
    const before = await stored();
    const query = async (filter) => {
      const r = await run({ procedure: "query", table: "StudioEra", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }], ...(filter ? { filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "d", after: "and", ...filter }] } } : {}) });
      assert.equal(r.ok, true, r.error?.message);
      return JSON.parse(JSON.stringify(r.result.rows, (k, v) => (v === Infinity ? "Infinity" : v)));
    };
    const rows = await query();
    assert.deepEqual(rows.map((r) => r.d), ["0044-03-15 BC", "0001-12-31 BC", "0001-01-01", "12026-01-05", "Infinity"]);
    const raw = await run({ procedure: "raw", sql: "SELECT d FROM studio_era ORDER BY id LIMIT 4" });
    assert.deepEqual(raw.result.rows.map((r) => r.d), rows.slice(0, 4).map((r) => r.d));
    for (const r of rows) assert.deepEqual((await query({ operator: "=", value: r.d })).map((x) => x.id), [r.id]);
    assert.deepEqual((await query({ operator: "<", value: "0001-12-31 bc" })).map((x) => x.id), [1]);
    const update = (changes) => run({ procedure: "update", table: "StudioEra", updates: rows.map((r) => ({ row: { id: r.id }, changes: { d: changes(r) } })) });
    assert.equal((await update(() => null)).ok, true);
    const undone = await update((r) => r.d);
    assert.equal(undone.ok, true, undone.error?.message);
    assert.deepEqual(await stored(), before);
    const none = await run({ procedure: "update", table: "StudioEra", updates: [{ row: { id: 1 }, changes: { d: "0044-02-30 BC" } }] });
    assert.match(none.error.message, /out of range/);
  } finally {
    await own.query("DROP TABLE studio_era");
    await own.destroy();
  }
});

test("a @VirtualColumn, which the entity has a query for, is shown, filtered, sorted and exported like the others", async () => {
  const q = (n) => own.driver.escape(n);
  const own = new DataSource({
    ...CONNECTIONS[DB],
    entities: [
      new EntitySchema({
        name: "StudioTeam", tableName: "studio_team",
        columns: {
          id: { type: Number, primary: true }, name: { type: String },
          size: { type: Number, virtualProperty: true, query: (alias) => `SELECT COUNT(*) FROM ${q("studio_player")} ${q("p")} WHERE ${q("p")}.${q("teamId")} = ${alias}.${q("id")}` },
        },
      }),
      new EntitySchema({ name: "StudioPlayer", tableName: "studio_player", columns: { id: { type: Number, primary: true }, name: { type: String } }, relations: { team: { type: "many-to-one", target: "StudioTeam", nullable: true } } }),
    ],
    synchronize: true,
  });
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (request) => {
      const r = await run(request);
      assert.equal(r.ok, true, `${request.procedure}: ${r.error?.message}`);
      return r.result;
    };
    const added = await ok({ procedure: "insert", table: "StudioTeam", rows: [{ id: 1, name: "Red" }, { id: 2, name: "Blue" }, { id: 3, name: "Green" }] });
    assert.deepEqual(added.rows.map((r) => Number(r.size)), [0, 0, 0]);
    await ok({ procedure: "insert", table: "StudioPlayer", rows: [{ id: 1, name: "Ann", teamId: 2 }, { id: 2, name: "Bob", teamId: 2 }, { id: 3, name: "Cy", teamId: 1 }] });

    const column = (await ok({ procedure: "introspect" })).tables.find((t) => t.id === "StudioTeam").columns.find((c) => c.name === "size");
    assert.deepEqual([column.isInsertable, column.isUpdatable], [false, false]);
    const query = (more = {}) => ok({ procedure: "query", table: "StudioTeam", pageIndex: 0, pageSize: 2, sortOrder: [{ column: "size", direction: "desc" }], ...more });
    const filter = (column, operator, value) => ({ kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column, operator, value, after: "and" }] });
    assert.deepEqual((await query()).rows.map((r) => [r.name, r.size]), [["Blue", 2], ["Red", 1]]);
    assert.deepEqual((await query({ filter: filter("size", "=", 0) })).rows.map((r) => r.name), ["Green"]);
    assert.equal((await query({ filter: filter("size", ">=", 1) })).filteredRowCount, 2);
    assert.deepEqual((await query({ search: "0" })).rows, []); // the search doesn't run the query for every row
    assert.match((await ok({ procedure: "view-sql", table: "StudioTeam", pageIndex: 0, pageSize: 2, sortOrder: [] })).sql, /COUNT\(\*\)/);

    // of a related row
    const players = await ok({ procedure: "query", table: "StudioPlayer", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "team.size", direction: "asc" }, { column: "id", direction: "asc" }], joins: ["team.name", "team.size"], filter: filter("team.size", ">", 0) });
    assert.deepEqual(players.rows.map((r) => [r.name, r["team.name"], Number(r["team.size"])]), [["Cy", "Red", 1], ["Ann", "Blue", 2], ["Bob", "Blue", 2]]);

    const saved = await ok({ procedure: "save", table: "StudioTeam", updates: [{ row: { id: 2 }, changes: { name: "Navy" }, original: { name: "Blue" } }] });
    assert.deepEqual([saved.updated[0].name, Number(saved.updated[0].size)], ["Navy", 2]);
    assert.equal((await run({ procedure: "update", table: "StudioTeam", updates: [{ row: { id: 2 }, changes: { size: 5 } }] })).ok, false);
    const file = await ok({ procedure: "export", table: "StudioTeam", sortOrder: [] });
    assert.deepEqual(file.rows.map((r) => Number(r.size)), [1, 2, 0]);
    assert.doesNotMatch((await ok({ procedure: "rows-sql", table: "StudioTeam", rows: [{ id: 1 }] })).sql, /size/);
    assert.match((await run({ procedure: "column-stats", table: "StudioTeam", column: "size" })).error.message, /no statistics/);
    assert.equal((await ok({ procedure: "delete", table: "StudioTeam", rows: [{ id: 3 }] })).affected, 1);
    assert.deepEqual((await ok({ procedure: "sql-schema" })).namespace.studio_team, ["id", "name"]);
  } finally {
    for (const t of ["studio_player", "studio_team"]) await own.query(`DROP TABLE ${q(t)}`);
    await own.destroy();
  }
});

test("relations that neither side joins are left out, and don't keep Studio from loading", async () => {
  const many = (target, inverseSide) => ({ type: "many-to-many", target, inverseSide }), one = (target, inverseSide) => ({ type: "one-to-one", target, inverseSide });
  const id = { id: { type: Number, primary: true } };
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [
      new EntitySchema({ name: "StudioWriter", tableName: "studio_writer", columns: id, relations: { books: many("StudioTome", "writers"), prizes: many("StudioTome"), desk: one("StudioTome", "owner"), chair: one("StudioTome") } }),
      new EntitySchema({ name: "StudioTome", tableName: "studio_tome", columns: id, relations: { writers: many("StudioWriter", "books"), owner: one("StudioWriter", "desk"), editor: { type: "many-to-one", target: "StudioWriter", nullable: true } } }),
    ],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const r = await run({ procedure: "introspect" });
    assert.equal(r.ok, true, r.error?.message);
    assert.deepEqual(r.result.tables.map((t) => [t.id, t.relations.map((x) => x.name)]).sort(), [["StudioTome", ["editor"]], ["StudioWriter", []]]);
    assert.equal((await run({ procedure: "insert", table: "StudioWriter", rows: [{ id: 1 }] })).ok, true);
  } finally {
    for (const t of ["studio_tome", "studio_writer"]) await own.query(`DROP TABLE ${own.driver.escape(t)}`);
    await own.destroy();
  }
});

test("SQLite's jsonb columns are shown, filtered, sorted and edited as JSON", { skip: DB !== "sqlite" }, async (t) => {
  const own = new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({ name: "StudioDoc", tableName: "studio_doc", columns: { id: { type: Number, primary: true }, a: { type: "json", nullable: true }, b: { type: "json", nullable: true, transformer: { to: (v) => ({ wrap: v }), from: (v) => v?.wrap } } } })],
    synchronize: true,
  });
  if (!own.driver.supportedDataTypes.includes("jsonb")) return t.skip("this TypeORM has no jsonb for SQLite");
  for (const c of ["a", "b"]) own.options.entities[0].options.columns[c].type = "jsonb";
  await own.initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (request) => {
      const r = await run(request);
      assert.equal(r.ok, true, `${request.procedure}: ${r.error?.message}`);
      return JSON.parse(JSON.stringify(r.result));
    };
    await own.getRepository("StudioDoc").save([{ id: 1, a: { x: 2 }, b: [1, 2] }, { id: 2, a: { x: 1 }, b: "t" }, { id: 3, a: null, b: null }]);
    const query = (more) => ok({ procedure: "query", table: "StudioDoc", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }], ...more });
    const { rows } = await query();
    assert.deepEqual(rows.slice(0, 2), [{ id: 1, a: { x: 2 }, b: [1, 2] }, { id: 2, a: { x: 1 }, b: "t" }]);
    const ids = async (operator, value) => (await query({ filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "a", operator, value, after: "and" }] } })).rows.map((r) => r.id);
    assert.deepEqual(await ids("=", '{"x":2}'), [1]);
    assert.deepEqual(await ids("contains", '"x":1'), [2]);
    assert.deepEqual((await query({ search: '"x":1' })).rows.map((r) => r.id), [2]);
    assert.deepEqual((await query({ sortOrder: [{ column: "a", direction: "desc" }] })).rows.map((r) => r.id), [1, 2, 3]);

    const saved = await ok({ procedure: "save", table: "StudioDoc", updates: [{ row: { id: 1 }, changes: { a: '{"x":3}', b: "[5]" }, original: { a: { x: 2 }, b: [1, 2] } }] });
    assert.deepEqual(saved.updated, [{ id: 1, a: { x: 3 }, b: [5] }]);
    const stored = () => own.query("SELECT id, typeof(a) AS kind, json(a) AS a, json(b) AS b FROM studio_doc ORDER BY id");
    const before = await stored();
    assert.deepEqual(before[0], { id: 1, kind: "blob", a: '{"x":3}', b: '{"wrap":[5]}' });
    // copied and exported, and put back
    const copy = (await ok({ procedure: "rows-sql", table: "StudioDoc", rows: [{ id: 1 }, { id: 2 }] })).sql;
    const file = (await ok({ procedure: "export", table: "StudioDoc", sortOrder: [] })).rows;
    assert.deepEqual(file[0], { id: 1, a: { x: 3 }, b: [5] });
    await own.query("DELETE FROM studio_doc WHERE id < 3");
    for (const statement of copy.split("\n")) await own.query(statement);
    assert.deepEqual(await stored(), before);
  } finally {
    await own.query("DROP TABLE studio_doc");
    await own.destroy();
  }
});

test("a table whose entity has an order of its own is counted, paged and searched", async () => {
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({ name: "StudioRanked", tableName: "studio_ranked", orderBy: { rank: "DESC" }, columns: { at: { type: DB === "postgres" ? "timestamp" : "datetime", primary: true }, rank: { type: Number }, name: { type: String, length: 20 } }, relations: { boss: { type: "many-to-one", target: "StudioRanked", nullable: true } } })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (request) => {
      const r = await run({ table: "StudioRanked", ...request });
      assert.equal(r.ok, true, `${request.procedure}: ${r.error?.message}`);
      return r.result;
    };
    const at = (n) => `2026-01-0${n}T10:00:00.000Z`;
    await ok({ procedure: "insert", rows: [{ at: at(1), rank: 1, name: "a" }, { at: at(2), rank: 3, name: "b" }, { at: at(3), rank: 2, name: "c" }] });
    for (const more of [{}, { search: "b" }, { sortOrder: [{ column: "name", direction: "desc" }] }, { joins: ["boss.name"] }]) {
      const r = await ok({ procedure: "query", pageIndex: 0, pageSize: 2, sortOrder: [], ...more });
      assert.equal(r.filteredRowCount, more.search ? 1 : 3);
      assert.equal(r.rows.length, more.search ? 1 : 2);
    }
    const stats = await ok({ procedure: "column-stats", column: "rank" });
    assert.deepEqual([stats.rows, stats.distinct, Number(stats.max)], [3, 3, 3]);
    assert.equal((await ok({ procedure: "export", sortOrder: [] })).rows.length, 3);
    await ok({ procedure: "save", updates: [{ row: { at: at(1) }, changes: { name: "z" }, original: { name: "a" } }] });
    assert.equal((await ok({ procedure: "delete", rows: [{ at: at(2) }] })).affected, 1);
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_ranked")}`);
    await own.destroy();
  }
});

test("a Set, a Map or a class of the application, given by a transformer, is shown, filtered and saved whole", async () => {
  class Point {
    constructor(x, y) { this.x = x; this.y = y; this.self = { point: this }; }
    toString() { return `${this.x} ${this.y}`; }
  }
  class Money {
    constructor(text) { [this.amount, this.currency] = text.split(" "); }
    toString() { return `${this.amount} ${this.currency}`; }
  }
  const nullable = (f) => (v) => (v === null || v === undefined ? v : f(v));
  const column = (to, from) => ({ type: String, length: 100, nullable: true, transformer: { to: nullable(to), from: nullable(from) } });
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({
      name: "StudioClassy", tableName: "studio_classy",
      columns: {
        id: { type: Number, primary: true },
        tags: column((v) => [...v].join(","), (v) => new Set(v.split(","))),
        sized: column((v) => `${v.size}:${[...v].join(",")}`, (v) => new Set(v.slice(v.indexOf(":") + 1).split(","))), // takes nothing but a Set
        pairs: column((v) => JSON.stringify([...v.entries()]), (v) => new Map(JSON.parse(v))),
        point: column((v) => v.toString(), (v) => new Point(...v.split(" ").map(Number))),
        price: column((v) => v.toString(), (v) => new Money(v)),
      },
    })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const send = async (request) => {
      const r = JSON.parse(JSON.stringify(await run({ table: "StudioClassy", ...request }), jsonReplacer));
      return r;
    };
    const table = own.driver.escape("studio_classy"), stored = async () => (await own.query(`SELECT * FROM ${table}`))[0];
    const first = { id: 1, tags: "a,b", sized: "2:a,b", pairs: '[["k",1]]', point: "1 2", price: "5 EUR" };
    await own.query(`INSERT INTO ${table} (id, tags, sized, pairs, point, price) VALUES (1, 'a,b', '2:a,b', '[["k",1]]', '1 2', '5 EUR')`);
    const [row] = (await send({ procedure: "query", pageIndex: 0, pageSize: 5, sortOrder: [] })).result.rows;
    assert.deepEqual(row, { id: 1, tags: ["a", "b"], sized: ["a", "b"], pairs: [["k", 1]], point: "1 2", price: "5 EUR" });

    const text = (v) => (typeof v === "string" ? v : JSON.stringify(v));
    const lists = ["tags", "sized", "pairs", "point", "price"];
    // saved as they are shown, they stay the same
    const same = await send({ procedure: "save", updates: [{ row: { id: 1 }, changes: Object.fromEntries(lists.map((k) => [k, text(row[k])])), original: Object.fromEntries(lists.map((k) => [k, row[k]])) }] });
    assert.equal(same.ok, true, same.error?.message);
    assert.deepEqual({ ...(await stored()) }, first);
    const changed = await send({ procedure: "save", updates: [{ row: { id: 1 }, changes: { tags: '["c"]', sized: '["c","d","e"]', pairs: '[["x",2],["y",3]]', point: "3 4", price: "7 USD" }, original: row }] });
    assert.equal(changed.ok, true, changed.error?.message);
    assert.deepEqual({ ...(await stored()) }, { id: 1, tags: "c", sized: "3:c,d,e", pairs: '[["x",2],["y",3]]', point: "3 4", price: "7 USD" });
    for (const [name, value] of [["tags", '["c"]'], ["sized", '["c","d","e"]'], ["pairs", '[["x",2],["y",3]]'], ["point", "3 4"]]) {
      const found = await send({ procedure: "query", pageIndex: 0, pageSize: 5, sortOrder: [], filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: name, operator: "=", value, after: "and" }] } });
      assert.equal(found.result?.rows.length, 1, `${name} = ${value}: ${found.error?.message}`);
    }
    // only the application can make its class of an object: better refused than "[object Object]"
    const refused = await send({ procedure: "update", updates: [{ row: { id: 1 }, changes: { price: '{"amount":"9","currency":"USD"}' } }] });
    assert.match(refused.error?.message ?? "", /is not a value of price/);
    assert.equal((await stored()).price, "7 USD");
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_classy")}`);
    await own.destroy();
  }
});

test("MySQL's FLOAT with a scale is found by the value that is shown, also as a key", { skip: DB !== "mysql" && DB !== "mariadb" }, async () => {
  for (const [precision, scale] of [[undefined, undefined], [5, 2], [10, 4]]) {
    const own = await new DataSource({
      ...CONNECTIONS[DB],
      entities: [new EntitySchema({ name: "StudioScaled", tableName: "studio_scaled", columns: { f: { type: "float", precision, scale, primary: true }, n: { type: Number } } })],
      synchronize: true,
    }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const values = [1, 0.1, 1.5, 3.14, -2.25, 100, 123.45, 386.56];
      await run({ procedure: "insert", table: "StudioScaled", rows: values.map((f) => ({ f, n: 0 })) });
      const query = async (operator, value) => {
        const r = await run({ procedure: "query", table: "StudioScaled", pageIndex: 0, pageSize: 20, sortOrder: [{ column: "f", direction: "asc" }], filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "x", column: "f", operator, value, after: "and" }] } });
        assert.equal(r.ok, true, r.error?.message);
        return r.result.rows.map((x) => x.f);
      };
      for (const f of values) {
        assert.deepEqual(await query("=", f), [f]);
        assert.equal((await query("!=", String(f))).length, values.length - 1);
        assert.deepEqual(await query(">", f), values.filter((x) => x > f).sort((a, b) => a - b));
        assert.deepEqual(await query("<=", f), values.filter((x) => x <= f).sort((a, b) => a - b));
        const saved = await run({ procedure: "save", table: "StudioScaled", updates: [{ row: { f }, changes: { n: 1 }, original: { n: 0 } }] });
        assert.equal(saved.ok, true, saved.error?.message);
      }
      assert.deepEqual(await query("in", [1, 0.1]), [0.1, 1]);
      assert.equal((await run({ procedure: "delete", table: "StudioScaled", rows: values.map((f) => ({ f })) })).result?.affected, values.length);
    } finally {
      await own.query("DROP TABLE studio_scaled");
      await own.destroy();
    }
  }
});

test("rows whose key is a class of the application are linked, edited, copied and deleted", async () => {
  class Method { constructor(v) { this.v = v; } getValue() { return this.v; } }
  class Text { constructor(v) { this.v = v; } toString() { return String(this.v); } }
  class Field { constructor(v) { this.value = v; } }
  class Private { #v; constructor(v) { this.#v = v; } get value() { return this.#v; } }
  class Json { constructor(v) { this.v = v; } get() { return this.v; } toJSON() { return this.v; } }
  const given = (f) => (v) => (v === null || v === undefined ? v : f(v));
  const kinds = [[Method, (x) => x.getValue()], [Text, (x) => x.toString()], [Field, (x) => x.value], [Private, (x) => x.value], [Json, (x) => x.get()]];
  // the foreign key made by the relation alone, and as a column with the transformer, which TypeORM needs to save the relation
  for (const [type, column] of [[String, false], [Number, false], [String, true], [Number, true]]) {
    const [a, b, c] = type === String ? ["u-1", "u-2", "u-3"] : [1, 2, 3];
    for (const [Class, to] of kinds) {
      const own = await new DataSource({
        ...CONNECTIONS[DB],
        entities: [
          new EntitySchema({ name: "StudioOwnId", tableName: "studio_own_id", columns: { id: { type, primary: true, ...(type === String ? { length: 20 } : {}), transformer: { to: given(to), from: given((v) => new Class(v)) } }, n: { type: Number } } }),
          new EntitySchema({ name: "StudioOwnRef", tableName: "studio_own_ref", columns: { id: { type: Number, primary: true }, ...(column ? { ownerId: { type, ...(type === String ? { length: 20 } : {}), nullable: true, transformer: { to: given(to), from: given((v) => new Class(v)) } } } : {}) }, relations: { owner: { type: "many-to-one", target: "StudioOwnId", nullable: true, joinColumn: { name: "ownerId" } } } }),
        ],
        synchronize: true,
      }).initialize();
      const what = `${type.name} ${Class.name}${column ? " with a column" : ""}`;
      try {
        const run = createStudioDispatcher(own);
        const ok = async (request) => {
          const r = JSON.parse(JSON.stringify(await run(JSON.parse(JSON.stringify(request))), jsonReplacer));
          assert.equal(r.ok, true, `${what} ${request.procedure}: ${r.error?.message}`);
          return r.result;
        };
        const query = async (table, column, value) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 5, sortOrder: [{ column: "id", direction: "asc" }], ...(column ? { filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column, operator: "=", value, after: "and" }] } } : {}) })).rows;
        await ok({ procedure: "insert", table: "StudioOwnId", rows: [{ id: String(a), n: 1 }, { id: String(b), n: 2 }] });
        await ok({ procedure: "insert", table: "StudioOwnRef", rows: [{ id: 1, ownerId: String(a) }] });
        const rows = await query("StudioOwnId");
        assert.deepEqual(rows, [{ id: a, n: 1 }, { id: b, n: 2 }], what);
        const [ref] = await query("StudioOwnRef", "ownerId", rows[0].id);
        assert.equal(ref.ownerId, a, what);
        assert.equal((await query("StudioOwnId", "id", ref.ownerId)).length, 1, what);
        await ok({ procedure: "save", table: "StudioOwnId", updates: [{ row: { id: a }, changes: { n: 9 }, original: { n: 1 } }] });
        const copied = await ok({ procedure: "rows-sql", table: "StudioOwnId", rows: [{ id: a }, { id: b }] });
        assert.match(JSON.stringify(copied), type === String ? /'u-1'.*'u-2'/ : /\(1, 9\).*\(2, 2\)/, what);
        await ok({ procedure: "save", table: "StudioOwnRef", updates: [{ row: { id: 1 }, changes: { ownerId: b }, original: { ownerId: a } }] });
        await ok({ procedure: "delete", table: "StudioOwnId", rows: [{ id: a }] });
        await ok({ procedure: "save", table: "StudioOwnRef", updates: [{ row: { id: 1 }, changes: { ownerId: null }, original: { ownerId: b } }] });
        await ok({ procedure: "save", table: "StudioOwnId", updates: [{ row: { id: b }, changes: { id: String(c) }, original: { id: b } }] });
        assert.deepEqual(await query("StudioOwnId"), [{ id: c, n: 2 }], what);
      } finally {
        await own.query(`DROP TABLE ${own.driver.escape("studio_own_ref")}`);
        await own.query(`DROP TABLE ${own.driver.escape("studio_own_id")}`);
        await own.destroy();
      }
    }
  }
});

test("JSON columns with a transformer that gives a class, a Set, a Map or text are edited and copied", async () => {
  class Prefs { constructor(o) { Object.assign(this, o); } toObject() { return { ...this }; } }
  class Closed { #o; constructor(o) { this.#o = o; } raw() { return this.#o; } }
  const given = (f) => (v) => (v === null || v === undefined ? v : f(v));
  // what is stored, what is shown, what is typed, what is stored then
  const kinds = {
    methods: [(x) => x.toObject(), (v) => new Prefs(v), { a: 1 }, { a: 1 }, '{"a":2,"b":[1]}', { a: 2, b: [1] }],
    closed: [(x) => x.raw(), (v) => new Closed(v), { a: 1 }, { a: 1 }, '{"a":2}', { a: 2 }],
    wrapped: [(x) => ({ data: x }), (v) => v.data, { data: { a: 1 } }, { a: 1 }, '{"a":2}', { data: { a: 2 } }],
    set: [(x) => ({ size: x.size, all: [...x] }), (v) => new Set(v.all), { size: 2, all: ["a", "b"] }, ["a", "b"], '["c"]', { size: 1, all: ["c"] }],
    map: [(x) => Object.fromEntries(x.entries()), (v) => new Map(Object.entries(v)), { k: 1 }, [["k", 1]], '[["l",2],["m",3]]', { l: 2, m: 3 }],
    text: [(x) => JSON.parse(x), (v) => JSON.stringify(v), { a: 1 }, '{"a":1}', '{"a": 2}', { a: 2 }],
  };
  const column = ([to, from]) => ({ type: DB === "postgres" ? "jsonb" : DB === "mysql" || DB === "mariadb" ? "json" : "simple-json", nullable: true, transformer: { to: given(to), from: given(from) } });
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({ name: "StudioJsonOwn", tableName: "studio_json_own", columns: { id: { type: Number, primary: true }, ...Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, column(v)])) } })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own), repo = own.getRepository("StudioJsonOwn");
    const ok = async (request) => {
      const r = JSON.parse(JSON.stringify(await run(JSON.parse(JSON.stringify({ table: "StudioJsonOwn", ...request }))), jsonReplacer));
      assert.equal(r.ok, true, r.error?.message);
      return r.result;
    };
    const rows = async () => (await ok({ procedure: "query", pageIndex: 0, pageSize: 5, sortOrder: [{ column: "id", direction: "asc" }] })).rows;
    const stored = async (id) => {
      const [raw] = await own.query(`SELECT * FROM ${own.driver.escape("studio_json_own")} WHERE id = ${id}`);
      return Object.fromEntries(Object.keys(kinds).map((k) => [k, typeof raw[k] === "string" ? JSON.parse(raw[k]) : raw[k]]));
    };
    const pick = (i) => Object.fromEntries(Object.entries(kinds).map(([k, v]) => [k, v[i]]));
    await repo.save(repo.create({ id: 1, ...Object.fromEntries(Object.entries(kinds).map(([k, [, from, value]]) => [k, from(value)])) }));
    assert.deepEqual(await stored(1), pick(2));
    const [row] = await rows();
    assert.deepEqual(row, { id: 1, ...pick(3) });

    const { id, ...shown } = row;
    await ok({ procedure: "save", updates: [{ row: { id }, changes: shown, original: shown }] }); // an undo sends what was shown
    assert.deepEqual(await stored(1), pick(2));
    await ok({ procedure: "insert", rows: [{ id: 2, ...shown }] });
    assert.deepEqual(await stored(2), pick(2));
    await ok({ procedure: "save", updates: [{ row: { id }, changes: pick(4), original: shown }] });
    assert.deepEqual(await stored(1), pick(5));
    await ok({ procedure: "save", updates: [{ row: { id: 2 }, changes: Object.fromEntries(Object.keys(kinds).map((k) => [k, null])) }] });
    assert.ok(Object.values(await stored(2)).every((v) => v === null));
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_json_own")}`);
    await own.destroy();
  }
});

test("numbers, dates and booleans that a transformer shows as text are edited, found and used as keys", async () => {
  const given = (f) => (v) => (v === null || v === undefined ? v : f(v));
  const levels = ["low", "mid", "high"];
  // type, what is stored, to, from, what is shown, what is typed, a text that is refused
  const kinds = {
    prefix: ["integer", 12, (v) => Number(v.slice(4)), (v) => `usr_${v}`, "usr_12", "usr_13", "someone"],
    hex: ["integer", 255, (v) => parseInt(v, 16), (v) => Number(v).toString(16), "ff", "10", "xyz"],
    euro: ["integer", 1250, (v) => Math.round(parseFloat(v) * 100), (v) => `${(v / 100).toFixed(2)} EUR`, "12.50 EUR", "13.75 EUR", "free"],
    level: ["integer", 1, (v) => levels.indexOf(v), (v) => levels[v], "mid", "high", "none"],
    day: ["date", "2024-01-31", (v) => v.split("/").reverse().join("-"), (v) => String(v).split("-").reverse().join("/"), "31/01/2024", "01/02/2024", "01/13/2024"],
    active: [Boolean, true, (v) => v === "yes", (v) => (v ? "yes" : "no"), "yes", "no", undefined],
  };
  for (const [kind, [type, first, to, from, shown, typed, wrong]] of Object.entries(kinds)) {
    const own = await new DataSource({
      ...CONNECTIONS[DB],
      entities: [new EntitySchema({
        name: "StudioTextual", tableName: "studio_textual",
        columns: { id: { type: Number, primary: true }, n: { type: Number }, v: { type, nullable: true, transformer: { to: given(to), from: given(from) } } },
      }), new EntitySchema({
        name: "StudioTextKey", tableName: "studio_text_key",
        columns: { v: { type, primary: true, transformer: { to: given(to), from: given(from) } }, n: { type: Number } },
      })],
      synchronize: true,
    }).initialize();
    try {
      const run = createStudioDispatcher(own);
      const send = async (request) => JSON.parse(JSON.stringify(await run(request), jsonReplacer));
      const ok = async (request) => {
        const r = await send(request);
        assert.equal(r.ok, true, `${kind} ${request.procedure}: ${r.error?.message}`);
        return r.result;
      };
      const find = async (table, value) => (await ok({ procedure: "query", table, pageIndex: 0, pageSize: 5, sortOrder: [], filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "v", operator: "=", value, after: "and" }] } })).rows;
      const p = own.driver.createParameter("v", 0);
      for (const [table, row] of [["StudioTextual", { id: 1 }], ["StudioTextKey", { v: shown }]]) {
        const name = own.driver.escape(own.getMetadata(table).tableName);
        await own.query(`INSERT INTO ${name} (${table === "StudioTextual" ? "id, " : ""}n, v) VALUES (${table === "StudioTextual" ? "1, " : ""}1, ${p})`, [DB === "sqlite" && first === true ? 1 : first]);
        assert.deepEqual(await find(table, shown), [{ ...row, n: 1, v: shown }], `${kind} in ${table}`);
        await ok({ procedure: "save", table, updates: [{ row, changes: { v: shown, n: 2 }, original: { v: shown, n: 1 } }] }); // as an undo does
        assert.deepEqual(await find(table, shown), [{ ...row, n: 2, v: shown }], `${kind} saved unchanged in ${table}`);
        if (wrong) {
          const refused = await send({ procedure: "save", table, updates: [{ row, changes: { v: wrong }, original: { v: shown } }] });
          assert.equal(refused.ok, false, `${kind} took ${wrong}`);
        }
        await ok({ procedure: "save", table, updates: [{ row, changes: { v: typed }, original: { v: shown } }] });
        assert.equal((await find(table, shown)).length, 0);
        const [now] = await find(table, typed);
        assert.equal(now?.v, typed, `${kind} typed in ${table}`);
        const { n } = await own.query(`SELECT COUNT(*) AS n FROM ${name} WHERE v = ${p}`, [DB === "sqlite" && type === Boolean ? 0 : to(typed)]).then(([r]) => r);
        assert.equal(Number(n), 1, `${kind} is stored as ${to(typed)}`);
      }
      await ok({ procedure: "delete", table: "StudioTextKey", rows: [{ v: typed }] });
      assert.equal((await find("StudioTextKey", typed)).length, 0);
    } finally {
      await own.query(`DROP TABLE ${own.driver.escape("studio_textual")}`);
      await own.query(`DROP TABLE ${own.driver.escape("studio_text_key")}`);
      await own.destroy();
    }
  }
});

test("a search shows the rows that match, also where no column holds text", async () => {
  const levels = ["low", "mid", "high"];
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [
      new EntitySchema({ name: "StudioNumbers", tableName: "studio_numbers", columns: { id: { type: Number, primary: true }, n: { type: Number, nullable: true }, at: { type: "date", nullable: true } } }),
      new EntitySchema({
        name: "StudioShown", tableName: "studio_shown",
        columns: {
          id: { type: Number, primary: true, transformer: { to: (v) => (typeof v === "string" ? Number(v.slice(4)) : v), from: (v) => `usr_${v}` } },
          level: { type: Number, transformer: { to: (v) => (typeof v === "string" ? levels.indexOf(v) : v), from: (v) => levels[v] } },
        },
      }),
    ],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (request) => {
      const r = await run(request);
      assert.equal(r.ok, true, r.error?.message);
      return r.result;
    };
    const search = async (table, text) => {
      const r = await ok({ procedure: "query", table, pageIndex: 0, pageSize: 10, sortOrder: [{ column: "id", direction: "asc" }], search: text });
      assert.equal(r.filteredRowCount, r.rows.length);
      return r.rows.map((x) => x.id);
    };
    await ok({ procedure: "insert", table: "StudioNumbers", rows: [{ id: 1, n: 12 }, { id: 2, n: 120 }, { id: 3, n: 7, at: "2024-01-31" }] });
    await ok({ procedure: "insert", table: "StudioShown", rows: [{ id: "usr_12", level: "mid" }, { id: "usr_13", level: "high" }, { id: "usr_121", level: "high" }] });
    assert.deepEqual(await search("StudioNumbers", "twelve"), []);
    assert.deepEqual(await search("StudioNumbers", "12"), [1, 2]);
    assert.deepEqual(await search("StudioNumbers", " "), [1, 2, 3], "nothing is searched for");
    assert.deepEqual(await search("StudioShown", "usr_12"), ["usr_12"]);
    assert.deepEqual(await search("StudioShown", "high"), ["usr_13", "usr_121"]);
    assert.deepEqual(await search("StudioShown", "12"), ["usr_12", "usr_121"]);
    assert.deepEqual(await search("StudioShown", "none"), []);
  } finally {
    for (const t of ["studio_numbers", "studio_shown"]) await own.query(`DROP TABLE ${own.driver.escape(t)}`);
    await own.destroy();
  }
});

test("the page is told of booleans, dates and times that a transformer shows as text, and of its names for an enum", async () => {
  const given = (f) => (v) => (v === null || v === undefined ? v : f(v));
  const column = (type, to, from, more = {}) => ({ type, nullable: true, ...more, transformer: { to: given(to), from: given(from) } });
  class Moment { constructor(at) { this.at = at; } toJSON() { return new Date(this.at).toISOString(); } }
  const names = { a: "Active", s: "Stopped" };
  const list = DB === "sqlite" || DB === "mssql" ? "simple-enum" : "enum";
  const datetime = { postgres: "timestamptz", mssql: "datetime2" }[DB] ?? "datetime";
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({
      name: "StudioWords", tableName: "studio_words",
      columns: {
        id: { type: Number, primary: true },
        yes: column(Boolean, (v) => v === "yes", (v) => (v ? "yes" : "no")),
        flipped: column(Boolean, (v) => !v, (v) => !v),
        day: column("date", (v) => v.split("/").reverse().join("-"), (v) => String(v).split("-").reverse().join("/")),
        same: column("date", (v) => v, (v) => v),
        at: column(datetime, (v) => new Date(v.at), (v) => new Moment(v)),
        state: column(list, (v) => Object.keys(names).find((k) => names[k] === v), (v) => names[v], { enum: ["a", "s"] }),
        broken: column(Boolean, (v) => v, () => { throw new Error("not this one"); }),
      },
    })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const ok = async (request) => {
      const r = await run({ table: "StudioWords", ...request });
      assert.equal(r.ok, true, r.error?.message);
      return JSON.parse(JSON.stringify(r.result, jsonReplacer));
    };
    const { columns } = (await ok({ procedure: "introspect" })).tables[0];
    assert.deepEqual(columns.filter((c) => c.shownAsText).map((c) => c.name), ["yes", "day"]);
    assert.deepEqual(columns.find((c) => c.name === "state").enumValues, ["Active", "Stopped"]);
    await ok({ procedure: "insert", rows: [{ id: 1, yes: true, flipped: true, state: "Stopped", day: "01/02/2024" }] });
    const stored = async () => (await own.query(`SELECT * FROM ${own.driver.escape("studio_words")}`))[0];
    const first = await stored();
    assert.deepEqual([Number(first.yes), Number(first.flipped), first.state], [1, 0, "s"], "a true is a yes, and what a transformer shows as true");
    await ok({ procedure: "save", updates: [{ row: { id: 1 }, changes: { yes: "no", flipped: false, state: "Active" } }] });
    const then = await stored();
    assert.deepEqual([Number(then.yes), Number(then.flipped), then.state], [0, 1, "a"]);
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_words")}`);
    if (DB === "postgres") await own.query("DROP TYPE IF EXISTS studio_words_state_enum");
    await own.destroy();
  }
});

test("an enum that lists null among its values offers the others", async () => {
  const type = DB === "sqlite" || DB === "mssql" ? "simple-enum" : "enum";
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({
      name: "StudioMaybe", tableName: "studio_maybe",
      columns: { id: { type: Number, primary: true }, r: { type, enum: ["one", "two"], nullable: true }, n: { type, enum: [1, 2], nullable: true } },
    })],
    synchronize: true,
  }).initialize();
  try {
    // as an application writes it whose database is made by migrations: `enum: ["one", "two", null]`
    own.getMetadata("StudioMaybe").columns.find((c) => c.databaseName === "r").enum = ["one", "two", null];
    const run = createStudioDispatcher(own);
    const intro = await run({ procedure: "introspect" });
    assert.deepEqual(intro.result.tables[0].columns.slice(1).map((c) => c.enumValues), [["one", "two"], ["1", "2"]]);
    const set = (r) => run({ procedure: "update", table: "StudioMaybe", updates: [{ row: { id: 1 }, changes: { r } }] });
    assert.equal((await run({ procedure: "insert", table: "StudioMaybe", rows: [{ id: 1, r: "one", n: "2" }] })).ok, true);
    assert.equal((await set("two")).ok, true);
    assert.equal((await set(null)).ok, true);
    const [row] = await own.query(`SELECT * FROM ${own.driver.escape("studio_maybe")}`);
    assert.deepEqual([row.r, String(row.n)], [null, "2"]);
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_maybe")}`);
    if (DB === "postgres") for (const c of ["r", "n"]) await own.query(`DROP TYPE IF EXISTS studio_maybe_${c}_enum`);
    await own.destroy();
  }
});

test("a PostgreSQL array that its transformer shows as an object or a text is edited and copied", { skip: DB !== "postgres" }, async () => {
  const given = (f) => (v) => (v === null || v === undefined ? v : f(v));
  const column = (type, to, from) => ({ type, array: true, nullable: true, transformer: { to: given(to), from: given(from) } });
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({
      name: "StudioPlaces", tableName: "studio_places",
      columns: {
        id: { type: Number, primary: true },
        at: column("float8", (p) => [p.x, p.y], (v) => ({ x: v[0], y: v[1] })),
        parts: column("int", (v) => v.split("+").map(Number), (v) => v.join("+")),
        tags: column("text", (v) => [...v], (v) => new Set(v)),
      },
    })],
    synchronize: true,
  }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const send = async (request) => JSON.parse(JSON.stringify(await run({ table: "StudioPlaces", ...request }), jsonReplacer));
    const ok = async (request) => {
      const r = await send(request);
      assert.equal(r.ok, true, r.error?.message);
      return r.result;
    };
    const stored = async (id) => (await own.query("SELECT at, parts, tags FROM studio_places WHERE id = $1", [id]))[0];
    await own.query("INSERT INTO studio_places (id, at, parts, tags) VALUES (1, '{1,2.5}', '{3,4}', '{a,b}')");
    const [row] = (await ok({ procedure: "query", pageIndex: 0, pageSize: 5, sortOrder: [] })).rows;
    assert.deepEqual(row, { id: 1, at: { x: 1, y: 2.5 }, parts: "3+4", tags: ["a", "b"] });
    const { id, ...shown } = row, first = { at: [1, 2.5], parts: [3, 4], tags: ["a", "b"] };
    await ok({ procedure: "save", updates: [{ row: { id }, changes: shown, original: shown }] });
    assert.deepEqual(await stored(1), first);
    await ok({ procedure: "insert", rows: [{ id: 2, ...shown }] });
    assert.deepEqual(await stored(2), first);
    await ok({ procedure: "save", updates: [{ row: { id }, changes: { at: '{"x":7,"y":8}', parts: "5+6+7", tags: '["c"]' }, original: shown }] });
    assert.deepEqual(await stored(1), { at: [7, 8], parts: [5, 6, 7], tags: ["c"] });
    const refused = await send({ procedure: "save", updates: [{ row: { id }, changes: { parts: "some" } }] });
    assert.match(refused.error?.message ?? "", /"some" is not a number/);
  } finally {
    await own.query("DROP TABLE studio_places");
    await own.destroy();
  }
});

test("a class that only sometimes reads back from JSON is shown the same whatever was read before it", async () => {
  // saves the first of its parts; "a b" can't be made again from {"parts":["a","b"]}, "a" can
  class Words { constructor(parts) { this.parts = parts; } }
  let calls = 0;
  class Code { constructor(v) { this.v = v; } text() { return this.v; } }
  const own = await new DataSource({
    ...CONNECTIONS[DB],
    entities: [new EntitySchema({
      name: "StudioWords", tableName: "studio_words",
      columns: {
        id: { type: Number, primary: true },
        w: { type: String, transformer: { to: (v) => (v instanceof Words ? v.parts.join(" ") : v?.parts?.[0] ?? v), from: (v) => new Words(v.split(" ")) } },
        c: { type: String, transformer: { to: (v) => { calls++; return v.text(); }, from: (v) => new Code(v) } },
      },
    })],
    synchronize: true,
  }).initialize();
  try {
    const q = (n) => own.driver.escape(n);
    for (const [id, w] of [[1, "a"], [2, "a b"], [3, "c"]]) await own.query(`INSERT INTO ${q("studio_words")} (${q("id")}, ${q("w")}, ${q("c")}) VALUES (${id}, '${w}', 'k${id}')`);
    const run = createStudioDispatcher(own);
    const rows = async () => {
      const r = await run({ procedure: "query", table: "StudioWords", pageIndex: 0, pageSize: 9, sortOrder: [{ column: "id", direction: "asc" }] });
      assert.equal(r.ok, true, r.error?.message);
      return JSON.parse(JSON.stringify(r.result.rows));
    };
    const first = await rows();
    assert.deepEqual(first.map((x) => x.w), [{ parts: ["a"] }, "a b", { parts: ["c"] }]);
    assert.deepEqual(first.map((x) => x.c), ["k1", "k2", "k3"]);
    assert.equal(calls, 1); // the others of its class need not be tried
    assert.deepEqual(await rows(), first);
  } finally {
    await own.query(`DROP TABLE ${own.driver.escape("studio_words")}`);
    await own.destroy();
  }
});

test("Studio can be mounted, and asked, before the app calls initialize(), and after it did so again", async () => {
  const L = new EntitySchema({ name: "StudioLate", tableName: "studio_late", columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 } } });
  // the table first: making it takes a busy SQL Server longer than Studio waits
  await (await new DataSource({ ...CONNECTIONS[DB], entities: [L], synchronize: true }).initialize()).destroy();
  const own = new DataSource({ ...CONNECTIONS[DB], entities: [L], synchronize: DB === "sqlite" });
  const run = createStudioDispatcher(own);
  const introspect = async () => { const r = await run({ procedure: "introspect" }); return r.ok ? r.result.tables.map((t) => t.id) : r.error.message; };
  assert.match(await introspect(), /The data source is not connected/);
  const early = introspect();
  const rows = run({ procedure: "query", table: "StudioLate", pageIndex: 0, pageSize: 5 });
  await new Promise((r) => setTimeout(r, 20));
  await own.initialize();
  try {
    assert.deepEqual(await early, ["StudioLate"], "a request that came first waits");
    assert.equal((await rows).ok, true);
    await own.destroy();
    const between = introspect();
    await own.initialize();
    assert.deepEqual(await between, ["StudioLate"]);
    const saved = await run({ procedure: "insert", table: "StudioLate", rows: [{ id: 1, name: "a" }] });
    assert.equal(saved.ok, true, saved.error?.message);
  } finally {
    await own.query("DROP TABLE studio_late");
    await own.destroy();
  }
});

test("Studio's code without its page, as in a bundled app, says what to do", async () => {
  const [fs, path, http] = ["fs", "path", "http"].map((m) => require(m));
  const dir = fs.mkdtempSync(path.join(__dirname, "bundled-"));
  const log = console.error, said = [];
  let server;
  try {
    fs.cpSync(path.join(__dirname, "../dist"), path.join(dir, "dist"), { recursive: true });
    const { createStudioHandler: bundled } = require(path.join(dir, "dist"));
    server = await new Promise((done) => { const s = http.createServer(bundled(ds, { authenticated: true })).listen(0, "127.0.0.1", () => done(s)); });
    console.error = (...a) => said.push(a.join(" "));
    const get = (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`);
    const page = await get("/");
    assert.equal(page.status, 500);
    const text = await page.text();
    assert.match(text, /leave typeorm-studio out/);
    assert.ok(!text.includes(dir), "where it looked is for the log only");
    assert.match(said.join(), /its page is not at .*index\.html/);
    assert.equal((await get("/app.js")).status, 404);
  } finally {
    console.error = log;
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("foreign keys declared by themselves, without a relation, are foreign keys: of one column, of two, and of a closure table", async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], synchronize: true, entities: [
    new EntitySchema({ name: "StudioFkUser", tableName: "studio_fk_user", columns: { id: { type: Number, primary: true }, code: { type: String, length: 20, unique: true } } }),
    new EntitySchema({ name: "StudioFkPair", tableName: "studio_fk_pair", columns: { a: { type: Number, primary: true }, b: { type: Number, primary: true } } }),
    new EntitySchema({
      name: "StudioFkOrder", tableName: "studio_fk_order",
      columns: { id: { type: Number, primary: true }, userId: { type: Number, nullable: true, foreignKey: { target: "StudioFkUser" } }, userCode: { type: String, length: 20, nullable: true, foreignKey: { target: "StudioFkUser", inverseSide: "code" } }, pa: { type: Number, nullable: true }, pb: { type: Number, nullable: true } },
      foreignKeys: [{ target: "StudioFkPair", columnNames: ["pa", "pb"], referencedColumnNames: ["a", "b"] }],
    }),
    new EntitySchema({ name: "StudioFkNode", tableName: "studio_fk_node", trees: [{ type: "closure-table" }], columns: { id: { type: Number, primary: true } }, relations: { parent: { type: "many-to-one", target: "StudioFkNode", treeParent: true, nullable: true }, children: { type: "one-to-many", target: "StudioFkNode", inverseSide: "parent", treeChildren: true } } }),
  ] }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const { tables } = (await run({ procedure: "introspect" })).result;
    const keys = (id) => Object.fromEntries(tables.find((t) => t.id === id).columns.filter((c) => c.fk).map((c) => [c.name, c.fk]));
    const pair = [{ column: "pa", references: "a" }, { column: "pb", references: "b" }];
    assert.deepEqual(keys("StudioFkOrder"), {
      userId: { entity: "StudioFkUser", column: "id", relation: null },
      userCode: { entity: "StudioFkUser", column: "code", relation: null },
      pa: { entity: "StudioFkPair", column: "a", relation: null, key: pair },
      pb: { entity: "StudioFkPair", column: "b", relation: null, key: pair },
    });
    assert.deepEqual(keys("StudioFkUser"), {});
    assert.deepEqual(Object.values(keys("StudioFkNode")), [{ entity: "StudioFkNode", column: "id", relation: "parent" }]);
    const closure = tables.find((t) => t.tableName === "studio_fk_node_closure");
    assert.deepEqual(closure.columns.map((c) => c.fk), [0, 1].map(() => ({ entity: "StudioFkNode", column: "id", relation: null })));
  } finally {
    for (const t of ["studio_fk_order", "studio_fk_user", "studio_fk_pair", "studio_fk_node_closure", "studio_fk_node"]) await own.query(`DROP TABLE ${t}`);
    await own.destroy();
  }
});

test("the database has its name with a url too, and an id of its own that has no part of the password", async () => {
  const { connectionId, databaseName } = require("../dist/connection-id");
  const of = (options, driver = {}) => connectionId({ options, driver });
  const url = "postgres://ann:s3cret@db.example:5432/app";
  assert.equal(databaseName({ options: { type: "postgres", url }, driver: { database: "app" } }), "app");
  assert.equal(databaseName({ options: { type: "sqljs" }, driver: {} }), null);
  const id = of({ type: "postgres", url }, { database: "app" });
  assert.match(id, /^[0-9a-f]{16}$/);
  // the same database, whoever signs in and with what settings
  assert.equal(of({ type: "postgres", url: "postgres://bob:p@ss@db.example:5432/app?sslmode=require" }, { database: "app" }), id);
  const others = [
    of({ type: "postgres", url: "postgres://ann:s3cret@prod.example:5432/app" }, { database: "app" }),
    of({ type: "postgres", url: "postgres://ann:s3cret@db.example:5432/app2" }, { database: "app2" }),
    of({ type: "postgres", host: "localhost", port: 5432, database: "app" }),
    of({ type: "postgres", host: "localhost", port: 5433, database: "app" }),
    of({ type: "postgres", replication: { master: { host: "a", database: "app" }, slaves: [] } }, { database: "app" }),
    of({ type: "postgres", replication: { primary: { host: "b", database: "app" }, replicas: [] } }, { database: "app" }),
    of({ type: "better-sqlite3", database: "a/dev.sqlite" }),
    of({ type: "better-sqlite3", database: "b/dev.sqlite" }),
  ];
  assert.equal(new Set([id, ...others]).size, others.length + 1);
  assert.equal(of({ type: "better-sqlite3", database: "dev.sqlite" }), of({ type: "better-sqlite3", database: `${process.cwd()}/dev.sqlite` }));

  const result = await call({ procedure: "introspect" });
  assert.match(result.connection, /^[0-9a-f]{16}$/);
  if (DB !== "sqlite") assert.equal(result.database, ds.driver.database);
});

test("opening Studio's link clears the cookies of earlier ones, all but the latest", async () => {
  const { createStudioHandler } = require("../dist");
  const token = "the-token-of-this-studio";
  const server = require("http").createServer(createStudioHandler(ds, { token }));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const own = `typeorm_studio_${require("crypto").createHash("sha256").update(token).digest("hex").slice(0, 12)}`;
  const open = async (cookies) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/?token=${token}`, { redirect: "manual", headers: { cookie: cookies.map((c) => `${c}=x`).join("; ") } });
    assert.equal(res.status, 303);
    const [first, ...others] = res.headers.getSetCookie();
    assert.ok(first.startsWith(`${own}=${token};`) && !/Max-Age/.test(first), first);
    return others.map((c) => { assert.match(c, /^typeorm_studio_[0-9a-f]{12}=; Path=\/; Max-Age=0;/); return c.split("=")[0]; });
  };
  try {
    const earlier = Array.from({ length: 14 }, (_, i) => `typeorm_studio_${String(i).padStart(12, "0")}`);
    assert.deepEqual(await open(["mine", ...earlier, own, "typeorm_studio_theme"]), earlier.slice(0, 5));
    assert.deepEqual(await open(["mine", ...earlier.slice(5), own]), []);
    assert.deepEqual(await open([]), []);
  } finally {
    server.close();
  }
});

test("a vector column of SQL Server 2025 can be sorted and filtered by its value", { skip: DB !== "mssql" }, async (t) => {
  const [{ version }] = await ds.query("SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT) AS version");
  if (version < 17) return t.skip("this SQL Server has no vectors");
  const own = await new DataSource({ ...ds.options, entities: [new EntitySchema({ name: "VectorDoc", tableName: "vector_doc", columns: { id: { type: Number, primary: true }, place: { type: "vector", length: 3, nullable: true } } })], synchronize: false }).initialize();
  await own.query("CREATE TABLE vector_doc (id INT PRIMARY KEY, place vector(3))");
  try {
    await own.getRepository("VectorDoc").save([{ id: 1, place: [1, 2.5, -3] }, { id: 2, place: null }, { id: 3, place: [0.5, 2, 3] }]);
    const { createStudioDispatcher } = require("../dist");
    const run = createStudioDispatcher(own);
    const rows = async (extra) => {
      const r = await run({ procedure: "query", table: "VectorDoc", pageIndex: 0, pageSize: 10, ...extra });
      assert.ok(r.ok, r.error && r.error.message);
      return r.result.rows.map((x) => x.id);
    };
    const by = (operator, value) => rows({ filter: { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "place", operator, value, after: "and" }] } });
    assert.deepEqual(await rows({ sortOrder: [{ column: "place", direction: "desc" }] }), [3, 1, 2]);
    assert.deepEqual(await by("=", "[1, 2.5, -3]"), [1]);
    assert.deepEqual(await by("!=", "[1,2.5,-3]"), await by("is not null", "").then((x) => x.filter((id) => id !== 1)));
  } finally {
    await own.query("DROP TABLE vector_doc");
    await own.destroy();
  }
});

test("sql-explain shows a table where MySQL has no tree, and no ANALYZE", { skip: DB !== "mysql" }, async () => {
  const createQueryRunner = ds.createQueryRunner;
  const asked = [];
  // answers as MySQL 5.7 does
  ds.createQueryRunner = function (...args) {
    const runner = createQueryRunner.apply(this, args);
    const query = runner.query;
    runner.query = function (sql, ...rest) {
      asked.push(sql);
      if (/^EXPLAIN FORMAT=TREE/.test(sql)) return Promise.reject(new Error("Unknown EXPLAIN format name: 'TREE'"));
      if (/^EXPLAIN ANALYZE/.test(sql)) return Promise.reject(new Error(`You have an error in your SQL syntax; check the manual for the right syntax to use near '${sql.slice(8)}' at line 1`));
      return query.call(this, sql, ...rest);
    };
    return runner;
  };
  try {
    for (const analyze of [false, true]) {
      const { plans: [select, wrong] } = await call({ procedure: "sql-explain", sql: "SELECT * FROM book WHERE id = 1; SELECT nothing FROM book", analyze });
      assert.equal(select.error, null, select.error);
      assert.equal(select.text, null);
      assert.ok("select_type" in select.rows[0], JSON.stringify(select.rows));
      assert.equal(select.note ?? null, analyze ? "This version of MySQL can't analyze, so this is the estimated plan. Nothing ran." : null);
      assert.match(wrong.error, /Unknown column 'nothing'/);
    }
    assert.ok(asked.some((sql) => /^EXPLAIN ANALYZE/.test(sql)));
  } finally {
    ds.createQueryRunner = createQueryRunner;
  }
});

test("sql-explain shows TiDB's table, which draws the tree in its first column", { skip: DB !== "mysql" }, async () => {
  const createQueryRunner = ds.createQueryRunner;
  const steps = [{ id: "Update_5", estRows: "N/A", task: "root" }, { id: "└─SelectLock_7", estRows: "10.00", task: "root" }];
  ds.createQueryRunner = function (...args) {
    const runner = createQueryRunner.apply(this, args);
    const query = runner.query;
    runner.query = function (sql, ...rest) {
      if (/^EXPLAIN FORMAT=TREE/.test(sql)) return Promise.reject(new Error(`You have an error in your SQL syntax; check the manual that corresponds to your TiDB version for the right syntax to use line 1 column 19 near "${sql.slice(15)}" `));
      if (/^EXPLAIN ANALYZE/.test(sql)) return Promise.resolve(steps.map((s) => ({ ...s, actRows: "2" })));
      if (/^EXPLAIN /.test(sql)) return Promise.resolve(steps);
      return query.call(this, sql, ...rest);
    };
    return runner;
  };
  try {
    const plan = async (analyze) => (await call({ procedure: "sql-explain", sql: "UPDATE book SET title = 'x'", analyze })).plans[0];
    const { text, rows, note, error } = await plan(false);
    assert.deepEqual([text, rows, note, error], [null, steps, null, null]);
    const measured = await plan(true);
    assert.deepEqual([measured.text, measured.rows[1].actRows, measured.note, measured.error], [null, "2", null, null]);
  } finally {
    ds.createQueryRunner = createQueryRunner;
  }
});

test("CockroachDB: only a script that leaves a transaction open is said to", async () => {
  const { TypeormStudioAdapter } = require("../dist");
  const adapter = Object.assign(Object.create(TypeormStudioAdapter.prototype), { dataSource: { options: { type: "cockroachdb" } } });
  const end = async (status) => {
    const asked = [];
    const query = async (sql) => {
      asked.push(sql);
      return sql === "SHOW TRANSACTION STATUS" ? [{ "TRANSACTION STATUS": status }] : /now\(\)/.test(sql) ? [{ open: true }] : [];
    };
    return [await adapter.endOpenTransaction({ query }, "SELECT 1"), asked.includes("ROLLBACK")];
  };
  assert.deepEqual(await end("NoTxn"), [null, false]);
  for (const status of ["Open", "Aborted"]) {
    const [note, rolledBack] = await end(status);
    assert.match(note, /left a transaction open/);
    assert.ok(rolledBack);
  }
});

test("PostgreSQL: a script leaves nothing on its connection, which a pooler may hand to the application", { skip: DB !== "postgres" }, async () => {
  const { Client } = require("pg");
  const { end } = Client.prototype;
  const state = "SELECT current_user::text AS who, current_setting('search_path') AS path, current_setting('statement_timeout') AS time, (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS locks, to_regclass('pg_temp.studio_left')::text AS temp";
  const [clean] = await ds.query(state);
  const left = [];
  Client.prototype.end = async function (...args) {
    if (!this.asked) {
      this.asked = true; // the pool ends it once more
      left.push((await this.query(state)).rows[0]);
    }
    return end.apply(this, args);
  };
  try {
    const run = createStudioDispatcher(ds);
    for (const sql of [
      "SET ROLE pg_monitor; SET search_path TO nowhere; SET statement_timeout = '7s'; SELECT pg_advisory_lock(4212)",
      "CREATE TEMP TABLE studio_left (id int); SET ROLE pg_monitor; SELECT nope",
      "BEGIN; SET SESSION AUTHORIZATION pg_monitor; SELECT nope",
    ]) {
      const r = await run({ procedure: "raw", sql });
      assert.ok(r.ok, r.error?.message);
    }
    assert.deepEqual(left, [clean, clean, clean]);
  } finally {
    Client.prototype.end = end;
  }
});

test("a user who may read but not see plans gets no false errors in the SQL editor", { skip: DB !== "mssql" }, async () => {
  const drop = "IF DATABASE_PRINCIPAL_ID('studio_reader') IS NOT NULL DROP USER studio_reader; IF SUSER_ID('studio_reader') IS NOT NULL DROP LOGIN studio_reader;";
  await ds.query(`${drop} CREATE LOGIN studio_reader WITH PASSWORD = 'Studio_Pass1', CHECK_POLICY = OFF; CREATE USER studio_reader FOR LOGIN studio_reader; GRANT SELECT ON book TO studio_reader`);
  let own;
  try {
    own = await new DataSource({ ...CONNECTIONS[DB], username: "studio_reader", password: "Studio_Pass1", entities: [Author, Book, Agency, Passport, Genre] }).initialize();
    const run = createStudioDispatcher(own);
    const lint = async (sql) => (await run({ procedure: "sql-lint", sql })).result.diagnostics.map((d) => d.message);
    assert.deepEqual(await lint("SELECT * FROM book"), []);
    assert.match((await lint("SELECT nope FROM book"))[0], /Invalid column name 'nope'/);
    assert.match((await lint("SELECT * FROM author"))[0], /SELECT permission was denied/);
    const { plans: [plan] } = (await run({ procedure: "sql-explain", sql: "SELECT * FROM book" })).result;
    assert.match(plan.error, /SHOWPLAN permission denied/, "Explain, which was asked for, says why");
    const structure = (await run({ procedure: "table-structure", table: "Author" })).result;
    assert.match(structure.note, /or its user has no rights on it/);
  } finally {
    await own?.destroy();
    await ds.query(drop);
  }
});

test("SQL results of the package `mysql`, which TypeORM 0.3 takes before `mysql2`", async () => {
  const { runReadingColumns } = require("../dist/raw-result");
  // reads a result as that package does: objects, and typeCast for each value
  const connection = (sets, config = {}) => ({
    config,
    query(q, values, done) {
      const typeCast = q.typeCast ?? ((field, next) => next());
      const read = sets.map(({ fields, rows }) => rows.map((row) => Object.fromEntries(row.map((text, i) => {
        const next = () => (text !== null && fields[i].type === 10 ? new Date(text) : text);
        return [fields[i].name, typeCast({ type: { 3: "LONG", 10: "DATE", 12: "DATETIME", 253: "VAR_STRING" }[fields[i].type], string: () => text }, next)];
      }))));
      const several = sets.length > 1;
      done(null, several ? [...read, { affectedRows: 0 }] : read[0], several ? [...sets.map((s) => s.fields), undefined] : sets[0].fields);
    },
  });
  const read = async (conn, sql = "SELECT 1") => {
    const runner = { connect: async () => conn, query: (text, values) => new Promise((done, fail) => conn.query(text, values, (e, records) => (e ? fail(e) : done({ records })))) };
    return runReadingColumns({ options: { type: "mysql", timezone: "Z" } }, runner, sql, []);
  };
  const id = { name: "id", type: 3 }, day = { name: "day", type: 10 }, at = { name: "at", type: 12 }, name = { name: "name", type: 253 };
  const joined = { fields: [id, name, id, day, at], rows: [["1", "a", "7", "0001-01-01", "2026-01-02 03:04:05"], ["2", null, "8", "0000-00-00", null]] };
  const [table] = await read(connection([joined]));
  assert.deepEqual(table.columns, ["id", "name", "id (2)", "day", "at"]);
  assert.deepEqual(JSON.parse(JSON.stringify(table.rows)), [
    { id: "1", name: "a", "id (2)": "7", day: "0001-01-01", at: "2026-01-02T03:04:05.000Z" },
    { id: "2", name: null, "id (2)": "8", day: "0000-00-00", at: null },
  ]);
  // a procedure's results, one of them without rows, and the application's own typeCast
  const own = connection([{ fields: [id], rows: [["1"], ["2"]] }, { fields: [name], rows: [] }, { fields: [name, name], rows: [["x", "y"]] }], { typeCast: (field, next) => (field.type === "LONG" ? Number(field.string()) : next()) });
  assert.deepEqual((await read(own, "CALL p()")).map((t) => [t.columns, t.rows]), [[["id"], [{ id: 1 }, { id: 2 }]], [["name"], []], [["name", "name (2)"], [{ name: "x", "name (2)": "y" }]]]);
});

test("a driver with one connection for everything, as PGlite's, keeps it", { skip: DB !== "postgres" }, async () => {
  const { Client } = require("pg");
  const client = new Client(CONNECTIONS[DB].url);
  await client.connect();
  let ended = 0;
  // as the driver of typeorm-pglite: it is its own client, takes text only, gives rows as objects, and counts milliseconds
  class Pool extends require("events").EventEmitter {
    connect(callback) { callback(null, this, () => {}); }
    async query(sql, values) {
      if (typeof sql !== "string") throw new TypeError("The \"src\" argument must be of type string");
      const r = await client.query(sql.replace(/now\(\) <> statement_timestamp\(\)/, "false"), values);
      const { rows, fields, rowCount } = Array.isArray(r) ? r[r.length - 1] : r;
      return { rows, fields, affectedRows: rowCount };
    }
    end(callback) { ended++; callback(null); }
  }
  const own = await new DataSource({ type: "postgres", driver: { Pool }, entities: [] }).initialize();
  try {
    const run = createStudioDispatcher(own);
    const raw = async (sql) => {
      const r = await run({ procedure: "raw", sql });
      assert.ok(r.ok, r.error?.message);
      return r.result;
    };
    const state = async () => (await client.query("SELECT now() = statement_timestamp() AS idle")).rows[0].idle;
    const read = await raw("CREATE TEMP TABLE one_left (id int, day date); INSERT INTO one_left VALUES (1, '2026-02-03'), (2, NULL); SELECT day, id FROM one_left ORDER BY id");
    assert.deepEqual([read.error, read.columns, read.results[1].rowCount], [null, ["day", "id"], 2]);
    assert.deepEqual(read.rows.map((r) => ({ ...r })), [{ day: "2026-02-03", id: 1 }, { day: null, id: 2 }]);
    assert.deepEqual((await raw("SELECT id FROM one_left WHERE false")).columns, ["id"]);
    for (const sql of ["BEGIN; DELETE FROM one_left", "BEGIN; SELECT nope"]) assert.match((await raw(sql)).note, /left a transaction open/, sql);
    assert.equal((await raw("BEGIN; DELETE FROM one_left WHERE id = 2; COMMIT")).note, null);
    assert.equal((await raw("SELECT nope; SELECT 1")).note, null);
    assert.ok(await state(), "no transaction is left open");
    assert.deepEqual((await client.query("SELECT id FROM one_left")).rows, [{ id: 1 }]);
    assert.equal(ended, 0, "the only connection isn't closed");
  } finally {
    await own.destroy();
    await client.end();
  }
  assert.equal(ended, 1, "the application closes it");
});

test("PostgreSQL: the sidebar counts the rows of partitions and of tables that inherit", { skip: DB !== "postgres" }, async () => {
  const table = (name, tableName) => new EntitySchema({ name, tableName, columns: { id: { type: Number, primary: true } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [table("StudioParted", "studio_parted"), table("StudioBase", "studio_base"), table("StudioMore", "studio_more")] }).initialize();
  try {
    await own.query(`CREATE TABLE studio_parted (id int) PARTITION BY RANGE (id);
      CREATE TABLE studio_parted_1 PARTITION OF studio_parted FOR VALUES FROM (0) TO (100);
      CREATE TABLE studio_parted_2 PARTITION OF studio_parted FOR VALUES FROM (100) TO (1000) PARTITION BY RANGE (id);
      CREATE TABLE studio_parted_2a PARTITION OF studio_parted_2 FOR VALUES FROM (100) TO (1000);
      CREATE TABLE studio_base (id int); CREATE TABLE studio_more () INHERITS (studio_base);
      INSERT INTO studio_parted SELECT generate_series(1, 300); INSERT INTO studio_base VALUES (1), (2); INSERT INTO studio_more VALUES (3), (4), (5)`);
    const counts = async () => (await createStudioDispatcher(own)({ procedure: "row-estimates" })).result.rows;
    for (const sql of ["ANALYZE studio_parted_1, studio_parted_2a, studio_base, studio_more", "ANALYZE studio_parted"]) { // PostgreSQL then has a number for the whole too
      await own.query(sql);
      assert.deepEqual(await counts(), { StudioParted: 300, StudioBase: 5, StudioMore: 3 });
    }
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_parted, studio_more, studio_base");
    await own.destroy();
  }
});

test("table-structure: the columns of each index in its own order, with expressions, INCLUDE and conditions", async () => {
  const number = { type: Number }, key = { type: Number, primary: true };
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [new EntitySchema({ name: "StudioOrder", tableName: "studio_order", columns: { b: key, m: key, a: key, x: number, y: number, s: { type: String } } })] }).initialize();
  try {
    await own.query("CREATE TABLE studio_order (a int NOT NULL, b int NOT NULL, m int NOT NULL, x int, y int, s varchar(50), CONSTRAINT pk_order PRIMARY KEY (m, a, b), CONSTRAINT uq_order UNIQUE (y, a, x))");
    const pg = DB === "postgres", my = DB === "mysql", ms = DB === "mssql", lite = DB === "sqlite";
    const text = (sql) => (my ? `(${sql})` : sql);
    await own.query("CREATE INDEX ix_order ON studio_order (y, x, b)");
    if (pg || my || lite) for (const sql of [`ix_text ON studio_order (${text("lower(s)")})`, `ix_both ON studio_order (x, ${text("coalesce(s, 'a,(b')")}, a)`]) await own.query(`CREATE INDEX ${sql}`);
    if (pg || ms) await own.query("CREATE INDEX ix_more ON studio_order (x) INCLUDE (s, a)");
    if (pg || ms || lite) await own.query("CREATE UNIQUE INDEX ix_some ON studio_order (x, a) WHERE x > 1");
    const { result } = await createStudioDispatcher(own)({ procedure: "table-structure", table: "StudioOrder" });
    assert.deepEqual(result.primaryKey, ["m", "a", "b"]);
    const all = Object.fromEntries([...result.indexes, ...result.uniques].map((i) => [lite && !/^ix_/.test(i.name) ? "uq_order" : i.name, i]));
    assert.deepEqual(all.uq_order.columns, ["y", "a", "x"]);
    assert.deepEqual(all.ix_order, { name: "ix_order", columns: ["y", "x", "b"], unique: false });
    if (pg || my || lite) {
      assert.equal(all.ix_text.columns.length, 1);
      assert.match(all.ix_text.columns[0], /^lower\(.*s.*\)$/i);
      const [first, second, third] = all.ix_both.columns;
      assert.deepEqual([first, third], ["x", "a"]);
      assert.match(second, /^coalesce\(.*a,\(b/i);
    }
    if (pg || ms) assert.deepEqual([all.ix_more.columns, [...all.ix_more.include].sort()], [["x"], ["a", "s"]]);
    if (pg || ms || lite) assert.deepEqual([all.ix_some.columns, all.ix_some.unique, /x\W+1/.test(all.ix_some.where)], [["x", "a"], true, true]);
    assert.equal(Object.keys(all).length, pg ? 6 : my ? 4 : ms ? 4 : lite ? 5 : 2, JSON.stringify(all));
  } finally {
    await own.query(`DROP TABLE ${DB === "mssql" ? "" : "IF EXISTS "}studio_order`);
    await own.destroy();
  }
});

test("an update that a trigger throws away isn't reported as saved", { skip: !["postgres", "sqlite"].includes(DB) }, async () => {
  const columns = { id: { type: Number, primary: true }, name: { type: String, nullable: true }, n: { type: Number, nullable: true } };
  const entities = [new EntitySchema({ name: "StudioKept", tableName: "studio_kept", columns }), new EntitySchema({ name: "StudioShown", tableName: "studio_shown", columns })];
  const own = await new DataSource({ ...CONNECTIONS[DB], entities }).initialize();
  const all = async (...sql) => { for (const s of sql) await own.query(s); };
  try {
    await all("CREATE TABLE studio_kept (id int PRIMARY KEY, name varchar(20), n int)", "INSERT INTO studio_kept VALUES (1, 'a', 1), (2, 'b', 2)", "CREATE VIEW studio_shown AS SELECT * FROM studio_kept WHERE id < 100");
    if (DB === "postgres") await all(
      "CREATE FUNCTION studio_keep() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.id = 1 THEN RETURN NULL; END IF; RETURN NEW; END'",
      "CREATE TRIGGER studio_keep BEFORE UPDATE ON studio_kept FOR EACH ROW EXECUTE FUNCTION studio_keep()",
    );
    else await all(
      "CREATE TRIGGER studio_keep BEFORE UPDATE ON studio_kept WHEN new.id = 1 BEGIN SELECT RAISE(IGNORE); END",
      "CREATE TRIGGER studio_show INSTEAD OF UPDATE ON studio_shown BEGIN UPDATE studio_kept SET name = new.name, n = new.n WHERE id = old.id; END",
    );
    const run = createStudioDispatcher(own);
    const update = (table, ...updates) => run({ procedure: "update", table, updates: updates.map(([id, changes, original]) => ({ row: { id }, changes, original })) });
    const kept = await update("StudioKept", [2, { name: "x" }, { name: "b" }], [1, { name: "y" }, { name: "a" }]);
    assert.match(kept.error?.message ?? "", /^Not saved: the database left id 1 of StudioKept as it is/);
    assert.deepEqual(kept.error.at, { in: "updates", index: 1 });
    assert.deepEqual((await own.query("SELECT name FROM studio_kept ORDER BY id")).map((r) => r.name), ["a", "b"], "nothing of it is stored");
    for (const [table, name, was] of [["StudioKept", "c", "b"], ["StudioShown", "d", "c"]]) {
      const r = await update(table, [2, { name }, { name: was }]);
      assert.equal(r.result?.rows[0].name, name, r.error?.message);
    }
  } finally {
    await all("DROP VIEW IF EXISTS studio_shown", "DROP TABLE IF EXISTS studio_kept");
    if (DB === "postgres") await own.query("DROP FUNCTION IF EXISTS studio_keep()");
    await own.destroy();
  }
});

test("database errors: what the server has beside its message, and nothing of the driver", async () => {
  const entity = new EntitySchema({ name: "StudioStrict", tableName: "studio_strict", columns: {
    id: { type: Number, primary: true }, mail: { type: String, length: 20, nullable: true }, code: { type: String, length: 5 },
  } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity] }).initialize();
  const run = createStudioDispatcher(own);
  const message = async (request) => {
    const r = await run(request);
    return r.ok ? "" : r.error.message;
  };
  try {
    await own.query("DROP TABLE IF EXISTS studio_strict");
    await own.query("CREATE TABLE studio_strict (id int PRIMARY KEY, mail varchar(20), code varchar(5) NOT NULL, CONSTRAINT uq_strict UNIQUE (mail))");
    await own.query("INSERT INTO studio_strict VALUES (1, 'a@b.c', 'x')");
    const add = (row) => message({ procedure: "insert", table: "StudioStrict", rows: [{ id: 2, code: "y", ...row }] });
    const twice = [await add({ mail: "a@b.c" }), await message({ procedure: "raw", sql: "INSERT INTO studio_strict VALUES (3, 'a@b.c', 'z')" })];
    for (const text of twice) {
      assert.match(text, /unique|duplicate/i);
      assert.doesNotMatch(text, /^\w*Error: /);
      if (DB === "postgres") assert.equal(text, 'duplicate key value violates unique constraint "uq_strict". Key (mail)=(a@b.c) already exists.');
    }
    const empty = await message({ procedure: "raw", sql: "INSERT INTO studio_strict (id) VALUES (4)" });
    assert.match(empty, /code/);
    assert.doesNotMatch(empty, /Failing row/);
    if (DB === "postgres") assert.match(await message({ procedure: "raw", sql: "SELECT mial FROM studio_strict" }), /^column "mial" does not exist\. Perhaps you meant to reference the column "studio_strict\.mail"\.$/);
    if (DB === "mssql") assert.equal(await add({ code: "abcdefgh" }), "8 characters are too many for code, which takes 5");
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_strict");
    await own.destroy();
  }
});

test("a script is stopped while it runs, and its connection goes on for nobody", { skip: !["postgres", "mysql", "mariadb", "mssql"].includes(DB) }, async () => {
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [] }).initialize();
  const run = createStudioDispatcher(own);
  const wait = { postgres: "SELECT pg_sleep(20)", mssql: "WAITFOR DELAY '00:00:20'" }[DB] ?? "SELECT COUNT(*) AS n, SUM(BENCHMARK(20000000, MD5(a.table_name))) AS b FROM information_schema.tables a"; // a SLEEP that MySQL stops ends without an error
  const stopped = async (runId, sql) => {
    const started = Date.now();
    const answer = run({ procedure: "raw", sql, runId });
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual((await run({ procedure: "raw-cancel", runId })).result, { cancelled: true });
    const r = await answer;
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
    return r;
  };
  try {
    assert.equal((await run({ procedure: "introspect" })).result.capabilities.sqlStop, true);
    await own.query("DROP TABLE IF EXISTS studio_stop");
    await own.query("CREATE TABLE studio_stop (id int PRIMARY KEY)");
    const one = await stopped("one", wait);
    assert.deepEqual([one.ok, one.error?.message], [false, "Stopped"]);
    assert.equal(one.queries[0].sql, wait, "only what was asked for is listed");
    const go = DB === "mssql" ? "\nGO\n" : ";\n";
    const script = await stopped("two", ["INSERT INTO studio_stop VALUES (1)", wait, "INSERT INTO studio_stop VALUES (2)"].join(go));
    assert.deepEqual(script.result.results.map((r) => r.error), [null, "Stopped"]);
    assert.deepEqual(await own.query("SELECT id FROM studio_stop"), [{ id: 1 }], "what came before stays, and nothing after it ran");
    // what the script left open is undone
    const begin = DB === "mssql" ? "BEGIN TRANSACTION" : "START TRANSACTION";
    await stopped("three", [begin, "INSERT INTO studio_stop VALUES (3)", wait].join(go));
    assert.deepEqual(await own.query("SELECT id FROM studio_stop"), [{ id: 1 }]);
    assert.deepEqual((await run({ procedure: "raw-cancel", runId: "one" })).result, { cancelled: false });
    if (DB !== "mssql") {
      const started = Date.now();
      const answer = run({ procedure: "sql-explain", analyze: true, sql: `${wait}; SELECT 1`, runId: "plan" });
      await new Promise((r) => setTimeout(r, 600));
      await run({ procedure: "raw-cancel", runId: "plan" });
      const { plans } = (await answer).result;
      assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
      assert.deepEqual(plans.map((p) => [p.error, p.text, p.rows]), [["Stopped", null, null]]);
    }
    assert.equal(Number((await run({ procedure: "raw", sql: "SELECT 1 AS n", runId: "one" })).result.rows[0].n), 1);
  } finally {
    await own.query("DROP TABLE IF EXISTS studio_stop");
    await own.destroy();
  }
  // a pool without a free connection can't pass the request on: the script ends by itself, and Studio doesn't hang
  const busy = await new DataSource({ ...CONNECTIONS[DB], entities: [], ...(DB === "mssql" ? { pool: { max: 1 } } : { poolSize: 1 }) }).initialize();
  try {
    const slow = createStudioDispatcher(busy);
    const answer = slow({ procedure: "raw", sql: { postgres: "SELECT pg_sleep(1)", mssql: "WAITFOR DELAY '00:00:01'" }[DB] ?? "SELECT SLEEP(1) AS n", runId: "x" });
    await new Promise((r) => setTimeout(r, 300));
    await slow({ procedure: "raw-cancel", runId: "x" });
    await answer;
    assert.equal(Number((await slow({ procedure: "raw", sql: "SELECT 1 AS n" })).result.rows[0].n), 1);
  } finally {
    await busy.destroy();
  }
});

test("a query of the page is cancelled once the page doesn't wait for it any more", { skip: !["postgres", "mysql", "mariadb"].includes(DB) }, async () => {
  const slow = DB === "postgres" ? "SELECT 1 AS id, pg_sleep(20)::text AS name" : "SELECT 1 AS id, SUM(BENCHMARK(20000000, MD5(a.table_name))) AS name FROM information_schema.tables a";
  const entity = new EntitySchema({ name: "StudioSlow", tableName: "studio_slow", columns: { id: { type: Number, primary: true }, name: { type: String } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity] }).initialize();
  const server = require("http").createServer(require("../dist").createStudioHandler(own, { token: false }));
  try {
    await own.query("DROP VIEW IF EXISTS studio_slow");
    await own.query(`CREATE VIEW studio_slow AS ${slow}`);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/api`;
    const ask = (request, signal) => fetch(url, { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(request) }).then((r) => r.json());
    const running = async () => Number((await own.query(DB === "postgres"
      ? "SELECT count(*) AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%studio_slow%' AND pid <> pg_backend_pid()"
      : "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE info LIKE '%studio_slow%' AND id <> CONNECTION_ID()"))[0].n);
    for (const more of [{ count: false }, {}, { search: "x" }]) {
      const leave = new AbortController();
      const answer = ask({ procedure: "query", table: "StudioSlow", pageIndex: 0, pageSize: 5, ...more }, leave.signal).catch((e) => e.name);
      for (let i = 0; i < 40 && !(await running()); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(await running(), "it runs");
      const left = Date.now();
      leave.abort();
      assert.equal(await answer, "AbortError");
      while (await running()) {
        assert.ok(Date.now() - left < 3000, `still running: ${JSON.stringify(more)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    // the connections are as they were, for whoever has them next
    const limits = DB === "postgres" ? "SHOW statement_timeout" : "SHOW SESSION VARIABLES WHERE Variable_name IN ('max_execution_time', 'max_statement_time')";
    const all = await Promise.all(Array.from({ length: 10 }, () => own.query(limits)));
    assert.deepEqual(new Set(all.map((r) => Number(Object.values(r[0]).pop()))), new Set([0]));
    assert.equal((await ask({ procedure: "raw", sql: "SELECT 1 AS n" })).ok, true);
  } finally {
    server.close();
    server.closeAllConnections();
    await own.query("DROP VIEW IF EXISTS studio_slow");
    await own.destroy();
  }
});

test("the rows of a page don't wait for a slow count", async () => {
  const entity = new EntitySchema({ name: "StudioMany", tableName: "studio_many", columns: { id: { type: Number, primary: true }, name: { type: String } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity] }).initialize();
  const all = async (...sql) => { for (const s of sql) await own.query(s); };
  const can = ["postgres", "mysql", "mariadb"].includes(DB);
  const drop = ["DROP VIEW IF EXISTS studio_many", "DROP TABLE IF EXISTS studio_many_rows", ...(DB === "postgres" ? ["DROP FUNCTION IF EXISTS studio_wait()"] : [])];
  try {
    await all(...drop, "CREATE TABLE studio_many_rows (id int PRIMARY KEY, name varchar(20))", `INSERT INTO studio_many_rows VALUES ${Array.from({ length: 300 }, (_, i) => `(${i + 1}, 'n${i % 3}')`)}`);
    if (DB === "postgres") await all("CREATE FUNCTION studio_wait() RETURNS boolean LANGUAGE plpgsql VOLATILE AS 'BEGIN PERFORM pg_sleep(0.005); RETURN true; END'");
    await all(`CREATE VIEW studio_many AS SELECT id, name FROM studio_many_rows${DB === "postgres" ? " WHERE studio_wait()" : can ? " WHERE SLEEP(0.005) = 0" : ""}`);
    const run = createStudioDispatcher(own);
    assert.equal((await run({ procedure: "introspect" })).result.capabilities.lateCount, can);
    const query = async (more) => {
      const r = await run({ procedure: "query", table: "StudioMany", pageIndex: 0, pageSize: 5, ...more });
      assert.ok(r.ok, r.error?.message);
      return { ...r.result, queries: r.queries };
    };
    const first = await query({ countWithin: 300 });
    assert.equal(first.rows.length, 5);
    assert.deepEqual([first.filteredRowCount, first.counting, first.queries.length], can ? [-1, true, 1] : [300, undefined, 2], "the count that was dropped isn't listed");
    if (can) {
      // also where Studio may use one connection only
      const small = await new DataSource({ ...CONNECTIONS[DB], entities: [entity], poolSize: 2 }).initialize();
      const r = await createStudioDispatcher(small)({ procedure: "query", table: "StudioMany", pageIndex: 0, pageSize: 5, countWithin: 300 }).finally(() => small.destroy());
      assert.deepEqual([r.result?.rows.length, r.result?.counting], [5, true], r.error?.message);
      // with one connection in all there is none to cancel on: the application would wait for it
      const one = await new DataSource({ ...CONNECTIONS[DB], entities: [entity], poolSize: 1 }).initialize();
      try {
        const only = createStudioDispatcher(one);
        const { capabilities } = (await only({ procedure: "introspect" })).result;
        assert.deepEqual([capabilities.lateCount, capabilities.sqlStop], [false, false]);
        const all = await only({ procedure: "query", table: "StudioMany", pageIndex: 0, pageSize: 5, countWithin: 100 });
        assert.deepEqual([all.result?.filteredRowCount, all.result?.counting], [300, undefined], all.error?.message);
        const started = Date.now();
        await one.query("SELECT 1");
        assert.ok(Date.now() - started < 1000, "the application goes on at once");
      } finally {
        await one.destroy();
      }
      const active = DB === "postgres" ? "SELECT count(*) AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%studio_many%' AND pid <> pg_backend_pid()" : "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE info LIKE '%studio_many%' AND id <> CONNECTION_ID()";
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(Number((await own.query(active))[0].n), 0, "and doesn't go on");
    }
    const count = await query({ rows: false });
    assert.deepEqual([count.rows, count.filteredRowCount, count.queries.length], [[], 300, 1]);
    const found = await query({ countWithin: 20_000, filter: g([f("name", "=", "n1")]) });
    assert.deepEqual([found.filteredRowCount, found.counting, found.queries.length], [100, undefined, 2]);
    assert.equal((await query({ rows: false, search: "n2" })).filteredRowCount, 100);
  } finally {
    await all(...drop);
    await own.destroy();
  }
});

test("column statistics: what one pass gives, when the distinct values take too long", async () => {
  const { TypeormStudioAdapter } = require("../dist");
  const { SEARCH_TIMEOUT_MESSAGE, StudioError } = require("../dist/adapter");
  const adapter = new TypeormStudioAdapter(ds);
  const whole = await adapter.columnStats({ table: "Book", column: "pages" });
  assert.ok(whole.top.length && whole.distinct > 0 && !("partial" in whole));
  const guarded = adapter.guarded;
  let slow = 1;
  adapter.guarded = function (...args) {
    return slow-- > 0 ? Promise.reject(new StudioError(SEARCH_TIMEOUT_MESSAGE)) : guarded.apply(this, args);
  };
  const { rows, nulls, min, max } = whole;
  assert.deepEqual(await adapter.columnStats({ table: "Book", column: "pages" }), { rows, nulls, distinct: null, min, max, top: [], partial: true });
  slow = 2;
  await assert.rejects(adapter.columnStats({ table: "Book", column: "pages" }), /^StudioError: Reading this column took longer than 5s/);
});

test("a statement with very many rows: the first 100,000 are kept, and all are counted", async () => {
  const n = 100_005;
  const digits = "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
  const at = "a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d + 100000 * g.d";
  const many = `SELECT ${at} AS i, 'x' AS i FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e, ${digits} f, ${digits} g WHERE ${at} < ${n}`;
  const { rows, columns, rowCount, truncated } = await call({ procedure: "raw", sql: many });
  assert.deepEqual([rows.length, rowCount, truncated, columns], [100_000, n, true, ["i", "i (2)"]]);
  assert.equal(rows[99_999]["i (2)"], "x");
  // in a script, and what comes after it; a result of exactly that many is whole
  const script = await call({ procedure: "raw", sql: `${many};\nSELECT 7 AS z;\n${many.replace(`< ${n}`, "< 100000")}` });
  assert.deepEqual(script.results.map((r) => [r.rows.length, r.rowCount, r.truncated]), [[100_000, n, true], [1, 1, undefined], [100_000, 100_000, undefined]]);
  if (DB === "postgres") {
    const bound = await call({ procedure: "raw", sql: "SELECT i FROM generate_series(1, :n::int) AS i", params: { n } });
    assert.deepEqual([bound.rows.length, bound.rowCount, bound.truncated], [100_000, n, true]);
  }
});

test("a procedure that gives very many rows: not all of them are held, and its other results are there", { skip: !["mysql", "mariadb", "mssql"].includes(DB) }, async () => {
  const { Budget, holding } = require("../dist/raw-result");
  const n = 100_005;
  const digits = "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
  const at = "a.d + 10 * b.d + 100 * c.d + 1000 * e.d + 10000 * f.d + 100000 * g.d";
  const many = `SELECT ${at} AS i FROM ${digits} a, ${digits} b, ${digits} c, ${digits} e, ${digits} f, ${digits} g WHERE ${at} < ${n}`;
  const drop = "DROP PROCEDURE IF EXISTS studio_many_rows";
  await ds.query(drop);
  try {
    if (DB === "mssql") await ds.query(`CREATE PROCEDURE studio_many_rows @x int OUTPUT AS BEGIN ${many}; SELECT 7 AS z; SET @x = 8 END`);
    else await ds.query(`CREATE PROCEDURE studio_many_rows(OUT x int) BEGIN ${many}; SELECT 7 AS z; SET x = 8; END`);
    const { objects } = await call({ procedure: "db-objects" });
    const { id, type } = objects.find((o) => /studio_many_rows/.test(o.name));
    const r = await call({ procedure: "db-object-run", type, id, args: [{ value: "1" }] });
    assert.deepEqual([r.sets.map((s) => s.length), r.truncated, Number(r.sets[1][0].z)], [[1000, 1], [true, false], 7]);
    assert.deepEqual(r.out.map((o) => Number(o.value)), [8]);
    if (DB === "mssql") return;
    const runner = ds.createQueryRunner();
    try {
      assert.deepEqual((await holding(runner, new Budget(), () => runner.query("CALL studio_many_rows(@x)"))).slice(0, 2).map((s) => s.length), [100_000, 1]);
      assert.equal((await runner.query(many)).length, n, "the application's own queries are left alone");
    } finally {
      await runner.release();
    }
  } finally {
    await ds.query(drop);
  }
});

test("rows that are large: as many as fit are kept, in scripts and exports, and the rest is told", async () => {
  const { Budget } = require("../dist/raw-result");
  const entity = new EntitySchema({ name: "StudioLarge", tableName: "studio_large", columns: { id: { type: Number, primary: true }, body: { type: String, length: 4000 } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity] }).initialize();
  const { max } = Budget;
  const drop = "DROP TABLE IF EXISTS studio_large";
  try {
    await own.query(drop);
    await own.query("CREATE TABLE studio_large (id int PRIMARY KEY, body varchar(4000))");
    for (let i = 0; i < 6; i++) await own.query(`INSERT INTO studio_large VALUES ${Array.from({ length: 50 }, (_, x) => `(${i * 50 + x}, '${"x".repeat(2000)}')`)}`);
    const run = createStudioDispatcher(own);
    const ask = async (req) => {
      const r = await run(req);
      assert.ok(r.ok, r.error?.message);
      return r.result;
    };
    const rows = (order) => ({ procedure: "export", table: "StudioLarge", ...(order ? { sortOrder: [{ column: "body", direction: "asc" }] } : {}) });
    const whole = await ask(rows());
    assert.deepEqual([whole.rows.length, whole.total, whole.truncated], [300, 300, false]);
    Budget.max = 300_000; // about 150 rows
    const kept = await ask(rows());
    assert.ok(kept.rows.length > 100 && kept.rows.length < 200, `${kept.rows.length} rows`);
    assert.deepEqual([kept.total, kept.truncated, kept.rows.map((r) => r.id)], [300, true, kept.rows.map((_, i) => i)]);
    const sorted = await ask(rows(true));
    assert.ok(sorted.rows.length > 100 && sorted.rows.length < 200, `${sorted.rows.length} rows`);
    assert.deepEqual([sorted.total, sorted.truncated], [300, true]);
    // a script shares it, and each result keeps its first row
    const sql = "SELECT id, body FROM studio_large ORDER BY id";
    const { results } = await ask({ procedure: "raw", sql: `${sql};\n${sql};\nSELECT 5 AS five;\nUPDATE studio_large SET body = 'y' WHERE id < 3` });
    const [first, second, five, update = { rows: [], rowCount: 3 }] = results; // SQL Server lists results, not statements
    assert.ok(first.rows.length > 50 && first.rows.length < 100, `${first.rows.length} rows`);
    assert.deepEqual([first.rowCount, first.truncated, second.rows.length, second.rowCount, second.truncated], [300, true, 1, 300, true]);
    assert.deepEqual([Number(five.rows[0].five), five.truncated, update.rows.length, update.rowCount, update.truncated], [5, undefined, 0, 3, undefined]);
  } finally {
    Budget.max = max;
    await own.query(drop);
    await own.destroy();
  }
});

test("files come as their size when asked to, and are never saved as that", async () => {
  const type = { postgres: "bytea", mysql: "longblob", mariadb: "longblob", mssql: "varbinary", sqlite: "blob", sqljs: "blob" }[DB];
  const entity = new EntitySchema({
    name: "StudioFile", tableName: "studio_file",
    columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 }, data: { type, nullable: true, ...(DB === "mssql" ? { length: "MAX" } : {}) } },
    relations: { folder: { type: "many-to-one", target: "StudioFolder", joinColumn: { name: "folder_id" }, nullable: true } },
  });
  const folder = new EntitySchema({ name: "StudioFolder", tableName: "studio_folder", columns: { id: { type: Number, primary: true }, name: { type: String, length: 50 } } });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity, folder] }).initialize();
  const drop = ["DROP TABLE IF EXISTS studio_file", "DROP TABLE IF EXISTS studio_folder"];
  const big = Buffer.alloc(3000, 7), small = Buffer.from([1, 2, 3]);
  try {
    for (const q of [...drop, "CREATE TABLE studio_folder (id int PRIMARY KEY, name varchar(50))", `CREATE TABLE studio_file (id int PRIMARY KEY, name varchar(50), data ${DB === "mssql" ? "varbinary(max)" : type}, folder_id int)`]) await own.query(q);
    await own.getRepository("StudioFolder").insert({ id: 1, name: "docs" });
    await own.getRepository("StudioFile").insert([{ id: 1, name: "a", data: big, folder: { id: 1 } }, { id: 2, name: "b", data: small }, { id: 3, name: "c", data: null }]);
    const run = createStudioDispatcher(own);
    const ask = async (req) => {
      const r = await run(req);
      assert.ok(r.ok, r.error?.message);
      return JSON.parse(JSON.stringify(r.result, require("../dist/adapter").jsonReplacer));
    };
    const page = { procedure: "query", table: "StudioFile", pageIndex: 0, pageSize: 10 };
    const data = (r) => r.rows.map((x) => x.data);
    const whole = [{ $binary: big.toString("base64") }, { $binary: "AQID" }, null];
    assert.deepEqual(data(await ask(page)), whole, "all of it, unless asked otherwise");
    const cut = [{ $studioLarge: 3000 }, whole[1], null];
    for (const more of [{}, { joins: ["folder.name"] }, { search: "a", filter: g([f("id", "<", 9)]) }, { sortOrder: [{ column: "name", direction: "asc" }] }]) {
      const got = await ask({ ...page, ...more, largeOver: 1000 });
      assert.deepEqual(data(got)[0], cut[0], JSON.stringify(more));
      assert.deepEqual(Object.keys(got.rows[0]).filter((k) => /studio/i.test(k)), []);
    }
    assert.deepEqual(data(await ask({ ...page, largeOver: 1000 })), cut);

    const stored = async () => (await own.getRepository("StudioFile").findOneBy({ id: 1 })).data;
    for (const req of [
      { procedure: "update", table: "StudioFile", updates: [{ row: { id: 1 }, changes: { data: cut[0] } }] },
      { procedure: "insert", table: "StudioFile", rows: [{ id: 4, name: "d", data: cut[0] }] },
    ]) {
      const r = await run(req);
      assert.match(r.error?.message ?? "", /^Nothing was saved: the content of data wasn't loaded/);
    }
    assert.ok(big.equals(Buffer.from(await stored())));
    // a save answers with the size as well, and what was inserted can be taken back by it
    const added = await ask({ procedure: "save", table: "StudioFile", largeOver: 1000, rows: [{ id: 5, name: "e", data: { $binary: big.toString("base64") } }], updates: [{ row: { id: 1 }, changes: { name: "z" } }] });
    assert.deepEqual([added.inserted[0].data, added.updated[0].data, added.updated[0].name], [cut[0], cut[0], "z"]);
    const undo = (size) => run({ procedure: "save", table: "StudioFile", deletes: [{ ...added.inserted[0], data: { $studioLarge: size } }], asLoaded: true });
    assert.equal((await undo(2999)).ok, false);
    assert.equal((await undo(3000)).ok, true);
    // a change to the file, found out by its size
    const clear = { procedure: "save", table: "StudioFile", updates: [{ row: { id: 1 }, changes: { data: null }, original: { data: { $studioLarge: 2999 } } }] };
    assert.equal((await run(clear)).ok, false);
    assert.ok(big.equals(Buffer.from(await stored())));
    clear.updates[0].original.data.$studioLarge = 3000;
    await ask(clear);
    assert.equal(await stored(), null);
  } finally {
    for (const q of drop) await own.query(q);
    await own.destroy();
  }
});

test("many rows in few statements: each keeps its own key, and an error names its row", { skip: /sqlite|sqljs/.test(DB) }, async () => {
  const statements = [];
  const logger = { logQuery: (q) => void statements.push(q), logQueryError() {}, logQuerySlow() {}, logSchemaBuild() {}, logMigration() {}, log() {} };
  const entity = new EntitySchema({
    name: "StudioCrowd", tableName: "studio_crowd",
    columns: { id: { type: Number, primary: true, generated: true }, code: { type: String, length: 20 }, n: { type: Number, nullable: true }, v: { type: Number, version: true } },
  });
  const own = await new DataSource({ ...CONNECTIONS[DB], entities: [entity], logging: true, logger }).initialize();
  const id = { postgres: "serial PRIMARY KEY", mssql: "int IDENTITY PRIMARY KEY" }[DB] ?? "int AUTO_INCREMENT PRIMARY KEY";
  const drop = ["DROP TABLE IF EXISTS studio_crowd", ...(DB === "postgres" ? ["DROP FUNCTION IF EXISTS studio_skip()"] : [])];
  const run = createStudioDispatcher(own);
  const send = async (req) => {
    statements.length = 0;
    return run({ procedure: "save", table: "StudioCrowd", ...req });
  };
  const ok = async (req) => {
    const r = await send(req);
    assert.ok(r.ok, r.error?.message);
    return r.result;
  };
  const writes = (verb) => statements.filter((q) => q.startsWith(verb)).length;
  const all = () => own.getRepository("StudioCrowd").find({ order: { id: "ASC" } });
  try {
    for (const q of drop) await own.query(q);
    await own.query(`CREATE TABLE studio_crowd (id ${id}, code varchar(20) NOT NULL UNIQUE, n int, v int NOT NULL)`);
    const rows = Array.from({ length: 250 }, (_, i) => ({ code: `c${i}`, ...(i === 120 ? {} : { n: i }) }));
    const { inserted } = await ok({ rows });
    assert.deepEqual(inserted.map((r) => [r.code, r.n, r.v]), rows.map((r) => [r.code, r.n ?? null, 1]));
    assert.deepEqual((await all()).map((r) => [r.id, r.code]), inserted.map((r) => [r.id, r.code]), "each row has the key it was said to have");
    if (["postgres", "mariadb"].includes(DB)) assert.ok(writes("INSERT") <= 6, `${writes("INSERT")} statements`);

    // the same change to all
    const edit = (change, some = inserted) => some.map((r) => ({ row: { id: r.id }, changes: change, original: Object.fromEntries(Object.keys(change).map((k) => [k, r[k]])) }));
    const { updated } = await ok({ updates: edit({ n: 7 }) });
    assert.deepEqual([updated.length, updated.every((r) => r.n === 7 && r.v === 2), writes("UPDATE")], [250, true, 2]);
    // somebody else changed one
    await own.query("UPDATE studio_crowd SET n = 8 WHERE code = 'c30'");
    const conflict = await send({ updates: edit({ n: 9 }, updated) });
    assert.match(conflict.error?.message ?? "", new RegExp(`a row of StudioCrowd changed since you loaded it: .*${inserted[30].id}`));
    assert.equal((await all()).filter((r) => r.n === 9).length, 0);
    await own.query("UPDATE studio_crowd SET n = 7 WHERE code = 'c30'");

    // an error names the row, and nothing is kept
    const twice = await send({ rows: [...Array.from({ length: 60 }, (_, i) => ({ code: `d${i}` })), { code: "c5" }, { code: "e" }] });
    assert.deepEqual([twice.ok, twice.error.at], [false, { in: "rows", index: 60 }]);
    const both = await send({ rows: [{ code: "g" }, { code: "c5" }, { code: "h", n: "no number" }] });
    assert.deepEqual([both.ok, both.error.at], [false, { in: "rows", index: 1 }], "of two bad rows the first is named");
    const same = await send({ updates: edit({ code: "same" }, updated.slice(0, 3)) });
    assert.deepEqual([same.ok, same.error.at], [false, { in: "updates", index: 1 }]);
    assert.equal((await all()).length, 250);

    if (DB === "postgres") {
      // a trigger that leaves out rows: no other row may get their key
      await own.query("CREATE FUNCTION studio_skip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.code LIKE 'skip%' THEN RETURN NULL; END IF; RETURN NEW; END $$");
      await own.query("CREATE TRIGGER studio_skip BEFORE INSERT OR UPDATE ON studio_crowd FOR EACH ROW EXECUTE FUNCTION studio_skip()");
      const r = await send({ rows: [{ code: "f1" }, { code: "skip" }, { code: "f2" }] });
      const now = await all();
      if (r.ok) for (const x of r.result.inserted) assert.ok(!x || now.some((y) => y.id === x.id && y.code === x.code), JSON.stringify(x));
      else assert.equal(now.length, 250);
      await own.query("UPDATE studio_crowd SET code = 'skipped' WHERE code = 'c9'").catch(() => {});
      await own.query("DROP TRIGGER studio_skip ON studio_crowd");
    }

    // an import with one key twice: the last row counts
    const [x, y] = updated.slice(-2).map((r) => r.id);
    await ok({ existing: "update", rows: [{ id: x, code: "one" }, { id: y, code: "two" }, { id: x, code: "three" }] });
    assert.deepEqual((await all()).filter((r) => r.id === x || r.id === y).map((r) => r.code), ["three", "two"]);

    if (/mysql|mariadb/.test(DB)) {
      // a deadlock ends the whole transaction: nothing may go on after it
      await own.query("DROP TABLE IF EXISTS studio_other");
      await own.query("CREATE TABLE studio_other (id int PRIMARY KEY, v int)");
      await own.query("INSERT INTO studio_other VALUES (1, 0)");
      await own.query("CREATE TRIGGER studio_touch BEFORE UPDATE ON studio_crowd FOR EACH ROW UPDATE studio_other SET v = v + 1 WHERE id = 1");
      const app = own.createQueryRunner();
      try {
        await app.connect();
        await app.query("START TRANSACTION");
        await app.query("UPDATE studio_other SET v = 5 WHERE id = 1");
        await app.query(`INSERT INTO studio_other VALUES ${Array.from({ length: 300 }, (_, i) => `(${i + 10}, 1)`)}`); // the transaction with more to undo survives
        const some = updated.slice(0, 3);
        const saving = send({ rows: [{ code: "before" }], updates: edit({ n: 99 }, some) });
        await new Promise((r) => setTimeout(r, 400)); // it waits for the application now, and the application then for it
        await app.query(`UPDATE studio_crowd SET n = 1 WHERE id = ${some[1].id}`);
        const refused = await saving;
        await app.query("COMMIT");
        assert.match(refused.error?.message ?? "", /[Dd]eadlock/);
        const now = await all();
        assert.deepEqual([now.some((r) => r.code === "before"), now.filter((r) => r.n === 99).length], [false, 0]);
      } finally {
        await app.query("ROLLBACK").catch(() => {});
        await app.release();
        await own.query("DROP TRIGGER studio_touch");
        await own.query("DROP TABLE studio_other");
      }
    }

    const { affected } = await ok({ deletes: updated.slice(0, 210).map((r) => ({ id: r.id })) });
    assert.deepEqual([affected, writes("DELETE")], [210, 2]);
    assert.ok((await all()).every((r) => !updated.slice(0, 210).some((x) => x.id === r.id)));
  } finally {
    for (const q of drop) await own.query(q);
    await own.destroy();
  }
});

test("a column that is sorted by twice counts once, on every page and in exports", async () => {
  const sortOrder = [{ column: "pages", direction: "asc" }, { column: "pages", direction: "desc" }];
  const all = async (more) => {
    const rows = [];
    for (let pageIndex = 0; ; pageIndex++) {
      const page = (await call({ procedure: "query", table: "Book", pageIndex, pageSize: 7, sortOrder, ...more })).rows;
      rows.push(...page);
      if (page.length < 7) return rows.map((r) => r.pages);
    }
  };
  const plain = await all();
  assert.deepEqual(plain, (await all({ sortOrder: sortOrder.slice(0, 1) })));
  assert.deepEqual(await all({ joins: ["author.name"] }), plain);
  assert.deepEqual((await call({ procedure: "export", table: "Book", sortOrder })).rows.map((r) => r.pages), plain);
});
