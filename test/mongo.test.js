// MongoDB suite. Run with: npm run build && npm run test:mongo  (MONGO_URL defaults to mongodb://127.0.0.1:27018/studio_test)
require("reflect-metadata");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { DataSource, EntitySchema } = require("typeorm");
const { createStudioDispatcher } = require("../dist");
const { parseShell } = require("../dist/mongo-shell");
const { jsonReplacer } = require("../dist/adapter");

const ENABLED = process.env.TEST_DB === "mongodb" || !!process.env.MONGO_URL;
const URL = process.env.MONGO_URL || "mongodb://127.0.0.1:27018/studio_test";
const skip = ENABLED ? false : "run `npm run test:mongo` (or set MONGO_URL) to run the MongoDB suite";

class Address {}
const AddressSchema = new EntitySchema({ name: "Address", target: Address, columns: { city: { type: String }, zip: { type: String, nullable: true } } });
const Book = new EntitySchema({
  name: "Book",
  columns: {
    _id: { type: "objectId", objectId: true, primary: true },
    title: { type: String },
    pages: { type: Number, default: 0 },
    published: { type: Boolean, default: false },
    kind: { type: "enum", enum: ["novel", "manual"], nullable: true },
    tags: { type: "array", nullable: true },
    meta: { type: "json", nullable: true },
    cover: { type: "binary", nullable: true },
    created: { type: Date, createDate: true },
    due: { type: "date", nullable: true },
    updated: { type: Date, updateDate: true },
  },
  embeddeds: { publisher: { schema: AddressSchema } },
});

let ds, call;
before(async () => {
  if (!ENABLED) return;
  ds = new DataSource({ type: "mongodb", url: URL, entities: [Book] });
  await ds.initialize();
  await ds.mongoManager.deleteMany(Book, {});
  const d = createStudioDispatcher(ds);
  call = async (req) => {
    const r = await d(req);
    if (!r.ok) throw Object.assign(new Error(r.error.message), r.error);
    return r.result;
  };
  const repo = ds.getMongoRepository(Book);
  for (let i = 0; i < 30; i++) {
    await repo.save(
      repo.create({
        title: i === 7 ? "Odd_% [title]" : `Book ${i}`,
        pages: i * 10,
        published: i % 2 === 0,
        kind: i % 3 === 0 ? "manual" : "novel",
        tags: i < 3 ? ["intro", `t${i}`] : null,
        meta: i === 1 ? { a: 1 } : null,
        publisher: { city: i % 2 ? "Oslo" : "Lima" },
      }),
    );
  }
});
after(() => ds?.destroy());

const f = (column, operator, value, after = "and") => ({ kind: "ColumnFilter", id: column, column, operator, value, after });
const g = (filters, after = "and") => ({ kind: "FilterGroup", id: "g", after, filters });
const q = (extra) => call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 50, ...extra });

test("row-estimates uses the collections' metadata counts", { skip }, async () => {
  const r = await call({ procedure: "row-estimates" });
  assert.deepEqual(r, { rows: { Book: 30 }, exact: false });
});

test("introspect: ObjectId key, dotted embedded paths, Mongo capabilities", { skip }, async () => {
  const r = await call({ procedure: "introspect" });
  assert.equal(r.driver, "mongodb");
  const book = r.tables.find((t) => t.id === "Book");
  assert.deepEqual(book.primaryKeys, ["_id"]);
  const id = book.columns.find((c) => c.name === "_id");
  assert.equal(id.dbType, "objectId");
  assert.equal(id.isManaged, true);
  assert.ok(book.columns.some((c) => c.name === "publisher.city"));
  assert.equal(book.columns.find((c) => c.name === "kind").group, "enum");
  // BSON dates are timestamps: the UI shows them in local time and edits date and time
  for (const name of ["created", "due"]) {
    const c = book.columns.find((x) => x.name === name);
    assert.deepEqual([c.type, c.group, c.dbType], ["datetime", "datetime", "date"], name);
  }
  assert.deepEqual(book.relations, []);
  assert.equal(r.capabilities.queryLanguage, "mongodb");
  assert.equal(r.capabilities.insights, false);
  assert.equal(r.capabilities.schemaDiff, false);
  assert.equal(r.capabilities.dbObjects, false);
  assert.equal(r.capabilities.sqlEditor, true);
});

test("count and stable pagination by _id", { skip }, async () => {
  assert.equal((await call({ procedure: "count" })).Book, 30);
  const r = await call({ procedure: "query", table: "Book", pageIndex: 2, pageSize: 7 });
  const at = await call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 7, offset: 14 });
  assert.deepEqual(at.rows, r.rows, "a page can also start at a row");
  assert.equal(r.filteredRowCount, 30);
  assert.deepEqual(r.rows.map((x) => x.pages), [140, 150, 160, 170, 180, 190, 200]);
  assert.match(r.sql, /^db\.book\.find\(/);
  assert.equal(typeof r.rows[0]._id, "object", "ObjectId (serialised to hex over HTTP)");
});

test("sorting, nested groups and AND/OR joiners (AND binds tighter)", { skip }, async () => {
  const filter = g([f("published", "=", true), g([f("pages", ">=", 200, "or"), f("pages", "<", 30)])]);
  const r = await q({ filter, sortOrder: [{ column: "pages", direction: "desc" }] });
  assert.deepEqual(r.rows.map((x) => x.pages), [280, 260, 240, 220, 200, 20, 0]);
  // a = true AND pages < 30 OR pages >= 280  →  (0, 20) + (280, 290)
  const flat = await q({ filter: g([f("published", "=", "true"), f("pages", "<", "30", "or"), f("pages", ">=", 280)]), sortOrder: [{ column: "pages", direction: "asc" }] });
  assert.deepEqual(flat.rows.map((x) => x.pages), [0, 20, 280, 290]);
});

