# Simulation

A small project for trying the Studio UI by hand, on SQLite (no setup) or on
PostgreSQL or MySQL (below). The data is generated
from a fixed seed, so every run gives the same rows. It is not published to npm.

```bash
pnpm build               # build Studio first
pnpm seed:simulation     # creates simulation/simulation.sqlite (run again to reset)
pnpm studio:simulation   # opens http://127.0.0.1:5556
```

Set `SIMULATION_DB` to use a different database file.

## On PostgreSQL or MySQL

The same tables and rows also run on a real server, to see how Studio handles
each database's types (`uuid`, `timestamp`, native enums, `bigint` returned as
text…). `npm run db:up` starts both servers in Docker (see
[docker-compose.yml](../docker-compose.yml)), each with a `simulation` database
kept apart from the `studio` database the tests drop and recreate.

```bash
pnpm build
npm run db:up                       # PostgreSQL on 127.0.0.1:5433, MySQL on 127.0.0.1:3307
pnpm seed:simulation:postgres       # or seed:simulation:mysql (run again to reset)
pnpm studio:simulation:postgres     # or studio:simulation:mysql, at http://127.0.0.1:5556
npm run db:down                     # stop the servers; the data stays for next time
```

To use a server of your own, set `SIMULATION_PG_URL` (default
`postgres://postgres@127.0.0.1:5433/simulation`) or `SIMULATION_MYSQL_URL`
(default `mysql://studio:studio@127.0.0.1:3307/simulation`). The database must
exist; seeding drops and recreates its tables.

### Schemas (PostgreSQL)

The PostgreSQL simulation has two more schemas, for the **Schema** switch at the
top of the sidebar (defined in [postgres-schemas.ts](postgres-schemas.ts)):

| Schema | Table | Rows | Use it to check |
|---|---|---|---|
| `public` | the tables below | | The default schema, selected on start |
| `billing` | `invoice` | 120 | A relation into another schema (`customer` is in `public`): join `customer.name`, follow it, see the line in the Visualizer. Native enum, `numeric`, `char(3)`, `timestamptz` |
| `billing` | `payment` | 62 | A uuid key; a relation inside the schema |
| `audit` | `event` | 300 | The same table name as `public.event`: each schema must show its own rows. `jsonb`, `inet`, `text[]`, a `bigint` key |
| `audit` | `session` | 40 | Nullable `timestamptz` |

Identifiers are quoted differently: `"order"` on PostgreSQL and SQLite,
`` `order` `` on MySQL.

## What each table is for

| Table | Rows | Use it to check |
|---|---|---|
| `country` | 8 | A text primary key (`code`); a NULL `region` |
| `address` | 30 | The middle of the join chain |
| `customer` | 60 | Many column types (uuid, enum, decimal, date, JSON, long and multi-line text). A self-reference (`referredBy` / `referrals`). Joined columns three deep: `address.country.name` |
| `product` | 25 (22 shown) | A column transformer (`price` is stored in cents). Soft deletes: 3 rows have `deletedAt` set, and the grid hides them, as TypeORM's `find` does, until you click **soft-deleted hidden** below it |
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
