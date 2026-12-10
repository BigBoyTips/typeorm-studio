// Fills the benchmark database. BENCH_DB=postgres|sqlite, POSTS=1000000.
require("reflect-metadata");
const { DataSource } = require("typeorm");
const { options } = require("./entities");
const DB = process.env.BENCH_DB || "postgres";
const ORGS = 1000, ACCOUNTS = Number(process.env.ACCOUNTS || 100_000), POSTS = Number(process.env.POSTS || 1_000_000);
(async () => {
  const ds = new DataSource({ ...options(DB), synchronize: true, dropSchema: true });
  await ds.initialize();
  const t0 = Date.now();
  if (DB === "postgres") {
    await ds.query(`INSERT INTO org (name) SELECT 'Org ' || g FROM generate_series(1, ${ORGS}) g`);
    await ds.query(`INSERT INTO account (name, email, role, "orgId")
      SELECT 'User ' || g, 'user' || g || '@example.com', (ARRAY['admin','editor','reader'])[1 + g % 3], CASE WHEN g % 10 = 0 THEN NULL ELSE 1 + g % ${ORGS} END
      FROM generate_series(1, ${ACCOUNTS}) g`);
    await ds.query(`INSERT INTO post (title, body, views, published, "createdAt", "authorId")
      SELECT 'Post ' || g, CASE WHEN g % 4 = 0 THEN NULL ELSE 'Lorem ipsum dolor sit amet ' || md5(g::text) END, (g::bigint * 7919) % 100000, g % 2 = 0,
             now() - (g || ' seconds')::interval, CASE WHEN g % 50 = 0 THEN NULL ELSE 1 + (g::bigint * 31) % ${ACCOUNTS} END
      FROM generate_series(1, ${POSTS}) g`);
    await ds.query("ANALYZE");
  } else {
    const series = (n) => `WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < ${n})`;
    await ds.query(`${series(ORGS)} INSERT INTO org (name) SELECT 'Org ' || g FROM s`);
    await ds.query(`${series(ACCOUNTS)} INSERT INTO account (name, email, role, orgId)
      SELECT 'User ' || g, 'user' || g || '@example.com', CASE g % 3 WHEN 0 THEN 'admin' WHEN 1 THEN 'editor' ELSE 'reader' END, CASE WHEN g % 10 = 0 THEN NULL ELSE 1 + g % ${ORGS} END FROM s`);
    await ds.query(`${series(POSTS)} INSERT INTO post (title, body, views, published, createdAt, authorId)
      SELECT 'Post ' || g, CASE WHEN g % 4 = 0 THEN NULL ELSE 'Lorem ipsum dolor sit amet ' || hex(randomblob(16)) END, (g * 7919) % 100000, g % 2 = 0,
             datetime('now', '-' || g || ' seconds'), CASE WHEN g % 50 = 0 THEN NULL ELSE 1 + (g * 31) % ${ACCOUNTS} END FROM s`);
    await ds.query("ANALYZE");
  }
  const [{ c }] = await ds.query("SELECT COUNT(*) AS c FROM post");
  console.log(`${DB}: seeded ${ORGS} orgs, ${ACCOUNTS} accounts, ${c} posts in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await ds.destroy();
})().catch((e) => { console.error(e); process.exit(1); });