test("text operators escape regex/LIKE characters and work on embedded and numeric fields", { skip }, async () => {
  assert.equal((await q({ filter: g([f("title", "contains", "_% [")]) })).filteredRowCount, 1);
  assert.equal((await q({ filter: g([f("title", "contains", "BOOK 2")]) })).filteredRowCount, 11);
  assert.equal((await q({ filter: g([f("title", "starts with", "odd")]) })).filteredRowCount, 1);
  assert.equal((await q({ filter: g([f("title", "ends with", "29")]) })).filteredRowCount, 1);
  assert.equal((await q({ filter: g([f("title", "like", "Book _")]) })).filteredRowCount, 9);
  assert.equal((await q({ filter: g([f("publisher.city", "=", "Oslo")]) })).filteredRowCount, 15);
  assert.equal((await q({ filter: g([f("pages", "contains", "15")]) })).filteredRowCount, 1, "numbers match by their text");
  assert.equal((await q({ filter: g([f("title", "not contains", "book")]) })).filteredRowCount, 1);
  assert.equal((await q({ filter: g([f("tags", "contains", "intro")]) })).filteredRowCount, 3, "matches array elements");
});

test("a date on a date field means that whole local day", { skip }, async () => {
  const p = (x) => String(x).padStart(2, "0");
  const local = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const first = (await q({ sortOrder: [{ column: "created", direction: "asc" }] })).rows[0];
  const created = new Date(first.created);
  const day = local(created);
  const count = async (op, v) => (await q({ filter: g([f("created", op, v)]) })).filteredRowCount;
  const onDay = await count("=", day);
  assert.ok(onDay >= 1);
  assert.equal((await count("!=", day)) + onDay, 30);
  assert.equal(await count(">=", day), 30);
  assert.equal(await count("<", day), 0);
  assert.equal(await count("=", local(new Date(created.getFullYear(), created.getMonth(), created.getDate() - 1))), 0);
});

test("boolean text in any spelling; anything else is an error", { skip }, async () => {
  assert.equal((await q({ filter: g([f("published", "=", "TRUE")]) })).filteredRowCount, 15);
  assert.equal((await q({ filter: g([f("published", "=", "No")]) })).filteredRowCount, 15);
  await assert.rejects(q({ filter: g([f("published", "=", "maybe")]) }), /not true or false/);
});

test("relative dates in filters", { skip }, async () => {
  assert.equal((await q({ filter: g([f("created", ">", "now-1d")]) })).filteredRowCount, 30);
  assert.equal((await q({ filter: g([f("created", "<", "yesterday")]) })).filteredRowCount, 0);
  assert.equal((await q({ filter: g([f("created", ">", "now+1h")]) })).filteredRowCount, 0);
});

test("between: inclusive range and open ends", { skip }, async () => {
  const all = (await q({ pageSize: 100 })).rows.map((r) => r.pages).filter((n) => typeof n === "number");
  const expect = (lo, hi) => all.filter((n) => (lo === null || n >= lo) && (hi === null || n <= hi)).length;
  assert.equal((await q({ filter: g([f("pages", "between", "100..200")]) })).filteredRowCount, expect(100, 200));
  assert.equal((await q({ filter: g([f("pages", "between", [100, 200])]) })).filteredRowCount, expect(100, 200));
  assert.equal((await q({ filter: g([f("pages", "between", "250..")]) })).filteredRowCount, expect(250, null));
  assert.equal((await q({ filter: g([f("pages", "between", "..20")]) })).filteredRowCount, expect(null, 20));
  assert.ok(expect(100, 200) > 0);
  await assert.rejects(q({ filter: g([f("pages", "between", "..")]) }), /at least one end/);
});

test("is empty / is not empty: missing, null or \"\" for text", { skip }, async () => {
  const rows = (await q({ pageSize: 100 })).rows;
  const blank = (v) => v === null || v === undefined || v === "";
  const n = async (column, operator) => (await q({ filter: g([f(column, operator, null)]) })).filteredRowCount;
  const zipEmpty = rows.filter((r) => blank(r["publisher.zip"])).length;
  assert.ok(zipEmpty > 0);
  assert.equal(await n("publisher.zip", "is empty"), zipEmpty);
  assert.equal(await n("publisher.zip", "is not empty"), rows.length - zipEmpty);
  const id = rows[0]._id;
  await call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { "publisher.zip": "" } }] });
  try {
    assert.equal(await n("publisher.zip", "is empty"), rows.filter((r) => r._id === id || blank(r["publisher.zip"])).length, "\"\" counts as empty");
  } finally {
    await call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { "publisher.zip": rows[0]["publisher.zip"] ?? null } }] });
  }
  assert.equal(await n("pages", "is empty"), rows.filter((r) => blank(r.pages)).length);
});

test("in / is null / ObjectId equality", { skip }, async () => {
  assert.equal((await q({ filter: g([f("pages", "in", "10, 20, 30")]) })).filteredRowCount, 3);
  assert.equal((await q({ filter: g([f("pages", "not in", "10, 20, 30")]) })).filteredRowCount, 27);
  assert.equal((await q({ filter: g([f("kind", "not in", "manual")]) })).filteredRowCount, 20);
  assert.equal((await q({ filter: g([f("tags", "in", "t0, t2")]) })).filteredRowCount, 2, "in matches array elements");
  assert.equal((await q({ filter: g([f("tags", "not in", "intro")]) })).filteredRowCount, 27, "null arrays count as not in");
  assert.equal((await q({ filter: g([f("meta", "is null")]) })).filteredRowCount, 29);
  assert.equal((await q({ filter: g([f("meta", "is not null")]) })).filteredRowCount, 1);
  const first = (await q({})).rows[0];
  const hex = String(first._id);
  const one = await q({ filter: g([f("_id", "=", hex)]) });
  assert.equal(one.filteredRowCount, 1);
  await assert.rejects(q({ filter: g([f("_id", "=", "nope")]) }), /not a valid ObjectId/);
});

test("full-table search covers text, enum, array and (for numeric needles) number fields", { skip }, async () => {
  assert.equal((await q({ search: "book 2" })).filteredRowCount, 11);
  assert.equal((await q({ search: "MANUAL" })).filteredRowCount, 10);
  // an _id is found too, and ids made one after the other share most of their digits: "290" can be among them
  const has290 = (await q()).rows.filter((r) => r.pages === 290 || String(r._id).includes("290"));
  assert.ok(has290.some((r) => r.pages === 290));
  assert.equal((await q({ search: "290" })).filteredRowCount, has290.length);
});

