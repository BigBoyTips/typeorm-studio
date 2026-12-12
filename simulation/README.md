# Simulation

A small SQLite project for trying the Studio UI by hand. The data is generated
from a fixed seed, so every run gives the same rows. It is not published to npm.

```bash
pnpm build               # build Studio first
pnpm seed:simulation     # creates simulation/simulation.sqlite (run again to reset)
pnpm studio:simulation   # opens http://127.0.0.1:5556
```

Set `SIMULATION_DB` to use a different database file.

## What each table is for

| Table | Rows | Use it to check |
|---|---|---|
| `country` | 8 | A text primary key (`code`); a NULL `region` |
| `address` | 30 | The middle of the join chain |
| `customer` | 60 | Many column types (uuid, enum, decimal, date, JSON, long and multi-line text). A self-reference (`referredBy` / `referrals`). Joined columns three deep: `address.country.name` |
| `product` | 25 (22 shown) | A column transformer (`price` is stored in cents). Soft deletes: 3 rows have `deletedAt` set, and the grid hides them, as TypeORM's `find` does |
| `order` | 200 | A table named with an SQL keyword. A version column. Nullable dates (`shippedAt`) |
| `order_item` | 481 | A composite primary key made of two foreign keys |
| `event` | 5,000 | Paging, infinite scroll, sorting, search, filters and export |
| `oddity` | 22 | Hard values: empty vs NULL, HTML that must show as text, CSV formulas (exports should prefix `'`), emoji, right-to-left and Khmer text, very long text, integer edges, JSON arrays and strings |

## Things to try

- **Joined columns**: on `customer`, open **Columns → Join related columns**
  and add `address.city` and `address.country.name`. Sort and filter on them.
- **Relations**: follow `referredBy` to another customer, then `referrals`
  back. From `order`, open `items`.
- **Editing**: change `creditLimit`, `birthday` and `preferences` on a
  customer, then save. Check `updatedAt` changes. On `order`, check `version`
  goes up.
- **Composite keys**: edit and delete rows in `order_item`.
- **Escaping**: in `oddity`, the script row must show as text and never run.
  Export to CSV and open it in a spreadsheet: the formula row should be text.
- **Large tables**: on `event`, switch to infinite scroll, sort by
  `durationMs`, filter `level = error`, and export.
- **Soft deletes**: the grid shows 22 products. In the SQL view,
  `SELECT * FROM product WHERE deletedAt IS NOT NULL` shows the other 3.
- **SQL**: `SELECT status, COUNT(*), SUM(total) FROM "order" GROUP BY status`.
