// Run with: npm run build && npm test
require("reflect-metadata");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { DataSource, EntitySchema } = require("typeorm");
const { createStudioDispatcher } = require("../dist");
const { splitStatements } = require("../dist/adapter");

// TEST_DB=postgres|mysql|mariadb|mssql runs the same suite against a live server (see CONTRIBUTING.md, "Tests").
// MongoDB has its own suite (test/mongo.test.js).
const DB = process.env.TEST_DB || "sqlite";
const CONNECTIONS = {
  sqlite: { type: "better-sqlite3", database: ":memory:" },
  postgres: { type: "postgres", url: process.env.PG_URL || "postgres://postgres@127.0.0.1:5433/studio" },
  mysql: { type: "mysql", url: process.env.MYSQL_URL || "mysql://studio:studio@127.0.0.1:3307/studio" },
  mariadb: { type: "mariadb", url: process.env.MARIADB_URL || process.env.MYSQL_URL || "mysql://studio:studio@127.0.0.1:3307/studio" },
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
    name: { type: String },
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
  columns: { id: { type: Number, primary: true, generated: true }, number: { type: String } },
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
  relations: { author: { type: "many-to-one", target: "Author", inverseSide: "books", nullable: true, onDelete: "SET NULL" } },
});

let ds, call;
before(async () => {
  ds = new DataSource({ ...CONNECTIONS[DB], entities: [Author, Book, Agency, Passport], synchronize: true, dropSchema: true });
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

test("introspect exposes entities, FK join columns and relations", async () => {
  const r = await call({ procedure: "introspect" });
  const book = r.tables.find((t) => t.id === "Book");
  assert.deepEqual(book.primaryKeys, ["id"]);
  const fk = book.columns.find((c) => c.name === "authorId");
  assert.deepEqual(fk.fk, { entity: "Author", column: "id", relation: "author" });
  const author = r.tables.find((t) => t.id === "Author");
  assert.equal(author.columns.find((c) => c.name === "kind").group, "enum");
  assert.deepEqual(author.relations[0].inverseJoinColumns, [{ column: "authorId", referencedColumn: "id" }]);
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
  const n = await call({ procedure: "query", table: "Author", pageIndex: 0, pageSize: 50, filter: g([f("meta", "is null")]) });
  assert.equal(n.filteredRowCount, 2);
  const s = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, search: "book 2" });
  assert.equal(s.filteredRowCount, 11); // Book 2, Book 20..29
});

test("rejects unknown columns and entities (no SQL injection through identifiers)", async () => {
  await assert.rejects(call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, sortOrder: [{ column: "id;drop", direction: "asc" }] }), /Unknown column/);
  await assert.rejects(call({ procedure: "query", table: "sqlite_master", pageIndex: 0, pageSize: 5 }), /Unknown entity/);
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

test("splitStatements ignores semicolons in strings and comments", () => {
  const parts = splitStatements("select ';' as a; -- x;y\nselect 2; /* ; */ select 3");
  assert.deepEqual(parts.map((p) => p.text), ["select ';' as a", "-- x;y\nselect 2", "/* ; */ select 3"]);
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
  const denied = await ro({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, filter: g([sqlF]) });
  assert.equal(denied.ok, false);
  assert.match(denied.error.message, /read-only/);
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
    assert.match(page.headers["content-security-policy"], /script-src 'self'(;|$)/);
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
    assert.equal(open.headers.location, "/?x=1");
    const cookie = open.headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const pair = cookie.split(";")[0];
    assert.equal((await send({ method: "GET", path: "/", headers: { cookie: pair } })).status, 200);
    assert.equal(JSON.parse((await api({ cookie: `other=1; ${pair}` })).body).ok, true);
    assert.equal((await api({ cookie: pair.replace(/=.*/, "=nope") })).status, 401);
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