test("raw filter clause takes a Mongo query document; server-side JS is refused", { skip }, async () => {
  const raw = (sql) => ({ kind: "SqlFilter", id: "s", sql, after: "and" });
  const r = await q({ filter: g([raw("{ pages: { $gte: 250 } }"), f("published", "=", true)]) });
  assert.deepEqual(r.rows.map((x) => x.pages).sort((a, b) => a - b), [260, 280]);
  await assert.rejects(q({ filter: g([raw("{ $where: 'sleep(1000)' }")]) }), /not allowed/);
  await assert.rejects(q({ filter: g([raw("[1]")]) }), /must be a document/);
  await assert.rejects(q({ filter: g([raw("{ pages: ")]) }), /Invalid Mongo filter/);
  const ro = createStudioDispatcher(ds, { readOnly: true });
  assert.equal((await ro({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, filter: g([raw("{}")]) })).ok, false);
});

test("insert (defaults + managed dates), update through the entity, delete", { skip }, async () => {
  const ins = await call({ procedure: "insert", table: "Book", rows: [{ _id: "", title: "New", pages: "12", "publisher.city": "Rome", tags: '["a","b"]', meta: '{ "x": 1 }' }] });
  const row = ins.rows[0];
  assert.equal(row.title, "New");
  assert.equal(row.pages, 12);
  assert.equal(row["publisher.city"], "Rome");
  assert.deepEqual(row.tags, ["a", "b"]);
  assert.deepEqual(row.meta, { x: 1 });
  assert.ok(row.created instanceof Date, "createDate filled");
  const id = String(row._id);

  await new Promise((r) => setTimeout(r, 20));
  const up = await call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { published: "true", "publisher.zip": "00100", meta: null } }] });
  assert.equal(up.rows[0].published, true);
  assert.equal(up.rows[0]["publisher.zip"], "00100");
  assert.equal(up.rows[0]["publisher.city"], "Rome", "sibling embedded field kept");
  assert.equal(up.rows[0].meta, null);
  const due = await call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { due: "2026-05-01T10:30:15.250Z" } }] });
  assert.equal(new Date(due.rows[0].due).toISOString(), "2026-05-01T10:30:15.250Z", "time of day kept");
  assert.ok(up.rows[0].updated > row.updated, "updateDate bumped");

  // a save based on values that changed since they were loaded is refused; without `original` it overwrites
  const loaded = JSON.parse(JSON.stringify(up.rows[0]));
  const conflict = { row: { _id: id }, changes: { title: "Mine" }, original: { title: loaded.title } };
  await call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { "publisher.zip": "00200" }, original: { "publisher.zip": loaded["publisher.zip"] } }] });
  await ds.getMongoRepository("Book").updateOne({ title: "New" }, { $set: { title: "Elsewhere" } });
  const refused = await call({ procedure: "update", table: "Book", updates: [conflict] }).then(() => null, (e) => e);
  assert.equal(refused?.name, "EditConflict");
  assert.match(refused.message, /\(title\)/);
  assert.equal((await call({ procedure: "update", table: "Book", updates: [{ row: conflict.row, changes: conflict.changes }] })).rows[0].title, "Mine");

  await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { pages: "x" } }] }), /not a number/);
  await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { _id: "6b01f0aacabf4f74c55b03aa" } }] }), /can't be changed/);
  assert.equal((await call({ procedure: "delete", table: "Book", rows: [{ _id: id }] })).affected, 1);
  await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { pages: 1 } }] }), /no longer exists/);
});

