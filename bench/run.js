// Times Studio's operations on the benchmark database: BENCH_DB=postgres|sqlite node bench/run.js
require("reflect-metadata");
const { DataSource } = require("typeorm");
const { createStudioDispatcher } = require("../dist");
const { options } = require("./entities");
const DB = process.env.BENCH_DB || "postgres";
const RUNS = Number(process.env.RUNS || 7);

const f = (column, operator, value) => ({ kind: "ColumnFilter", id: column, column, operator, value, after: "and" });
const g = (...filters) => ({ kind: "FilterGroup", id: "root", after: "and", filters });
const q = (extra) => ({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 25, ...extra });

const SCENARIOS = [
  ["introspect", { procedure: "introspect" }],
  ["sidebar counts (3 tables)", { procedure: "count" }],
  ["page 1, 25 rows (PK order)", q({})],
  ["page 1, 500 rows", q({ pageSize: 500 })],
  ["page 1, 1000 rows (max)", q({ pageSize: 1000 })],
  ["deep page: offset 500k", q({ pageIndex: 20000 })],
  ["sort by views (no index)", q({ sortOrder: [{ column: "views", direction: "desc" }] })],
  ["filter id = (PK)", q({ filter: g(f("id", "=", 777777)) })],
  ["filter views > 99000", q({ filter: g(f("views", ">", 99000)) })],
  ["filter title contains", q({ filter: g(f("title", "contains", "99999")) })],
  ["filter body is null", q({ filter: g(f("body", "is null")) })],
  ["full-table search", q({ search: "post 12345" })],
  ["join author.name", q({ joins: ["author.name"] })],
  ["join 3 cols, 2 hops (author.org.name)", q({ joins: ["author.name", "author.email", "author.org.name"] })],
  ["join + 500 rows", q({ pageSize: 500, joins: ["author.name", "author.org.name"] })],
  ["sort by joined author.name", q({ joins: ["author.name"], sortOrder: [{ column: "author.name", direction: "asc" }] })],
  ["filter joined author.email =", q({ joins: ["author.name"], filter: g(f("author.email", "=", "user4242@example.com")) })],
  ["filter joined author.org.name =", q({ filter: g(f("author.org.name", "=", "Org 7")) })],
  ["search with joined columns", q({ joins: ["author.name"], search: "user 4242" })],
  ["export 100k rows (CSV source)", { procedure: "export", table: "Post", filter: g(f("id", "<=", 100000)) }],
  ["export 100k rows + 2 joins", { procedure: "export", table: "Post", filter: g(f("id", "<=", 100000)), joins: ["author.name", "author.org.name"] }],
];
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY, "i") : null;

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((xs.length - 1) * p))];
(async () => {
  const ds = new DataSource(options(DB));
  await ds.initialize();
  const call = createStudioDispatcher(ds);
  console.log(`# ${DB}, ${RUNS} runs each (after 1 warm-up); times in ms\n`);
  console.log("| operation | median | p95 | min | rows | count |");
  console.log("|---|--:|--:|--:|--:|--:|");
  for (const [name, req] of SCENARIOS) {
    if (ONLY && !ONLY.test(name)) continue;
    const runs = name.startsWith("export") ? Math.min(3, RUNS) : RUNS;
    const times = [];
    let last;
    for (let i = 0; i <= runs; i++) {
      const t = performance.now();
      last = await call(req);
      if (i) times.push(performance.now() - t);
      if (!last.ok) break;
    }
    if (!last.ok) { console.log(`| ${name} | ERROR: ${last.error.message.slice(0, 80)} | | | | |`); continue; }
    times.sort((a, b) => a - b);
    const r = last.result;
    const rows = Array.isArray(r.rows) ? r.rows.length : Array.isArray(r.tables) ? r.tables.length : "";
    const count = r.filteredRowCount ?? r.total ?? (typeof r.Post === "number" ? r.Post : "");
    console.log(`| ${name} | ${pct(times, 0.5).toFixed(1)} | ${pct(times, 0.95).toFixed(1)} | ${times[0].toFixed(1)} | ${rows} | ${count} |`);
  }
  const m = process.memoryUsage();
  console.log(`\nRSS ${(m.rss / 1048576).toFixed(0)} MiB, heap used ${(m.heapUsed / 1048576).toFixed(0)} MiB`);
  await ds.destroy();
})();
