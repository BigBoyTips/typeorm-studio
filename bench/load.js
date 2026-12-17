// HTTP load test: CONCURRENCY clients send the same request back-to-back for SECONDS each scenario.
// Start Studio first: BENCH_DB=postgres node dist/cli.js -d bench/data-source.js -p 5556 --no-token
const BASE = process.env.BASE || "http://127.0.0.1:5556";
const SECONDS = Number(process.env.SECONDS || 10);
const LEVELS = (process.env.CONCURRENCY || "1,8,32").split(",").map(Number);
const f = (column, operator, value) => ({ kind: "ColumnFilter", id: column, column, operator, value, after: "and" });
const SCENARIOS = [
  ["page 1, 25 rows", { procedure: "query", table: "Post", pageIndex: 0, pageSize: 25 }],
  ["page 1, 25 rows + 2 joins", { procedure: "query", table: "Post", pageIndex: 0, pageSize: 25, joins: ["author.name", "author.org.name"] }],
  ["page 1, 500 rows", { procedure: "query", table: "Post", pageIndex: 0, pageSize: 500 }],
  ["random page (offset ≤ 1M)", () => ({ procedure: "query", table: "Post", pageIndex: Math.floor(Math.random() * 40000), pageSize: 25 })],
  ["next page, total reused (count: false)", () => ({ procedure: "query", table: "Post", pageIndex: Math.floor(Math.random() * 400), pageSize: 25, count: false })],
  ["next page + 2 joins, total reused", () => ({ procedure: "query", table: "Post", pageIndex: Math.floor(Math.random() * 400), pageSize: 25, joins: ["author.name", "author.org.name"], count: false })],
  ["filter views > 99000", { procedure: "query", table: "Post", pageIndex: 0, pageSize: 25, filter: { kind: "FilterGroup", id: "r", after: "and", filters: [f("views", ">", 99000)] } }],
];
const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((xs.length - 1) * p))];
(async () => {
  console.log(`| scenario | clients | req/s | p50 ms | p95 ms | p99 ms | errors |`);
  console.log(`|---|--:|--:|--:|--:|--:|--:|`);
  for (const [name, req] of SCENARIOS) {
    for (const c of LEVELS) {
      const lat = []; let errors = 0; const end = Date.now() + SECONDS * 1000;
      await Promise.all(Array.from({ length: c }, async () => {
        while (Date.now() < end) {
          const body = JSON.stringify(typeof req === "function" ? req() : req);
          const t = performance.now();
          try {
            const r = await fetch(BASE + "/api", { method: "POST", headers: { "content-type": "application/json" }, body });
            const j = await r.json();
            if (!j.ok) errors++;
          } catch { errors++; }
          lat.push(performance.now() - t);
        }
      }));
      lat.sort((a, b) => a - b);
      console.log(`| ${name} | ${c} | ${(lat.length / SECONDS).toFixed(0)} | ${pct(lat, 0.5).toFixed(1)} | ${pct(lat, 0.95).toFixed(1)} | ${pct(lat, 0.99).toFixed(1)} | ${errors} |`);
    }
  }
})();