test("query console runs mongosh-style commands", { skip }, async () => {
  const names = await call({ procedure: "raw", sql: "db.getCollectionNames()" });
  assert.ok(names.rows.some((r) => r.name === "book"));
  const found = await call({ procedure: "raw", sql: "db.book.find({ pages: { $lt: 30 } }, { title: 1, _id: 0 }).sort({ pages: -1 }).limit(2)" });
  assert.deepEqual(found.rows, [{ title: "Book 2" }, { title: "Book 1" }]);
  const agg = await call({ procedure: "raw", sql: `db.getCollection("book").aggregate([{ $group: { _id: "$published", n: { $sum: 1 } } }, { $sort: { _id: 1 } }])` });
  assert.deepEqual(agg.rows, [{ _id: false, n: 15 }, { _id: true, n: 15 }]);
  const cnt = await call({ procedure: "raw", sql: "// comment\ndb.book.countDocuments({ 'publisher.city': 'Lima' });" });
  assert.deepEqual(cnt.rows, [{ count: 15 }]);
  const upd = await call({ procedure: "raw", sql: "db.book.updateMany({ pages: { $gte: 280 } }, { $set: { flagged: true } })" });
  assert.equal(upd.rowCount, 2);
  const cmd = await call({ procedure: "raw", sql: "db.runCommand({ ping: 1 })" });
  assert.equal(cmd.rows[0].ok, 1);
  await assert.rejects(call({ procedure: "raw", sql: "db.book.find({}).forEach()" }), /can't follow/);
  await assert.rejects(call({ procedure: "raw", sql: "db.book.find({}).forEach(print)" }), /Unknown value "print"/);
  await assert.rejects(call({ procedure: "raw", sql: "require('fs')" }), /start with "db\."/);
  const ro = createStudioDispatcher(ds, { readOnly: true });
  assert.equal((await ro({ procedure: "raw", sql: "db.book.deleteMany({})" })).ok, false);
});

test("query console: mongosh aliases, explain() and database helpers", { skip }, async () => {
  const raw = (sql) => call({ procedure: "raw", sql });
  assert.deepEqual((await raw("db.book.count({ published: true })")).rows, [{ count: 15 }]);
  // like mongosh, cursor.count() counts the whole match: skip and limit don't apply
  assert.deepEqual((await raw("db.book.find({ published: true }).limit(2).count()")).rows, [{ count: 15 }]);
  assert.deepEqual((await raw("db.book.find().count()")).rows, [{ count: 30 }]);
  const ix = await raw("db.book.getIndexes()");
  assert.ok(ix.rows.some((r) => r.name === "_id_"), JSON.stringify(ix.rows));
  const plan = await raw("db.book.find({ pages: { $gt: 100 } }).sort({ pages: 1 }).explain()");
  assert.equal(plan.rows.length, 1);
  assert.ok(plan.rows[0].queryPlanner, Object.keys(plan.rows[0]).join(","));
  const aggPlan = await raw(`db.book.aggregate([{ $match: { published: true } }]).explain("queryPlanner")`);
  assert.equal(aggPlan.rows.length, 1);
  await assert.rejects(raw("db.book.find().explain().limit(1)"), /explain\(\) must come last/);
  await assert.rejects(raw("db.book.aggregate([]).count()"), /can't follow/);
  const name = (await raw("db.getName()")).rows[0].name;
  assert.ok(typeof name === "string" && name.length > 0);
  const infos = await raw(`db.getCollectionInfos({ name: "book" })`);
  assert.deepEqual(infos.rows.map((r) => r.name), ["book"]);
  assert.deepEqual((await call({ procedure: "sql-lint", sql: "db.book.find().count();\ndb.book.getIndexes()" })).diagnostics, []);
});

test("lint reports parse errors with positions without contacting the server", { skip }, async () => {
  assert.deepEqual((await call({ procedure: "sql-lint", sql: "db.book.find({ a: 1 })" })).diagnostics, []);
  const sql = "db.book.find({ a: 1 });\ndb.book.find({ a: })";
  const bad = await call({ procedure: "sql-lint", sql });
  assert.equal(bad.diagnostics.length, 1);
  assert.equal(sql.slice(bad.diagnostics[0].from, bad.diagnostics[0].to), "}");
  const unknown = await call({ procedure: "sql-lint", sql: "db.book.explode()" });
  assert.match(unknown.diagnostics[0].message, /Unsupported collection method/);
});

test("sql-schema lists collections and field paths; schema-diff reports unsupported", { skip }, async () => {
  const s = await call({ procedure: "sql-schema" });
  assert.equal(s.dialect, "mongodb");
  assert.ok(s.namespace.book.includes("publisher.city"));
  const diff = await call({ procedure: "schema-diff" });
  assert.equal(diff.supported, false);
});

test("Console view receives each operation as a shell command", { skip }, async () => {
  const d = createStudioDispatcher(ds);
  const r = await d({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 3, filter: g([f("pages", ">", 100)]) });
  assert.equal(r.ok, true);
  assert.ok(r.queries.some((x) => /^db\.book\.find\(\{ pages: \{ \$gt: 100 \} \}\)/.test(x.sql)));
  assert.ok(r.queries.some((x) => /countDocuments/.test(x.sql)));
});

test("Console shows the values as written: numbers, booleans and dates, not the form's strings", { skip }, async () => {
  const d = createStudioDispatcher(ds);
  const ins = await d({ procedure: "insert", table: "Book", rows: [{ title: "Typed", pages: "12", published: "true" }] });
  assert.equal(ins.ok, true, ins.error?.message);
  const text = ins.queries.map((q) => q.sql).find((q) => q.includes("insertOne"));
  assert.match(text, /pages: 12\b/);
  assert.match(text, /published: true\b/);
  const id = ins.result.rows[0]._id;
  const up = await d({ procedure: "update", table: "Book", updates: [{ row: { _id: id }, changes: { pages: "13", created: "2024-05-06T07:08:09.000Z" } }] });
  assert.equal(up.ok, true, up.error?.message);
  const set = up.queries.map((q) => q.sql).find((q) => q.includes("$set"));
  assert.match(set, /\$set: \{ pages: 13, created: ISODate\("2024-05-06T07:08:09.000Z"\) \}/);
  await call({ procedure: "delete", table: "Book", rows: [{ _id: id }] });
});

test("shell parser: literals, helpers and errors (no server needed)", () => {
  const bson = { objectId: (h) => ({ oid: h }), decimal: (s) => ({ dec: s }), long: (s) => ({ long: s }) };
  const [c] = parseShell(`db.x.find({ a: 'q"', "b c": [1, -2.5e1, true, null,], d: ObjectId("6b01f0aacabf4f74c55b03aa"), e: ISODate("2024-01-02T00:00:00Z"), r: /a\\/b/i, n: NumberLong("9") })`, bson);
  assert.equal(c.collection, "x");
  const a = c.args[0];
  assert.equal(a.a, 'q"');
  assert.deepEqual(a["b c"], [1, -25, true, null]);
  assert.deepEqual(a.d, { oid: "6b01f0aacabf4f74c55b03aa" });
  assert.equal(a.e.toISOString(), "2024-01-02T00:00:00.000Z");
  assert.equal(a.r.source, "a\\/b");
  assert.deepEqual(a.n, { long: "9" });
  assert.equal(parseShell("db.a.find()\ndb.b.find()", bson).length, 2);
  const proto = parseShell('db.x.find({ "__proto__": { polluted: 1 } })', bson)[0].args[0];
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  assert.equal(({}).polluted, undefined);
  assert.throws(() => parseShell("db.x.find({ a: process.env })", bson), /Unknown value "process"/);
  assert.throws(() => parseShell("db.x.find({ a: 'x })", bson), /Unterminated string/);
});

test("a new document never overwrites the one that has its _id", { skip }, async () => {
  const { rows: [made] } = await call({ procedure: "insert", table: "Book", rows: [{ title: "first" }] });
  const _id = String(made._id);
  try {
    const refused = async (rows) => { const r = await createStudioDispatcher(ds)({ procedure: "insert", table: "Book", rows }); assert.equal(r.ok, false); assert.equal(r.error.name, "RowExists"); assert.ok(r.error.message.endsWith(`_id ${_id}`), r.error.message); };
    await refused([{ title: "not saved" }, { _id, title: "second" }]);
    assert.equal((await q({ filter: g([f("title", "in", ["not saved", "second"])]) })).rows.length, 0);
    const { rows: [now] } = await call({ procedure: "insert", table: "Book", rows: [{ _id, title: "second" }], existing: "update" });
    assert.deepEqual([String(now._id), now.title], [_id, "second"]);
    const loaded = JSON.parse(JSON.stringify(now, jsonReplacer));
    await call({ procedure: "update", table: "Book", updates: [{ row: { _id }, changes: { title: "theirs" } }] });
    const kept = await createStudioDispatcher(ds)({ procedure: "delete", table: "Book", rows: [loaded], asLoaded: true });
    assert.deepEqual([kept.ok, kept.error?.name], [false, "EditConflict"]);
    assert.match(kept.error.message, /\(title/);
  } finally {
    await call({ procedure: "delete", table: "Book", rows: [{ _id }] });
  }
});

test("a save of several documents is stored as a whole or not at all", { skip }, async () => {
  const { Long, Int32, Double, Decimal128, Binary, ObjectId } = require("mongodb");
  let after = async () => {}; // runs once a document is stored, like a listener of the application
  const Part = new EntitySchema({
    name: "Part",
    tableName: "studio_part",
    columns: { _id: { type: "string", objectId: true, primary: true }, code: { type: String }, n: { type: Number, nullable: true } },
  });
  const own = await new DataSource({ type: "mongodb", url: URL, entities: [Part] }).initialize();
  try {
    own.subscribers.push({ listenTo: () => "Part", afterInsert: (e) => after(e.entity), afterUpdate: (e) => after(e.entity) });
    const repo = own.getMongoRepository(Part);
    const coll = own.mongoManager.queryRunner ?? own.driver.queryRunner;
    const raw = coll.databaseConnection.db(own.driver.database).collection("studio_part");
    await raw.deleteMany({});
    await raw.createIndex({ code: 1 }, { unique: true });
    const run = createStudioDispatcher(own);
    const exact = async () => JSON.stringify(await raw.find({}, { promoteValues: false, promoteLongs: false, bsonRegExp: true, sort: { code: 1 } }).toArray(), (k, v) => (typeof v === "bigint" ? String(v) : v));
    await raw.insertOne({ code: "taken", big: Long.fromString("9007199254740993"), int: new Int32(1), dbl: new Double(1), dec: new Decimal128("1.10"), bin: new Binary(Buffer.from([1, 2])), re: /a/i, at: new Date(5), deep: { l: [Long.fromNumber(2), null, "x"] } });
    await raw.insertOne({ code: "b", n: new Int32(1) });
    const before = await exact();
    const insert = (codes) => run({ procedure: "insert", table: "Part", rows: codes.map((code) => ({ code, n: 5 })) });
    const failed = await insert(["x", "y", "taken", "z"]);
    assert.deepEqual(failed.error.at, { in: "rows", index: 2 }, "which row it is about");
    assert.match(failed.error.message, /duplicate key/);
    assert.doesNotMatch(failed.error.message, /could not be put back/);
    assert.equal(await exact(), before, "nothing of the insert is left");

    const rows = (await run({ procedure: "query", table: "Part", pageIndex: 0, pageSize: 10, sortOrder: [{ column: "code", direction: "desc" }] })).result.rows;
    const edits = (codes) => rows.map((r, i) => ({ row: { _id: r._id }, changes: { code: codes[i], n: 9 }, original: { code: r.code, n: r.n } }));
    assert.match((await run({ procedure: "update", table: "Part", updates: edits(["free", "free"]) })).error.message, /duplicate key/);
    assert.equal(await exact(), before, "every value is back, with its type");

    // stored, and then the application's listener throws
    after = async () => { throw new Error("listener"); };
    assert.equal((await insert(["x"])).error.message, "listener");
    assert.equal((await run({ procedure: "update", table: "Part", updates: edits(["p", "q"]) })).error.message, "listener");
    assert.equal(await exact(), before);

    // what someone else changes in the meantime is not overwritten
    let n = 0;
    after = async () => { if (++n === 2) await raw.updateOne({ code: "p" }, { $set: { theirs: 1 } }).then(() => { throw new Error("listener"); }); };
    const partly = await run({ procedure: "update", table: "Part", updates: edits(["p", "q"]) });
    assert.match(partly.error.message, /^listener\. One document of this save may be stored already and could not be put back: _id/);
    assert.deepEqual((await raw.find({}, { sort: { code: 1 } }).toArray()).map((d) => [d.code, d.theirs]), [["b", undefined], ["p", 1]]);

    after = async () => {};
    // new documents, edits and deletions in one request
    const three = await exact();
    const p = (await run({ procedure: "query", table: "Part", pageIndex: 0, pageSize: 10, search: "p" })).result.rows.find((r) => r.code === "p");
    const save = (what) => run({ procedure: "save", table: "Part", ...what });
    const change = (code, original) => [{ row: { _id: p._id }, changes: { code }, original }];
    assert.match((await save({ rows: [{ code: "new" }], updates: change("b") })).error.message, /duplicate key/);
    assert.equal((await save({ rows: [{ code: "new" }], updates: change("q", { code: "older" }) })).error.name, "EditConflict");
    assert.match((await save({ rows: [{ code: "new" }], updates: change("q"), deletes: [{ ...p, code: "older" }], asLoaded: true })).error.message, /^Not deleted/);
    assert.equal(await exact(), three, "nothing is saved");
    const b = await raw.findOne({ code: "b" });
    const all = (await save({ rows: [{ code: "new" }], updates: change("q"), deletes: [{ _id: String(b._id) }] })).result;
    assert.deepEqual([all.inserted[0].code, all.updated[0].code, all.affected], ["new", "q", 1]);
    assert.deepEqual((await raw.find({}, { sort: { code: 1 } }).toArray()).map((d) => d.code), ["new", "q"]);

    const ok = await insert(["k1", "k2"]);
    assert.deepEqual(ok.result.rows.map((r) => r.code), ["k1", "k2"]);
    assert.ok(ObjectId.isValid(ok.result.rows[0]._id));
    await raw.drop();
  } finally {
    await own.destroy();
  }
});

test("!= leaves out documents without a value, as on the SQL databases", { skip }, async () => {
  const { rows: made } = await call({ procedure: "insert", table: "Book", rows: [{ title: "no pages", pages: null }] });
  // createDate fills it in: take it out, as in a document written by something else
  await ds.mongoManager.mongoQueryRunner.databaseConnection.db().collection("book").updateOne({ title: "no pages" }, { $unset: { created: "" } });
  try {
    const titles = async (column, value) => (await q({ pageSize: 200, filter: g([f(column, "!=", value)]) })).rows.map((r) => r.title);
    assert.ok(!(await titles("pages", 10)).includes("no pages"));
    const total = (await q({ filter: g([f("pages", "is not null", null)]) })).filteredRowCount;
    assert.equal((await titles("pages", 10)).length, total - 1);
    // a full timestamp and a whole day agree about them
    assert.ok(!(await titles("created", "2000-01-01T00:00:00Z")).includes("no pages"));
    assert.ok(!(await titles("created", "2000-01-01")).includes("no pages"));
  } finally {
    await call({ procedure: "delete", table: "Book", rows: made.map((r) => ({ _id: r._id })) });
  }
});

test("typed values inside JSON fields keep their types: edited, copied and typed in", { skip }, async () => {
  const { ObjectId, Long, Decimal128, Binary, BSON: { UUID } } = require("mongodb");
  const books = ds.mongoManager.getMongoRepository(Book);
  const id = new ObjectId();
  const author = new ObjectId();
  const uuid = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  const meta = { author, at: new Date("2024-05-06T07:08:09.123Z"), big: Long.fromString("9007199254740993"), price: Decimal128.fromString("1.10"), uuid: new UUID(uuid), bytes: new Binary(Buffer.from([1, 2])), re: /^a/i, n: 1, list: [{ x: author }] };
  await books.insertOne({ _id: id, title: "typed", pages: Decimal128.fromString("12.30"), meta, tags: [author, "text"], created: new Date(), updated: new Date() });
  // as stored, read without this test's own entity in between
  const stored = async (_id) => {
    const [d] = await ds.mongoManager.aggregate(Book, [{ $match: { _id } }, { $project: { meta: { $map: { input: { $objectToArray: "$meta" }, in: ["$$this.k", { $type: "$$this.v" }] } }, tag: { $type: { $arrayElemAt: ["$tags", 0] } }, inner: { $type: { $arrayElemAt: ["$meta.list.x", 0] } }, pages: { $type: "$pages" } } }]).toArray();
    return { ...Object.fromEntries(d.meta), tag: d.tag, inner: d.inner, pages: d.pages };
  };
  const types = { author: "objectId", at: "date", big: "long", price: "decimal", uuid: "binData", bytes: "binData", re: "regex", n: "int", list: "array", tag: "objectId", inner: "objectId", pages: "decimal" };
  assert.deepEqual(await stored(id), types);
  const wire = async (_id) => JSON.parse(JSON.stringify((await q({ filter: g([f("_id", "=", String(_id))]) })).rows[0]));
  const added = [];
  try {
    const row = await wire(id);
    assert.deepEqual(row.meta.author, { $oid: String(author) });
    assert.deepEqual(row.meta.at, { $date: "2024-05-06T07:08:09.123Z" });
    assert.deepEqual([row.meta.big, row.meta.price, row.meta.uuid, row.meta.n], [{ $numberLong: "9007199254740993" }, { $numberDecimal: "1.10" }, { $uuid: uuid }, 1]);
    assert.equal(row.pages, "12.30");

    // one value in the document edited, as text from the editor and as an object
    for (const meta2 of [JSON.stringify({ ...row.meta, n: 2 }), { ...row.meta, n: 3 }]) {
      await call({ procedure: "update", table: "Book", updates: [{ row, changes: { meta: meta2, tags: JSON.stringify(row.tags) } }] });
      assert.deepEqual(await stored(id), types);
    }
    assert.deepEqual((await wire(id)).meta, { ...row.meta, n: 3 }, "and their values");

    // a number field keeps its Decimal128, and is found by it
    await call({ procedure: "update", table: "Book", updates: [{ row, changes: { pages: "45.60" } }] });
    assert.equal((await stored(id)).pages, "decimal");
    assert.equal((await wire(id)).pages, "45.60");
    assert.equal((await q({ filter: g([f("title", "=", "typed"), f("pages", "=", "45.6")]) })).filteredRowCount, 1);
    assert.equal((await q({ filter: g([f("title", "=", "typed"), f("pages", "!=", "45.6")]) })).filteredRowCount, 0);

    // binary fields: as sent, and as the text an exported file holds
    const doc = { $binary: "AQI=", subType: 5 };
    for (const cover of [doc, JSON.stringify(doc)]) {
      await call({ procedure: "update", table: "Book", updates: [{ row, changes: { cover } }] });
      assert.deepEqual((await wire(id)).cover, doc);
    }

    // the copy too; a whole number past 2^53 is exact
    const copy = await call({ procedure: "insert", table: "Book", rows: [{ title: "copy", pages: "9007199254740993", meta: row.meta, tags: row.tags }] });
    added.push(copy.rows[0]._id);
    assert.deepEqual(await stored(copy.rows[0]._id), { ...types, pages: "long" });
    assert.equal((await wire(copy.rows[0]._id)).pages, "9007199254740993");

    for (const [bad, message] of [['{"a":{"$oid":"nope"}}', /24|12 byte|hex/i], ['{"a":{"$date":"nope"}}', /not a date/]]) {
      await assert.rejects(call({ procedure: "update", table: "Book", updates: [{ row, changes: { meta: bad } }] }), message);
    }
  } finally {
    await books.deleteMany({ _id: { $in: [id, ...added] } });
  }
});

test("table-structure lists the collection's indexes", { skip }, async () => {
  const coll = ds.mongoManager.mongoQueryRunner.databaseConnection.db().collection("book");
  await coll.createIndex({ title: 1, pages: -1 }, { name: "title_pages" });
  await coll.createIndex({ title: "text" }, { name: "title_text" });
  await coll.createIndex({ pages: 1 }, { name: "pages_unique_big", unique: true, partialFilterExpression: { pages: { $gt: 1000 } } });
  try {
    const s = await call({ procedure: "table-structure", table: "Book" });
    assert.deepEqual(s.primaryKey, ["_id"]);
    assert.ok(!s.indexes.some((i) => i.name === "_id_"), "the _id index is the primary key");
    const byName = Object.fromEntries(s.indexes.map((i) => [i.name, i]));
    assert.deepEqual(byName.title_pages.columns, ["title", "pages (-1)"]);
    assert.equal(byName.title_text.kind, "fulltext");
    assert.equal(byName.pages_unique_big.unique, true);
    assert.match(byName.pages_unique_big.where, /\$gt/);
  } finally {
    await coll.dropIndex("title_pages");
    await coll.dropIndex("title_text");
    await coll.dropIndex("pages_unique_big");
  }
});

test("column-stats aggregates a field under the filter", { skip }, async () => {
  const pages = await call({ procedure: "column-stats", table: "Book", column: "pages" });
  assert.deepEqual([pages.rows, pages.nulls, pages.distinct, pages.min, pages.max, pages.top.length], [30, 0, 30, 0, 290, 10]);
  const kind = await call({ procedure: "column-stats", table: "Book", column: "kind", filter: { kind: "FilterGroup", id: "root", after: "and", filters: [f("published", "=", true)] } });
  assert.equal(kind.rows, 15);
  assert.deepEqual(kind.top.map((t) => t.value).sort(), ["manual", "novel"]);
  assert.equal(kind.top.reduce((n, t) => n + t.count, 0), 15);
  const city = await call({ procedure: "column-stats", table: "Book", column: "publisher.city" });
  assert.deepEqual(city.top.map((t) => [t.value, t.count]), [["Lima", 15], ["Oslo", 15]]);
  const meta = await call({ procedure: "column-stats", table: "Book", column: "meta" });
  assert.deepEqual([meta.nulls, meta.distinct, meta.top], [29, null, []]);

  // the distinct values take too long: what one pass gives
  const { MongoStudioAdapter } = require("../dist/mongo");
  const adapter = new MongoStudioAdapter(ds);
  const collection = adapter.collection;
  let slow = 1;
  adapter.collection = function (m) {
    const real = collection.call(this, m);
    const late = { toArray: () => Promise.reject(Object.assign(new Error("operation exceeded time limit"), { code: 50 })) };
    return { aggregate: (...args) => (slow-- > 0 ? late : real.aggregate(...args)) };
  };
  const stats = () => adapter.columnStats({ table: "Book", column: "pages" });
  assert.deepEqual(await stats(), { rows: 30, nulls: 0, distinct: null, min: 0, max: 290, top: [], partial: true });
  slow = 2;
  await assert.rejects(stats(), /^StudioError: Reading this column took longer than 5s/);
});

test("\"is one of\" takes whole days", { skip }, async () => {
  const query = (operator, value) => call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 100, filter: { kind: "FilterGroup", id: "root", after: "and", filters: [f("created", operator, value)] } });
  assert.equal((await query("in", "today, yesterday")).filteredRowCount + (await query("not in", "today, yesterday")).filteredRowCount, 30);
  assert.ok((await query("in", "today, yesterday")).filteredRowCount > 0);
  assert.equal((await query("in", "2001-02-03")).filteredRowCount, 0);
  const one = (await query("in", "today, yesterday")).rows[0].created;
  assert.ok((await query("in", ["2001-02-03", one])).filteredRowCount > 0, "a day and a moment");
});

test("a column's transformer is left out, as TypeORM does on MongoDB", { skip }, async () => {
  const own = await new DataSource({ type: "mongodb", url: URL, entities: [new EntitySchema({
    name: "Switch", tableName: "studio_switch",
    columns: { _id: { type: String, objectId: true, primary: true, generated: true }, on: { type: Boolean, transformer: { to: (v) => (v ? "Y" : "N"), from: (v) => v === "Y" } } },
  })] }).initialize();
  const repo = own.getMongoRepository("Switch");
  const run = async (req) => {
    const r = await createStudioDispatcher(own)({ table: "Switch", ...req });
    if (!r.ok) throw new Error(r.error.message);
    return r.result;
  };
  try {
    await repo.deleteMany({});
    await repo.save({ on: true });
    const page = (value) => run({ procedure: "query", pageIndex: 0, pageSize: 5, filter: value === undefined ? undefined : g([f("on", "=", value)]) });
    const [row] = (await page()).rows;
    assert.equal(row.on, true, "what the application stored and reads");
    assert.equal((await page("true")).rows.length, 1);
    assert.deepEqual((await run({ procedure: "column-stats", column: "on" })).top, [{ value: true, count: 1 }]);
    await run({ procedure: "update", updates: [{ row, changes: { on: "false" }, original: { on: true } }] });
    assert.equal((await repo.find())[0].on, false);
  } finally {
    await repo.deleteMany({});
    await own.destroy();
  }
});

test("documents are read alike whatever the application has its driver make of numbers and buffers", { skip }, async () => {
  const { Int32, Double, Binary } = require("mongodb");
  const own = await new DataSource({ type: "mongodb", url: URL, promoteValues: false, promoteBuffers: true, entities: [new EntitySchema({
    name: "Wrapped", tableName: "studio_wrapped",
    columns: { _id: { type: "string", objectId: true, primary: true, generated: true }, n: { type: Number }, ok: { type: Boolean }, more: { type: "json" } },
  })] }).initialize();
  const raw = own.driver.queryRunner.databaseConnection.db(own.driver.database).collection("studio_wrapped");
  const run = async (req) => {
    const r = await createStudioDispatcher(own)({ table: "Wrapped", ...req });
    if (!r.ok) throw new Error(r.error.message);
    return JSON.parse(JSON.stringify(r.result, jsonReplacer));
  };
  try {
    await raw.deleteMany({});
    await raw.insertMany([1, 2, 3].map((n) => ({ n: new Int32(n), ok: true, more: { bin: new Binary(Buffer.from([1, 2])), x: new Double(1.5) } })));
    const page = await run({ procedure: "query", pageIndex: 0, pageSize: 2, sortOrder: [{ column: "n", direction: "asc" }], filter: g([f("n", ">", "1")]) });
    assert.equal(page.filteredRowCount, 2);
    assert.deepEqual(page.rows.map((r) => [r.n, r.ok, r.more]), [2, 3].map((n) => [n, true, { bin: { $binary: { base64: "AQI=", subType: "00" } }, x: 1.5 }]));
    const [row] = page.rows;
    await run({ procedure: "update", updates: [{ row, changes: { n: 5 }, original: { n: 2 } }] });
    assert.deepEqual((await run({ procedure: "raw", sql: 'db.studio_wrapped.find({ n: 5 }, { _id: 0, n: 1 })' })).rows, [{ n: 5 }]);
    const stats = await run({ procedure: "column-stats", column: "n" });
    assert.deepEqual([stats.min, stats.max], [1, 5]);
  } finally {
    await raw.deleteMany({});
    await own.destroy();
  }
});

test("a document that fails the collection's validation: the rules are named", { skip }, async () => {
  const own = await new DataSource({ type: "mongodb", url: URL, entities: [new EntitySchema({
    name: "Ruled", tableName: "studio_ruled",
    columns: { _id: { type: "objectId", objectId: true, primary: true }, title: { type: String, nullable: true }, pages: { type: Number, nullable: true }, size: { type: String, nullable: true }, more: { type: "json", nullable: true } },
  })] }).initialize();
  const db = own.driver.queryRunner.databaseConnection.db(own.driver.database);
  const run = async (req) => createStudioDispatcher(own)({ table: "Ruled", ...req });
  const validator = { $jsonSchema: { bsonType: "object", description: "a book", required: ["title"], properties: {
    title: { bsonType: "string", minLength: 3 },
    pages: { maximum: 10, description: "at most ten pages" },
    more: { bsonType: "object", description: "the rest", required: ["z"], additionalProperties: false, properties: { z: { bsonType: "string" }, list: { items: { bsonType: "string" } } } },
  } } };
  try {
    await db.collection("studio_ruled").drop().catch(() => {});
    await db.createCollection("studio_ruled", { validator });
    const added = await run({ procedure: "insert", rows: [{ title: "Good" }] });
    assert.ok(added.ok, added.error?.message);
    const { _id } = added.result.rows[0];
    const refused = async (changes) => {
      const r = await run({ procedure: "update", updates: [{ row: { _id: String(_id) }, changes, original: { title: "Good" } }] });
      assert.equal(r.ok, false);
      return r.error.message;
    };
    assert.equal(await refused({ title: "ab" }), "Document failed validation: title: minLength 3");
    const several = await refused({ title: "ab", pages: "11", more: '{"list":["a",1],"q":1}' });
    assert.match(several, /^Document failed validation: /);
    assert.deepEqual(several.slice(28).split("; ").sort(), ["more.list[1]: bsonType \"string\"", "more.q isn't one of the fields allowed", "more.z is missing", "pages: at most ten pages", "title: minLength 3"]);
    assert.match((await run({ procedure: "raw", sql: "db.studio_ruled.insertOne({ pages: 1 })" })).error.message, /^Document failed validation: title is missing$/);
    await db.command({ collMod: "studio_ruled", validator: { $and: [{ pages: { $gt: 3 } }] } });
    assert.equal(await refused({ pages: "2" }), 'Document failed validation: {"pages":{"$gt":3}}');
  } finally {
    await db.collection("studio_ruled").drop().catch(() => {});
    await own.destroy();
  }
});

test("table-structure: the fields of a text index, when a TTL index removes documents, and a view", { skip }, async () => {
  const columns = { _id: { type: "objectId", objectId: true, primary: true }, title: { type: String, nullable: true } };
  const own = await new DataSource({ type: "mongodb", url: URL, entities: [new EntitySchema({ name: "Indexed", tableName: "studio_indexed", columns }), new EntitySchema({ name: "Viewed", tableName: "studio_viewed", columns })] }).initialize();
  const db = own.driver.queryRunner.databaseConnection.db(own.driver.database);
  const structure = async (table) => (await createStudioDispatcher(own)({ procedure: "table-structure", table })).result;
  try {
    for (const name of ["studio_viewed", "studio_indexed"]) await db.collection(name).drop().catch(() => {});
    await db.createCollection("studio_indexed");
    await db.collection("studio_indexed").createIndex({ kind: 1, title: "text", body: "text" }, { name: "words" });
    await db.collection("studio_indexed").createIndex({ at: 1 }, { name: "old", expireAfterSeconds: 7200 });
    await db.createCollection("studio_viewed", { viewOn: "studio_indexed", pipeline: [] });
    const [old, words] = (await structure("Indexed")).indexes;
    assert.deepEqual(old, { name: "old", columns: ["at"], unique: false, expireAfterSeconds: 7200 });
    assert.deepEqual([words.columns[0], ...words.columns.slice(1).sort()], ["kind", "body (text)", "title (text)"]);
    const view = await structure("Viewed");
    assert.deepEqual([view.indexes, view.note], [[], "A view has no indexes or constraints of its own."]);
  } finally {
    for (const name of ["studio_viewed", "studio_indexed"]) await db.collection(name).drop().catch(() => {});
    await own.destroy();
  }
});

test("large collections: a page without its count, a count that takes long, an export and a find that don't hold everything", { skip }, async () => {
  const { MongoStudioAdapter } = require("../dist/mongo");
  const { Budget } = require("../dist/raw-result");
  const page = (more) => call({ procedure: "query", table: "Book", pageIndex: 0, pageSize: 5, ...more });
  assert.equal((await call({ procedure: "introspect" })).capabilities.lateCount, true);
  assert.deepEqual([(await page({ count: false })).filteredRowCount, (await page({ countWithin: 5000 })).filteredRowCount], [-1, 30]);
  const only = await page({ rows: false });
  assert.deepEqual([only.rows, only.filteredRowCount], [[], 30]);

  const adapter = new MongoStudioAdapter(ds);
  const { collection } = adapter;
  adapter.collection = function (m) {
    const real = collection.call(this, m);
    const late = (_filter, options) => Promise.reject(Object.assign(new Error("operation exceeded time limit"), { code: 50, options }));
    return new Proxy(real, { get: (c, k) => (k === "countDocuments" ? late : typeof c[k] === "function" ? c[k].bind(c) : c[k]) });
  };
  const late = await adapter.query({ table: "Book", pageIndex: 0, pageSize: 5, countWithin: 100 });
  assert.deepEqual([late.rows.length, late.filteredRowCount, late.counting], [5, -1, true]);
  await assert.rejects(adapter.query({ table: "Book", pageIndex: 0, pageSize: 5 }), "without countWithin it is an error");

  const { max } = Budget;
  const coll = ds.mongoManager.mongoQueryRunner.databaseConnection.db().collection("studio_many_docs");
  try {
    await coll.insertMany(Array.from({ length: 1005 }, (_, i) => ({ i })));
    const all = await call({ procedure: "raw", sql: "db.studio_many_docs.find()" });
    assert.deepEqual([all.rows.length, all.rowCount], [1000, 1000]);
    assert.match(all.note, /more than 1,000 documents/);
    const limited = await call({ procedure: "raw", sql: "db.studio_many_docs.find().limit(1005)" });
    assert.deepEqual([limited.rows.length, limited.note], [1005, undefined]);
    Budget.max = 2000;
    const cut = await call({ procedure: "raw", sql: "db.studio_many_docs.find().limit(1005)" });
    assert.ok(cut.rows.length > 5 && cut.rows.length < 200 && /too much memory/.test(cut.note), `${cut.rows.length} ${cut.note}`);
    const part = await call({ procedure: "export", table: "Book" });
    assert.ok(part.rows.length > 0 && part.rows.length < 30, `${part.rows.length} rows`);
    assert.deepEqual([part.total, part.truncated], [30, true]);
  } finally {
    Budget.max = max;
    await coll.drop().catch(() => {});
  }
});
