# Performance benchmarks

These scripts measure Studio on a large database: 1,000 orgs, 100,000 accounts and
1,000,000 posts (`org ← account ← post`), on Postgres and SQLite.

```bash
npm run build
BENCH_DB=postgres node bench/seed.js      # or BENCH_DB=sqlite (writes bench/bench.sqlite)
BENCH_DB=postgres node bench/run.js       # server: each operation, 1 warm-up + 7 runs
BENCH_DB=postgres node dist/cli.js -d bench/data-source.js -p 5556 --no-token &
node bench/load.js                        # HTTP: 1, 8 and 32 clients for 10 s per scenario
node bench/ui.js                          # browser: grid timings (needs Playwright)
```

`PG_URL` selects the Postgres database (default `postgres://postgres@127.0.0.1:5433/bench`).
`ONLY=<regex>` runs a subset of `run.js`.

## Results (2026-12)

These were measured on a 4-core cloud VM with 15 GiB RAM, running Postgres 16, better-sqlite3 12, Node 22 and TypeORM 1.1.
Times are medians in ms. Numbers move by roughly ±20 % between runs.

### Server operations (1M posts)

| operation | Postgres before | Postgres after | SQLite before | SQLite after |
|---|--:|--:|--:|--:|
| page 1, 25 rows (with count) | 26 | 22 | 21 | 20 |
| deep page, offset 500k | 68 | 28 | 39 | 34 |
| page with 1 joined column | 24 | 19 | **368** | **18** |
| page with 3 joined columns, 2 relations deep | 27 | 17 | **554** | **17** |
| sort by a joined column | 216 | 159 | 755 | 403 |
| filter title contains | 392 | 240 | 329 | 209 |
| full-table search | 704 | 385 | 590 | 390 |
| export 100k rows | 1,277 | **291** | 671 | **186** |
| export 100k rows + 2 joined columns | **10,910** | **941** | **8,530** | **273** |

### HTTP API (Postgres, 1M posts)

| request | 1 client | 8 clients | 32 clients |
|---|--:|--:|--:|
| page with count | 36 req/s, p50 27 ms | 74 req/s | 83 req/s, p99 0.5 s |
| next page, total reused (`count: false`) | **489 req/s, p50 1.9 ms** | **1,608 req/s** | 1,605 req/s, p99 34 ms |
| next page + 2 joins, total reused | 56 req/s | 210 req/s | 257 req/s |

There were no errors at any level.

### Browser (Postgres, 1M posts)

| action | before | after |
|---|--:|--:|
| next page, 500 rows | 280 | 214 |
| infinite scroll: append at 2,000 rows loaded | 740 | 184 |
| infinite scroll: append at 3,000 rows loaded | 1,728 | 349 |
| infinite scroll: append at ~4,750 rows loaded | 1,761 | 336 |

## What was fixed

1. **The row count joined tables it didn't need.** A `LEFT JOIN` on a to-one relation never
   changes the count, but SQLite (and MySQL) still ran it for all 1M rows: 368 ms instead of
   18 ms. The count now joins only what its filter or search uses.
2. **Joined columns were joined before paging.** The database joined every skipped row too,
   up to 1 s at offset 500k. Studio now picks the page in a subquery and joins only those rows.
3. **Exports counted every 1,000-row page and paged by offset**, which gets slower with every
   page. Exports now count once and, in the default order, continue after the last key read
   (`id > last`): 10.9 s → 0.9 s for 100k rows with joins.
4. **Paging recounted all matching rows each time.** The count is over 90 % of a page's cost
   (28 ms against 1.7 ms). The grid now reuses the total while you page, resize the page,
   scroll for more or re-sort, and counts again on refresh, edits, filters and search.
   The API takes `count: false` for this.
5. **Infinite scroll rebuilt the whole grid on every append.** It now adds only the new rows.
6. **The grid forced a full layout** by reading a width after every render, for a note that
   is hidden whenever there are rows.
7. **Correctness:** sorting by a column with repeated values (such as `author.name`) now adds the
   primary key as a tie-breaker, so pages never repeat or skip rows.

## Known limits and recommendations

- **Text search and `contains` scan every row**, which takes about 0.2–0.75 s on 1M rows. Studio
  stops a search after 5 s. On Postgres, an expression index such as
  `CREATE INDEX ON post USING gin (LOWER(title) gin_trgm_ops)` (extension `pg_trgm`) matches
  the `LOWER(column) LIKE` Studio sends for text columns. Studio never creates indexes itself.
- **Sorting or filtering by a joined column, or by an unindexed column,** sorts or scans the
  whole table: 0.15–0.4 s here. Index the foreign keys (TypeORM doesn't index `ManyToOne`
  columns on Postgres) and the columns people sort by.
- **Large pages are bound by the browser**: about 200 ms to lay out 500 rows × 10 columns. Infinite
  scroll keeps every loaded row in the DOM, about 125k nodes at 5,000 rows. Drawing only the visible
  rows (virtualization) would remove both limits. It isn't done yet.
- **Deep offsets with a custom sort** still use `OFFSET` in the grid and in exports. In the default
  order, exports page by key.
