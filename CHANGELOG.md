# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[semantic versioning](https://semver.org/).

## [Unreleased]

## [3.1.0] - 2026-12-24

### Changed

- **Node.js 24 or later is required** (it was 20). Node 20 has reached its end
  of life and Node 22 is in maintenance; CI now tests on Node 24 and 26.
- The package is compiled for ES2023 instead of ES2021.

## [3.0.0] - 2026-12-24

### Added

- **Saved queries** in the SQL and Query views: name the editor's query with
  Ctrl/Cmd + S and open it again from the History menu, which now has a search
  box and can remove single entries.
- A **Keyboard shortcuts** list: press `?` outside a text field, or choose it
  in the ••• menu.
- A **cell menu** in the grid (right-click, Shift+F10 or the menu key): filter by
  the cell's value or leave it out, copy it, edit it, set it to NULL, or open
  the referenced row.
- **Indexes and constraints** in the table details (the table view's Table info
  panel and the Visualizer): the primary key, indexes (unique, full-text,
  spatial, partial), unique, check and exclusion constraints, read from the
  database catalog, or a MongoDB collection's indexes. New read-only procedure
  `table-structure`.
- **Find in the Visualizer**: a find box (Ctrl/⌘ + F) that dims the tables
  that don't match by table or column name, and steps through the matches with
  Enter.
- **Export the Visualizer diagram** as SVG or PNG, as laid out on screen and in
  the current theme.
- **Console search**: find operations by SQL, parameters or error text, show
  errors only, download the log as JSON, and open a statement in the SQL view.
- **Row counts in the sidebar**, from catalog estimates that need no table scan
  (exact on SQLite). New read-only procedure `row-estimates`.
- **Column values**: a header button shows a column's nulls, distinct values,
  range and 10 most common values under the current filter, and filters on a
  value when you click it. New read-only procedure `column-stats`.
- **Edit N rows**: set one column to the same value in every selected row,
  with that column's own editor; the edits are staged like any other.
- **Copy as SQL INSERT**: the selected rows as `INSERT` statements, with values
  written as literals of your database's dialect (quoting, booleans, binary,
  dates; `SET IDENTITY_INSERT` around them on SQL Server). New `rows-sql`
  procedure, allowed in read-only mode.
- **Foreign-key picker**: editing a foreign-key cell lists rows of the
  referenced table by key and name, searched as you type. Arrow keys and Enter
  pick one.
- **Command palette** (Ctrl/⌘+K): jump to any table, Studio view, saved view
  or common action from one search box, with the closest name first.
- **Undo the last save**: the "Saved" toast has an **Undo** button (and
  Ctrl/⌘+Z in the grid) that writes back the earlier values of the edited
  cells and deletes the rows that save inserted.
- **Queries view**: median and 95th percentile time per statement (from its
  last 256 calls), columns that sort on the server (`insights` takes `sort`),
  **Errors only**, and **Export CSV**.
- **Export → TypeORM find() code**: the open table's filters, sort order and
  page as a `repository.find()` call to paste into your app.
- **Review staged changes**: a **Review** button beside Save lists new rows and
  each edited cell as old → new, with a revert button for each, and saves or
  discards from there.
- **Generate sample rows**: the arrow beside Insert row creates up to 500 draft
  rows with plausible values for each column, foreign keys pointing at rows
  that exist.
- **Compare two rows**: with two rows selected, **Compare** shows them side by
  side with the differing columns marked, or only those.
- **Paste rows from a spreadsheet as new rows.** Pasting several lines into a
  draft row now fills one draft per line, adding drafts as needed, instead of
  writing the extra lines over the saved rows below. A first line that names the
  grid's columns (as "Copy as TSV" and most spreadsheets give) is read as a
  header, so values go to their columns by name. In drafts, empty cells keep the
  column's default, and with a header the generated key and the managed columns
  are left to the database, so copied rows insert as new ones. Over saved rows,
  lines past the loaded rows are reported instead of dropped silently.
- **Is not one of** (`not in`) filter operator, next to *is one of*. Like
  *does not contain*, it keeps rows where the column is NULL, which SQL's
  `NOT IN` alone would drop. On MongoDB it is `$nin`.
- **Entity and column comments** (`@Entity({ comment })`, `@Column({ comment })`)
  are shown in Table info, in the row panel under the field name, and in the
  column header's and sidebar's tooltips. Commented column names get a dotted
  underline. `introspect` returns `comment` (or `null`) for each table and column.
  The example's `post` table, `post.views` and `user.active` have comments.
- **Relative dates in filters**: on date and datetime columns, `now`, `today`,
  `yesterday` and `tomorrow`, optionally with an offset (`today-7d`, `now-2h`,
  `today+1mo`, `now - 3 weeks`). They are resolved when the query runs, so a
  saved view such as "created in the last 7 days" stays current. This works
  for every procedure that takes a filter, on SQL databases and MongoDB.
- **Copy link to this row**: a button in the row preview copies a link that
  opens the table filtered to the row's primary key, with the row previewed. It
  works for composite keys and MongoDB `_id`s. When the row is gone, the page
  says so. The link never carries the access token.
- CI rebuilds the minified editor bundle (`ui/vendor/codemirror.js`) from `ui-src/`
  and fails if it differs from the committed file.
- API replies of 16 KiB or more (pages of rows, exports, large SQL results) are
  gzipped when the browser accepts it, often 5–10× smaller on the wire. That makes
  a difference when the studio is reached over a network or an SSH tunnel.
- **Auto-refresh** for tables: the clock button in the toolbar reloads the rows
  every 5 s to 1 min and shows the interval while it runs. It waits while you
  edit, have rows selected or the tab is hidden, and it always starts off.
- **Is between** filter: `low..high`, both ends included, for numbers, dates and
  text, on SQL databases and MongoDB. Leave one end out for an open range (`100..`).
  Before, a range took two filters.
- **Clear all** at the end of the filter bar removes every filter at once, when
  there are two or more.
- `--open` (`-o`) opens Studio in your browser once it is up, with the access
  token in the link. `$BROWSER` names another program, or `none` to skip it.
  `--version` (`-v`) prints the version.
- Without `-p`, the CLI moves to the next free port (up to 5564) when 5555 is
  taken, for example by a second Studio, and says so. With `-p`, a taken port
  stops it with a clear message instead of a raw `EADDRINUSE` error, and `-p` must
  be a number from 0 to 65535.
- **Column order**: drag a header onto another to reorder the grid's columns,
  or pick "As declared in the entity" in the eye menu instead of the default (key
  first, then A–Z). The order is remembered per table and used by the row
  preview, Copy as and Export too. Pinned columns still come first, and joined
  columns stay next to their foreign key.
- **Compact rows** (in the **⋯** menu): 30 px grid rows instead of 40, to see more
  rows at once. Remembered in the browser.
- **Is empty** / **Is not empty** filters: NULL or `''` for text columns (and a
  missing field on MongoDB), with no value to type. Before, that took two filters
  joined with OR.
- **Export** can leave out the columns you've hidden in the grid ("Only the N
  visible columns", remembered), and has a **CSV for Excel** option with a UTF-8
  byte-order mark, so Excel no longer garbles accents and non-Latin text.
- **Ctrl/⌘+A** in the grid selects every loaded cell, ready to copy, and Shift+PageUp
  / PageDown extend a range a page at a time. Before, Ctrl/⌘+A selected the page's text.
- **MongoDB console**: more of mongosh works. `db.c.count(filter)` and
  `db.c.find(filter).count()` count the whole match (as mongosh does, skip and
  limit don't apply), `getIndexes()` lists indexes, `.explain()` (optionally
  with a verbosity) after `find` or `aggregate` returns the query plan, and
  `db.getName()` and `db.getCollectionInfos(filter)` are available. Lint
  accepts them too.
- **Pin tables** to the top of the sidebar with the pin that appears on hover. Pins
  are remembered per database in the browser, with a line between the pinned
  tables and the rest.
- Select a range of cells and the footer sums it up, like a spreadsheet's status
  bar: how many cells and values, and over the numbers the sum, average, min and
  max. Click it to copy.
- **Format** button (Shift+Alt+F) in the SQL view lays the script, or the
  selection, out in your database's dialect, keeping keyword case and comments.
  It uses `sql-formatter`, bundled into the editor bundle, so there is no new
  runtime dependency.
- **Parameters in the SQL view**: `:name` placeholders open a small form for their
  values, which are bound by the driver (`$1`, `?`, `@0`) and remembered by name.
  The API's `raw` procedure takes them as `params`. Live error checking ignores
  placeholders.
- **SQL results**: click a column header to sort the result in the browser
  (numbers by value, text numeric-aware, NULLs last; a third click restores the
  statement's order). **Export** is now a menu: CSV, JSON, Copy as TSV and Copy
  as Markdown, all in the sorted order.
- **Show times in UTC** (in the **⋯** menu): timestamps in the grid, row panel and
  date editor use UTC instead of local time, with the other zone in the tooltip.
  It's remembered in the browser.
- **Run** procedures and functions from a form in the Objects view, with one
  field per parameter: a value, `NULL` or the parameter's default. It shows every
  result set, the output parameters and a SQL Server procedure's return code.
  Read-only mode turns it off.
- **CREATE TABLE** in the table details (table info panel and Visualizer): the
  statement TypeORM would run for the entity, in the database's dialect, with its
  indexes and foreign keys. Copy it, or open it in the SQL view.
- Columns marked `select: false`, such as password hashes, are masked in the table
  view until you click the eye in their header.
- The test suite runs on MariaDB and SQL Server in CI too, and so does the browser
  test.
- **Roll back when done** runs a procedure or function in a transaction that is
  rolled back at the end, on PostgreSQL and SQL Server.
- **Cancel** stops a run: Studio asks the database to cancel the statement.
  `--run-timeout <seconds>` (handler option `runTimeoutMs`) stops every run after
  a time.
- A run shows what the routine reported: PostgreSQL notices, T-SQL `PRINT` and
  `RAISERROR` messages, and MySQL warnings.
- The run form checks values as you type (whole numbers, numbers, booleans,
  dates, JSON, UUIDs) and keeps the last values in the browser.
- **Insert call** writes the values typed into the run form into the statement.
- `db-object` replies say whether running an object may change data
  (`changesData`) and whether it can be rolled back (`canRollback`).
- New procedures `db-object-run-cancel` and `db-object-call`.
- Merging a version bump into `main` releases it: GitHub Actions publishes the
  package to npm with provenance, then creates the `vX.Y.Z` tag and a GitHub
  release with that version's changelog section.
- **Explain** in the SQL view shows each statement's query plan without running
  it, on PostgreSQL, MySQL, MariaDB, SQL Server and SQLite. **Analyze** runs it
  to measure the plan, in a transaction that is rolled back, on PostgreSQL, MySQL
  and MariaDB. New procedure `sql-explain`, and capabilities `sqlExplain` and
  `sqlExplainAnalyze`.
- **No silent overwrites**: saving an edit checks that the cells you changed still
  hold the values you loaded. If any changed since, nothing is saved and Studio
  asks whether to overwrite them. The `update` procedure takes `original` for
  this and fails with an `EditConflict` error; without `original` it overwrites,
  as before.
- The MongoDB suite runs in CI too, on a `mongo` service in docker-compose
  (`docker compose up -d --wait mongo`).
- **Soft-deleted rows** (entities with a `@DeleteDateColumn()`): the table says when
  they are hidden, and one click shows them, crossed out. **Restore this row** in the
  cell menu brings one back. Export, column statistics and Show SQL follow the choice, and
  so do links. They were left out before without a word. API: `withDeleted`.

### Changed

- Running a procedure or function returns at most 1,000 rows per result set and
  says which sets had more (`truncated`). Functions that return a table are asked
  for no more than that.
- Enter in the run form moves to the next field instead of running, and a run
  that may change data asks first.
- On PostgreSQL, a procedure's OUT and INOUT values are output parameters instead
  of a result row, and a function run reports the rows it changed.

### Fixed

- **Run SQL** runs a script of several statements. Before, SQLite, MySQL and
  MariaDB refused it, PostgreSQL returned no rows, and SQL Server showed only the
  first result. Each statement now runs in turn on one connection, and the `raw`
  reply lists every statement's result (`results`). A failed statement stops the
  script, and the results so far come back with its error.
- A transaction that SQL leaves open (`BEGIN` without `COMMIT`, or a failed
  statement inside one) is rolled back, so the connection doesn't go back to the
  pool with it. Before, a lone `BEGIN` on PostgreSQL left a pooled connection in
  a transaction.
- Run SQL reports the rows an `INSERT` changed on PostgreSQL and SQLite.
- Inserting into the junction table of a many-to-many relation (Insert row,
  Import, Duplicate) wrote NULLs and failed on NOT NULL: `repository.create()`
  drops a junction's virtual relation columns. Junction rows are now inserted
  with their values as given.
- MongoDB: the Console showed inserts and updates with the form's raw strings
  (`views: "5"`, `published: "true"`) though the documents get numbers,
  booleans and dates. It now shows the values as written.
- Filtering a datetime column by a plain date found nothing: `createdAt = 2026-01-31`
  compared against midnight exactly. A date-only value now means that whole local
  day, the way the grid shows datetimes: `=` matches any time on that day, `!=`
  any other day, `>` starts after it, `>=` at its start, `<` before it and `<=`
  includes it. On SQL databases and MongoDB. Full timestamps and `date` columns
  work as before.
- Boolean values written as `TRUE`/`FALSE` (as Excel and Google Sheets export
  them), `True`, `yes`/`no`, `on`/`off` or `t`/`f` were all saved as **false**
  when imported, pasted, sent to the API or used in a filter. Any letter case of
  true/t/1/yes/y/on and false/f/0/no/n/off is now understood, on SQL databases
  and MongoDB. Other text is an error ("maybe" is not true or false) instead of
  a silent false. The grid also shows staged values like these correctly before
  saving, and Space flips them.
- The CLI says which database it could not connect to (the host and port, or the
  URL without its password) and asks whether the server is running when the
  connection is refused. It no longer prints an empty line when both `::1` and
  `127.0.0.1` refuse.
- The CLI warns when no entities were loaded, naming the `entities` patterns
  and the directory they were resolved from.
- Saving new rows together with edits, when the edits then failed, kept the new
  rows pending, so saving again inserted them a second time.
- MongoDB: *is one of* on an array field matched only documents whose whole
  array equalled one typed value. Each value is now matched against the
  array's elements.
- The CLI finds a data source exported with `module.exports = new DataSource(…)`.
  Before, it said the file "does not export a DataSource".
- SQL Server: filters on `datetime2` and `datetimeoffset` columns compare to the
  millisecond. The value was sent as `datetime`, which rounds to 1/300 s, so
  `23:59:59.999` meant the next day.
- MongoDB: `!=` leaves out documents where the field is null or missing, as on
  the SQL databases and as `!=` with a plain date already did. *Is not one of*
  still keeps them.
- Screen readers and the keyboard: column comments in the row panel, the
  **Lock edits** switch, the column-order choice and the query history have valid
  roles, and the shortcuts list and SQL results can be scrolled with the keyboard.
- **JSON columns (`json`, `jsonb`): a value edited, pasted, imported or restored by
  Undo is stored as that value.** Studio 2.2.2 and earlier stored its text as one JSON string:
  `{"a":1}` became `"{\"a\":1}"`, on MySQL and MariaDB also for values sent as objects.
  `simple-json` columns were not affected. The JSON editor has an **Unwrap** button
  for such a cell. To repair a whole column, check the rows first, then:
  - PostgreSQL: `UPDATE t SET doc = (doc #>> '{}')::jsonb WHERE jsonb_typeof(doc) = 'string' AND doc #>> '{}' ~ '^\s*[\[{]'`
    (for `json`, use `json_typeof` and `::json`)
  - MySQL, MariaDB: `UPDATE t SET doc = JSON_UNQUOTE(doc) WHERE JSON_TYPE(doc) = 'STRING' AND LEFT(TRIM(JSON_UNQUOTE(doc)), 1) IN ('{', '[')`
- JSON strings, such as `"text"`, can be edited, duplicated and exported to CSV
  without losing their quotes, and saving JSON without changing it stages nothing.
- Copy as SQL writes JSON exactly as stored, and decimals on SQL Server in full.
- PostgreSQL: `json` columns can be sorted and compared; `interval`, `point` and range
  columns can be edited (they were taken for numbers, for the "int" in their names).
- SQL Server: a `time` is stored as typed. It got the current milliseconds, so
  filters for it found nothing.
- SQLite: `bigint` values beyond 2^53 are shown and saved exactly.
- A link whose filter is damaged, for example cut off by a chat app, opens the table
  and says that the filter was left out. It left an empty page, or showed every row
  without a word. When a link or saved view sorts by a column that no longer
  exists, **Clear sorting** gets the rows back.
- API: a request of the wrong shape gets an error that says what is wrong.
- **MongoDB: editing a document no longer turns the values inside it into text.** In
  `json`, `object`, `simple-json` and `array` fields, saving any change used to store the
  ObjectIds, dates and UUIDs inside as plain text, and binary data, regular expressions
  and large 64-bit integers as something else again, so references and date queries on them
  stopped matching. Such values are now shown in MongoDB's Extended JSON, such as
  `{"$oid": "…"}` and `{"$date": "…"}`, and saved, copied, imported and exported as what
  they are. `ObjectId("…")` and `ISODate("…")` still work when typed. In the API these
  nested values were plain text before.
- MongoDB: a 64-bit integer past 2^53 shows as its digits, not as `{"high": …, "low": …}`,
  and it and `Decimal128` fields can be edited without losing digits. `= 12.3` also finds the
  `Decimal128` 12.30. The console accepts `UUID("…")` and `BinData(0, "…")`.
- MongoDB: `binary` fields imported or copied from an export are stored as the bytes, not as
  the text `{"$binary": …}`.
- **Tables with a binary key, such as `BINARY(16)` UUIDs, can be edited.** Saving, deleting,
  copying as SQL and filtering by the key failed or found nothing, and pointing a binary
  foreign key at another row stored `NULL`.
- **Binary values survive export and import.** Importing an exported file stored the text
  `{"$binary": …}` instead of the bytes. Duplicated rows keep their binary values, and
  saves that change one can be undone.
- Binary values up to 32 bytes show as hex, such as `0x0001ff`, and can be typed, pasted
  and filtered that way. Text starting with `0x` in a binary column is now read as hex.
- **Tree entities stay correct when a row is moved.** Changing a row's parent updated its
  foreign key alone, so `findDescendants` and the other tree queries of your app kept the
  old tree (closure table, materialized path and nested set). A parent that would make a
  loop is refused.
- Single-table inheritance: a row added to the parent entity's table gets the type entered
  in its type column. It was stored as the parent type before.
- **Opening a date and closing the editor again changes nothing.** The editor left out the
  milliseconds, so confirming or clicking away staged a change, and editing the minute lost
  them. It could also move a time by an hour in the night the clocks go back, and turned
  years before 1000 into NULL. A half-cleared date is now an error instead of NULL.
- New rows: opening a cell and leaving it untouched keeps its default value.
- **`simple-array` columns can be edited.** A list was shown as `["a","b"]` but saved by
  splitting that text at the commas, which stored brackets and quotes in its items. Lists
  damaged this way start with `["`; `[` in the first item and `]` in the last one can be
  removed in the cell editor.
- **Exported CSV files and copied cells come back as they were.** Empty text and the text
  `NULL` are written in quotes, so they are no longer mixed up with NULL, and the `'` that
  protects spreadsheets from formulas is taken off again by an import. Pasting a copied NULL
  into a date or number no longer fails the save. An empty cell pasted from elsewhere is
  NULL in a column that allows it.
- **SQL view: a result keeps every column.** Of two columns with one name, as in
  `SELECT * FROM post JOIN user …`, only the last was shown. The second is now `id (2)`.
  Columns are in the order asked for, a result without rows shows its columns, and a
  MySQL `CALL` shows every result set.
- **Values as they are.** PostgreSQL's `infinity` and `NaN` were shown as NULL, in tables too, and
  couldn't be saved. In the SQL view a `date` was shown as a moment, in some time zones on the day before, a SQL Server
  `time` with a date in 1970, and a large SQLite integer rounded.
- **SQL view: scripts are split by each database's own rules.** PostgreSQL `E'\'…'` strings
  and nested comments, MySQL `#` comments, `5--1` and an empty statement at the end, `[a;b]` on
  SQL Server, and scripts with SQLite triggers or `BEGIN ATOMIC` functions gave errors.
  `:name` works inside a PostgreSQL `ARRAY[…]`.
- **What a script changes in its session no longer reaches the application.** Studio ran
  scripts on the application's own pooled connections, so `USE other_db`, `SET search_path`,
  `SET sql_mode`, a lock or, on SQL Server, a `BEGIN TRAN` without a `COMMIT` stayed on one and
  applied to the application's next queries. Each run of the SQL view, and of a procedure or
  function, now has a session of its own that ends with it. (On SQLite, with its one connection,
  only an open transaction is rolled back.)
- **SQL view: `GO` and `DELIMITER`.** Scripts from SQL Server Management Studio and `mysql` run
  as they are, `GO 5` included. SQL Server errors also say what came before "See previous errors."
- **Two entities with one class name**, such as `User` in two schemas, both opened the table
  of one of them. Each is now named with its table: `User (auth.user)`.
- **`update: false` and `insert: false` columns** took an edit and dropped it without a word.
  They can't be edited where TypeORM won't save them, and the API says why.
- **Bits**: a MySQL `bit(1)` is true or false, and can be saved and filtered (it was shown as
  `0x01`, and saving that failed). PostgreSQL's `bit(4)` is text like `1010`, not a yes or no.
  A SQL Server `rowversion` is left out of rows copied as SQL, which refuses it.
- **Geometry columns** (MySQL, MariaDB, SQL Server, PostGIS) are shown the way TypeORM reads
  them, as `POINT(1 2)` or GeoJSON, and can be saved, filtered, sorted and copied as SQL. Before,
  they failed to save, and on MariaDB saving one could empty it without an error.
- **Read replicas and TypeORM's query cache**: Studio read rows from a replica, or from the
  cache when it is always on, so a save showed the old values and the next one could be
  refused as a conflict. It now reads from the primary server and never from the cache.
- A search on MySQL or MariaDB removed the connection's own time limit. It is put back.
- **A new row no longer overwrites the row that has its key.** Adding, duplicating or
  importing a row with a key already in the table changed the row there without a word, and
  "Undo" then deleted it. Studio now asks first. The API refuses (error name `RowExists`)
  unless the request says `existing: "update"`.
- **Rows with a timestamp in their key**: with microseconds in it, as `now()` gives, a row
  could not be edited, deleted or copied. On SQL Server, editing a row keyed by a `datetime2`
  reported success and saved nothing. Filtering by such a value found nothing either. Studio
  now matches the millisecond it shows, and refuses to guess when two rows share it.
- Rows copied as SQL keep the microseconds of their dates.
- **SQL Server decimals and money** with more than about 15 digits were shown rounded, and a
  typed value was stored rounded. Every digit is now read and saved.
- **Moving a row in a nested-set or materialized-path tree** could leave TypeORM's own tree
  queries with the wrong rows: after a move to a row above its parent, or in larger trees where
  one id ends like another (1 and 11). Studio now places the row and those below it itself.
- **SQLite: two saves at the same moment**, from two tabs for example, both failed, and every
  save after them did too, the application's own transactions included, until a restart. Studio's
  writes now take turns, and wait for a transaction the application has open.
- **Undo** put the old values back, or deleted the new rows, even when someone had changed
  them after the save. It asks first now. In the API, `delete` takes `asLoaded: true` for this.
- **PostgreSQL arrays:** changing one element stored the others changed too: `numeric[]`
  rounded, timestamps without their microseconds, enum values split at a comma. Each keeps
  what it holds now. `json[]`, `jsonb[]` and `interval[]` columns can be saved, and "Copy as SQL"
  runs back for every element type. In the API, `date[]` elements are `2024-02-29`, and a number
  that would lose digits is text.
- **JSON columns with 64-bit ids:** `{"id": 1234567890123456789}` was shown as
  `1234567890123456800`, and saving any other part of the document, or typing such a number, stored
  the rounded one. Every digit is kept now, also in undo, copies, exports and imports. In the API
  such a document is `{"$json": "<its text>"}`, which you can also send.
- **An edit could be saved to another row:** one made while the rows were loading again stayed at
  its place in the list, whichever row was there afterwards. Edits, open editors and selections
  now follow their row.
- **While a save was running,** pressing Ctrl+S again added new rows twice, and what you typed was
  dropped without a word. One save runs at a time, and later changes stay staged. The Back button
  asks before it discards unsaved edits, and a lost connection says that the change may be saved.
- **Switching tables on a slow connection** left the old table's rows on screen until the new ones
  came. Deleting or editing one then reached the new table's row with the same key. The old rows
  now go at once. In the SQL view, Ctrl+Enter no longer runs a query again while it is running.
- **Infinite scroll and exports while others add or delete rows.** The next page was read by
  position, so a few rows were left out or came twice. Infinite scroll now checks that nothing
  moved, and loads the rows again if it did. A sorted export (or one of a table without a single
  number or text key) reads all its rows with
  one query, which is also much faster: 0.4 s instead of 10 s for 100,000 rows on PostgreSQL. The API's `query` takes an `offset`.
- **Infinite scroll keeps your place** after a save, an undo or a delete; it went back to the first page.
  Rows are counted again when there are more than were counted before ("25 of 4 rows").
- **Deleting rows threw away unsaved edits in other rows**, without a word. Only what was staged for
  the deleted rows goes now. Clearing the search (Escape or its button) did the same and now asks
  first, and Cancel at "Discard them?" leaves the filter bar as it was.
- An export that finished after you had opened another table held only the columns both tables have.
- With Studio open in two tabs, saving a view in one deleted the views saved in the other since it was
  opened. Column widths, hidden, pinned and joined columns and the diagram's layout had the same problem.
- What you type into a view, function or trigger while it is being saved stays in the editor; it was dropped.
- **A save could be reported as failed although it was stored.** Studio read each saved row back over a
  connection of its own, thousands at once after an import. With a small pool that has a time limit, some
  of these failed, and saving again added every row twice. Meanwhile the application waited for a
  connection. Rows are now read back within the save's own transaction, many with one query.
- **Studio could bring the application to a standstill.** Each click on a locked or very large table held
  two connections of the application's pool until its queries were done; a few clicks, and none was left.
  Studio's reads now share half of the pool at most. The rest wait, and say why after 15 seconds.
- **MongoDB: a save that failed halfway left the documents before the failing one stored.** Saving again
  then added new ones twice, or was refused because of Studio's own change. Studio now puts them back as
  they were, with the exact types of their values, and names any that someone else has changed since.
- **New rows and edits are saved in one transaction, as the README says.** They were two: when an edit
  could not be saved, the new rows were stored already. Now nothing is stored, and everything stays
  staged. The same for **Undo**, which put edited rows back and then deleted new ones in a second
  transaction. In the API this is the new `save` request; `insert`, `update` and `delete` stay as they are.
- **Embedded in an app after `express.json()`, Studio's page opened but never loaded anything:** it waited
  for a request body that the parser had read already. It uses the parsed body now, and says so if there is none.
- When the app or a proxy in front of Studio answers in its place (a login page, "too large", a 502),
  the message says that, and no longer "Unexpected token <".
- Embedded at `/admin/studio`, Studio opened as an empty page without the slash at the end. It adds it now.
- Embedded with a `token`, the link with `?token=…` led to the start page of the app instead of Studio.
- A table whose joined column no longer exists (a renamed relation, or another project with an entity of the
  same name on the same address) showed "Unknown relation" and no rows. That column is left out now.
- **Import reads the files Excel writes.** A CSV with semicolons, as Excel saves it where the decimal sign is a
  comma, was refused. In a file that isn't UTF-8 every accented letter became `�`, and was saved like that.
  UTF-16 files ("Unicode Text") work too.
- SQL files in UTF-16, the default of SQL Server Management Studio, open instead of being "not a text file".
- **A column written as `@Column() at: Date` keeps its time.** Studio took it for a day without a time: saving
  an edit or a new row stored midnight, and filters by day missed rows. Columns with a type of their own
  (`@Column({ type: "timestamp" })`, `@CreateDateColumn()`) were not affected. `Buffer` columns written the
  same way are shown and edited as bytes.
- "Is one of" and "Is not one of" take whole days (`2026-01-05`, `today`) on a date and time, as "equals" does.
- **Sample rows save.** Generated values fit the column: times, years, small numbers and decimals, PostgreSQL's
  arrays, ranges, intervals, networks, bits and shapes, and SQL Server's GUIDs used to get words or numbers
  the database refuses, and then no row was saved. A type Studio can't make up is left empty.
- **"TypeORM find() code" finds the rows the table shows.** A filter by day compared with one moment of it,
  `today` became an invalid date, and "doesn't contain" lost the rows without a value. "Is not one of", "is
  between", "is empty" and deleted rows are included now, instead of a comment or nothing.
- **Filters and sorting work on every column type.** On PostgreSQL, filtering or sorting `xml`, `point`, `box`,
  `path`, `polygon`, `line` and `circle` columns ended in an error, or found other shapes of the same size. On
  MySQL and MariaDB no `float` equalled the number shown, and "is one of" found no JSON. On SQL Server,
  `hierarchyid` is shown as text such as `/1/2/`, and `real` can be compared with numbers past 64 bits.
- "Is empty" also finds empty PostgreSQL arrays; on a text array it was an error.
- **PostgreSQL's arrays of true/false, enums and dates are lists.** A `boolean[]` was shown as `false`, and the
  editor offered one value or one date, which replaced the whole array. They're shown and edited as `[true,false]`.
- **"Open this page's query in SQL" writes dates in the time zone the database driver uses.** Outside UTC, the
  SQL of a view filtered by date found other rows than the view, on PostgreSQL, MySQL, MariaDB and SQL Server.
  "Copy as INSERT" follows the driver's `timezone` and `useUTC` options too. Filters on PostgreSQL arrays are
  written as arrays, which was an error.
- In the SQL view, a PostgreSQL `date[]` showed the day before in time zones east of UTC, and an interval showed
  as `{"days":17}`. They read `["2026-06-17"]` and `17 days`, as in the table.
- **A day in a filter is the day that the grid shows.** With Studio on a server in another time zone than your
  browser, or with "Show times in UTC", `= 2026-01-31` and `today` meant the server's day, so rows were missing and
  others were there that read February 1. A pasted or imported time without a zone was off by the difference too.
  Requests can say their zone with `timeZone`.
- **Columns with a `transformer` save and find what you typed.** The text you typed went to the transformer as it
  was: `false` in a column that keeps true and false as `Y` and `N` saved `Y`, and `{"x":1,"y":2}` for an object
  kept as `1,2` saved `undefined,undefined`. Filters on them found nothing, or the other rows. The text is read as
  the kind of value that the transformer shows, and refused if it can't be one.
- On MongoDB, where TypeORM leaves transformers out, Studio does too: it showed values that the application doesn't.
- **MySQL and MariaDB `SET` columns can be edited and filtered.** The editor offered one value of the set, a list of
  several was refused, and `=`, "is one of" and a click on a common value found nothing. Its values are ticked in the
  editor now, and those of a PostgreSQL enum array too.
- **"TypeORM find() code" is right for more columns.** Filters on PostgreSQL arrays gave code that failed ("malformed
  array literal"), and so did list columns on SQL Server. A day carries its time zone (`2026-01-05T00:00:00+07:00`), so
  the code finds the same rows on a server in another zone.
- **An import keeps every row of the file.** A row with nothing but its id (all its other columns NULL) was left out
  without a word: "Import 8 rows" added 7.
- **Very long text doesn't keep Studio busy.** Some patterns took minutes on a pasted number of a few thousand digits or
  a very long statement, and Studio answered nobody meanwhile. On SQL Server, opening a procedure that starts with 28
  comments and `CREATE/**/PROCEDURE` took seconds, and twice as long for each further comment.
- **The CLI opens TypeScript data sources of ES module projects** (`"type": "module"`, as `typeorm init --module esm`
  sets up), with ts-node or tsx, including entity globs, `import.meta` and top-level `await`. It stopped with "Invalid or
  unexpected token" or "Cannot find module" before.
- The package's types resolve with `moduleResolution: "bundler"` too, and the README's programmatic example compiles.
- **CockroachDB was checked and fixed.** `bytes` columns are binary, and no longer saved as the text shown. Geometry is
  GeoJSON that can be edited and filtered, "is one of" works on lists, the sidebar has its row counts, and "Explain
  analyze" runs.
- The SQL view underlines the column, table or function that doesn't exist. On MySQL, MariaDB and SQLite it underlined
  the whole statement.
- **SQLite through `sqlite3` or `sql.js`: a script that left a transaction open left it open for good.** Studio's saves
  then failed, and what the application wrote afterwards was lost when it stopped. The script is rolled back now, as
  with the other databases.
- With `sql.js`, binary values are shown and copied as such, and SQL results keep columns with equal names. The test
  suite now runs on it as well.
- **Oracle was checked and fixed.** Filters on dates, CLOBs and JSON, sorting by a CLOB, "Copy as SQL" and "View SQL"
  failed. Numbers keep all their digits. The SQL view runs PL/SQL blocks (ended by a line with only `/`), checks what is
  typed, and has "Explain"; what a script sets in its session no longer reaches the application's connections.
- Entities kept in one table (table inheritance, or two entities for the same table) are told apart: the list calls them
  `content (Photo)`, and reloading, going back or opening a link no longer switches to another of them.
- With table inheritance, the column that says which entity a row is offers those entities to choose from, and sample
  rows use them. A name that no entity has is refused; it was replaced by the parent's without a word.
- "Query in SQL" works for tables called `user`, `order`, `group` and the like: names are always quoted. On PostgreSQL
  the statement for `user` ran, but gave the name of the login. It also finds tables of another database.
- The SQL editor's autocomplete puts names like `user`, `order` and `group` in quotes, so the statement runs.
- Relations inside embedded entities: their foreign keys can be set to NULL, and their columns can be joined, sorted and
  filtered. The code of a view that joins several relations of one entity names that entity once.
- A foreign key to an entity whose primary key is embedded was saved as NULL, without an error; new rows had the same.
  Emptying one column of a key of two emptied the other as well. A column that is part of a key and a property of its
  own, such as a `tenantId` that several keys share, was emptied when the rest of the key was saved with it.
- Foreign keys of several columns: opening the referenced row, its name on hover and the list to pick from go by the
  whole key, picking a row fills in each column, sample rows take them from one row, and the diagram has one line.
- SQL Server: a new row whose key is a `decimal` of more than 15 digits, or a key changed to one, was stored with the
  last digits rounded. MySQL and MariaDB: rows with a `float` key can be edited.
- After saving or deleting rows, another table can be opened right away. Until the rows were read and counted again,
  which takes seconds in a big table, Studio said "Saving. Try again in a moment".
- MySQL and SQLite: a row can be added without a key when the database makes it by default, like `(uuid())`. PostgreSQL:
  rows with an identity key that is always generated can be copied as SQL and run again.
- Running a SQL Server or Oracle procedure of thousands of statements no longer keeps the server busy for seconds to
  minutes before it is sent. SQL Server: a name with a bracket in it, `[a]]b]`, doesn't end a statement early.
- Diagram: when every table refers to another one in a circle (a user's team, a team's owner), the cards no longer lie on
  top of each other. Many tables of one kind take several rows instead of one very long one, and moving a card in a
  diagram of hundreds of tables follows the mouse.
- Format in the SQL view keeps scripts working: `GO` (SQL Server), `/` (Oracle) and `DELIMITER` (MySQL) stay on lines of
  their own, where they were joined to the next statement. It also takes `:name` placeholders on MySQL, MariaDB and
  Oracle, and PL/SQL.
- API: a request without its `table` or `sql` says which one is missing, not "Cannot read properties of undefined".
- **Editing or deleting a row could reach another one** when the application has its driver read `bigint` columns as
  numbers (`parseInt8: true` or a type parser on PostgreSQL, `supportBigNumbers: false` on MySQL and MariaDB) and a key is
  larger than 2^53: 9007199254740993 was read as 9007199254740992. Such keys, and large decimals with `decimalNumbers`,
  are now read with every digit. With `dateStrings`, `timestamp` columns of MySQL and MariaDB are moments again.
- **An import that updates rows could leave a change out** when TypeORM's query cache is always on
  (`cache: { alwaysEnabled: true }`): the new values were compared with cached ones instead of the table's. Moving a row
  in a tree entity, and adding a row whose key was looked for shortly before, failed for the same reason.
- **Dates could be shown and saved a day off** when the driver reads them in another time zone than the server's: with
  `timezone` on MySQL and MariaDB (`"Z"` on a server west of UTC was enough), `useUTC: true` on SQL Server, and for columns
  with `utc: true`. A row saved without touching its date moved it by a day.
- **"March 5, 2026" in a date column was stored as 2002-03-05** on PostgreSQL and SQL Server, and as "March 5, 2" on
  SQLite: only the first ten characters were kept. The day is now taken as it is written, in any spelling. 05.03.2026
  is March 5, not May 3, and what has no year ("March 5", "1.5", 45000) is refused; it was stored as a day in 2001 or
  in the year 45000.
- **"1:30 PM" in a `time` column of SQL Server was stored as 01:30**, with the seconds of the moment it was saved, and
  "13.30" as 13:53. Times with AM and PM are now read on every database, and what isn't a time is refused. SQL Server's
  times are shown, filtered, saved and copied with every digit: 13:30:15.1234567 was shown as 13:30:15.
- **MongoDB: Studio works with the driver options `promoteValues: false` and `promoteBuffers: true`.** With the first,
  counts, paging, edits and the query console failed.
- **"1,234.50" in a decimal column of SQL Server was stored as 1**: its driver reads a number up to the first character
  it doesn't know. SQLite stored the text. Such values, typed or imported, are now refused with their column's name.
  A fraction in a column for whole numbers is refused too; MySQL and MariaDB stored 1.5 as 2, SQL Server as 1.
- **Text that a column would store as something else is refused.** SQL Server's `varchar` and `char` columns stored
  characters outside their code page as "?". MySQL and MariaDB took "1" for an enum column as its first value. A list
  element with a comma in a `simple-array` became two, which sample rows had as well. Text that is too long for a column of SQL Server is now said to
  be that; the message was about a "tabular data stream".
- **A save that fails says which row is wrong and goes to its cell**: "New row 45 of 60: "1,234" is not a number (views).
  Nothing was saved." In the API's reply, `error.at` has the row's place in what was sent.
- **Filters by a number that the column can't hold.** SQL Server rounded it to the column's decimals first, so `= 2.999`
  on a `decimal(12,2)` found 3.00 and `< 1.004` missed 1.00; `1e3` was an error. On PostgreSQL `> 1.5` on an integer
  column was an error, as was a number beyond the type's range.
- **SQL Server: milliseconds in a `datetime` column are kept.** Saving 13:30:15.997 stored 13:30:15.000, undoing an
  edit put the old value back without them, and a filter by a value that has them found nothing. A row whose key has
  milliseconds can be edited and deleted.
- **MySQL and MariaDB without strict mode**: such a server cuts text to its column's length, stores 300 as 127 in a
  `tinyint` and empties a value that an enum doesn't have, and calls it done. Studio now refuses the save, and says
  what would have been stored.
- **Microseconds are kept.** A moment typed or imported with more than three digits after the second lost the others,
  and undoing an edit of a `now()` default put it back with milliseconds only. They are still shown with milliseconds.
- SQL Server: a `datetimeoffset` keeps the offset that is typed or imported (`+07:00`), and undoing an edit puts back the
  one it had. Both became `+00:00`, the same moment.
- **0001-01-01, which .NET stores for no date, stays 0001-01-01.** Typed or imported with a time it was stored in 2001,
  and in a `date` column of SQL Server in 1901, also when an edit of it was undone. Filters by dates before 1753 work there.
- **SQLite: a `@CreateDateColumn` can be filtered by its own values.** The database writes its default without
  milliseconds and Studio compared with them, so `=` found nothing, `<` found the row itself, a day began just after
  its midnight, and a row with such a key could not be edited or deleted.
- **SQLite: a whole number beyond 2^53 is exact in every number column.** Only `bigint` columns were read with every
  digit. In an `integer` one 9007199254740993 was shown as …992, and with such a key an edit or a delete went to the
  neighbouring row.
- **SQLite: `@Column() price: number` shows 19.99, not 19.** SQLite keeps the decimals in such a column. TypeORM cuts
  them off when it reads, so Studio did too, and undoing an edit wrote 19. An import that updates such a row to 19 left it at 19.99.
- **Geometry keeps its coordinate system.** On MySQL, MariaDB and SQL Server, editing a cell set its SRID to the one
  that the column declares, or to 0, and so did undoing the edit. It is the row's own now, and `SRID=4326;POINT(1 2)`
  gives another. SQL Server's `geography` columns without a declared one can be written too: they get 4326.
- **An export has every row, also when the key is a moment.** It reads 1,000 rows at a time, each time those after the
  last key. With a date and time as the key, which is shown without its microseconds, it left rows out or had them twice.
- **Exported files have the whole value**: the microseconds of a moment, the offset of SQL Server's `datetimeoffset` and
  the coordinate system of a geometry, where the grid shows less. Importing such a file again gives the same data.
- **MySQL's and MariaDB's 0000-00-00 is shown as it is**, not as 1899-11-30 or an empty cell, and so are dates such as
  2026-03-00 and those before the year 100, which were shown in 1901 or 2001. Undoing an edit of one stored the wrong date.
- **PostgreSQL: a `date` before the year 1 or after 9999** is shown as the database writes it, `0044-03-15 BC`, and not
  as `0-43-03-15`. It can be filtered by, typed, imported and undone, which was refused.
- **Running a routine takes the values that the database takes**: `infinity`, `NaN`, `now` and dates BC on PostgreSQL, and
  0000-00-00 on MySQL. The Run button stayed disabled.
- **Tables whose entity has a `@VirtualColumn` can be opened.** Studio looked for the column in the table and showed only an
  error. It now runs the column's query as TypeORM does: the value can be filtered, sorted, exported and joined, not edited.
- **A many-to-many relation without a `@JoinTable` on either side** kept Studio from loading any table. Such a relation,
  which TypeORM accepts and has no table for, is now left out, and so is a one-to-one without a `@JoinColumn`.
- **SQLite: a `jsonb` column shows its JSON**, and not the bytes it is stored as. Editing a row with one was refused as
  changed by someone else, and one with a transformer had no value at all.
- **PostgreSQL and SQL Server: tables whose entity has an order of its own, `@Entity({ orderBy })`, can be opened.** The
  order was also put on the query that counts the rows, which these databases refuse.
- **A `Set` or `Map` that a column's transformer gives** is shown as a list, `["a","b"]`. It was shown as `{}`, and saving
  that stored `{,}` or the like. A class that refers to itself no longer fails the whole table: its text is shown.
- **MySQL and MariaDB: a filter finds the values of a `FLOAT(5,2)`** that end in a zero: 1 is `1.00` there and wasn't
  equal to 1. As part of a key, such a value kept its row from being changed.
- **Ids and values of an application's own class**, given by a transformer (`UserId`, `Money`), are shown as they are
  stored where Studio can't make the class again itself. Before, rows with such a key couldn't be edited, linked or deleted.
- **JSON columns whose transformer gives a class, or text**, can be edited and their rows duplicated. The transformer got
  the plain object and failed (`toObject is not a function`).
- **Numbers, dates and booleans that a transformer shows as text** (`usr_12` for 12, `12.50 EUR` for 1250, `31/01/2024`) can
  be edited, filtered for and used as a key: "is not a number" was all they gave. `01/02/2024` was saved as 2 January
  for a column of days first, and an unchanged `yes` as no.
- **A foreign key that is a class of the application** (`UserId`, by a transformer) is saved. A new or changed one was
  stored as NULL, though the save was reported as done.
- **Searching a table without a text column** for a word shows no rows. It showed all of them, as if each one matched.
  What a transformer shows for a number or a date (`usr_12`, `high`) can be searched for.
- **Booleans, dates and times that a transformer shows as text** (`yes`, `31/01/2024`) are shown and edited as that text. A
  `no` was shown as `true`, and picking `true` for it stored false. An enum offers the names its transformer shows.
- **An enum that lists `null`** among its values no longer offers the word "null": the database refused it or, on SQLite,
  stored the word. Set NULL is there for that.
- **PostgreSQL arrays whose transformer gives an object or a text**, such as a `{"x":1,"y":2}`, can be edited, filtered
  for and duplicated. "Invalid array" was the answer to what the table itself showed.
- **Tables with ids and values that are classes** of the application are read up to four times as fast.
- **Diagram: long names stay in their card.** The type of an enum column left one letter of the column's name, and a long
  table name pushed the button that opens the table out of the card. The exported picture wrote them over each other. In the table's details, long names of related tables ran out of the panel.
- **Long table and column names in menus:** the export menu lost the words CSV and JSON to the name of the file, the
  import dialog ran off its box and, on a phone, off the screen with its button, and headings were cut. On a phone, the button that removes a filter
  could be off the screen as well.
- **The pager stays usable beside the row panel** in a medium window: the button for the next page was cut off.
- **Chart of a SQL result:** the last date was cut by the edge, and in a narrow window or with long names the labels
  were written over each other. A name that is too long ends in an ellipsis,
  and an axis across zero says 0, not -6.61744e-24.
- **Ctrl+C copies the rows that are ticked.** After Shift+click on a second row the browser copied the text between the
  two, without the last row; with one row ticked nothing was copied.
- **Phone: the menu of views opens above the sidebar.** It opened behind it, so SQL, the diagram, objects and the console
  could not be reached.
- **Dark mode: easier to read.** Errors, NULLs in ticked rows and the main buttons under the pointer had too little contrast.
- **Studio behind a proxy, or in Koa, Hono and other frameworks:** opened without the slash at the end of its address, the
  page came up bare when the path it is mounted at is hidden from it. And when the proxy put its own name in the `Host`
  header, as nginx does unless told otherwise, every request was refused.
- **The CLI opens data source files that call `initialize()` themselves**, as TypeORM's guide shows; they ended in "already
  connected". It also takes an exported promise of a data source, and ES modules with an `await` at the top.
- **Studio mounted before the app calls `initialize()`:** a request that came early, from a tab left open while the app
  restarts for instance, made Studio show no tables until the next restart. It now waits a moment for the data source.
- **The CLI follows the `baseUrl` and `paths` of `tsconfig.json`** with ts-node when the project has `tsconfig-paths`, as those
  made by NestJS do. And a data source that fails after it connected, for instance over an entity, is no longer reported as
  "Could not connect".
- **The CLI no longer changes your schema.** It opened the data source with its options as they are: with `synchronize: true`
  it altered tables, and could drop columns with their data where the entities were those of another branch; with
  `dropSchema: true` it emptied the database, also with `--read-only`. These two and `migrationsRun` are now off, as in
  TypeORM's own CLI.
- **In a bundled app,** where Studio's page can't be found, it says how to leave the package out of the bundle, instead of
  "Not found".
- **The CLI warns when SQLite made a new, empty database** because the file wasn't there, as when a relative path is opened
  from another folder. Every table then said "no such table".
- **Foreign keys declared with `@ForeignKey()`,** without a relation, are foreign keys in Studio too: with the link to the
  row, its name on hover, the picker, sample rows that fit, and a line in the diagram. So are those of a closure table.
- **Lock edits is one database's own again.** With a data source set up by `url`, or with databases of the same name on two
  servers, projects opened on the same address shared the switch: unlocking the development database unlocked production.
  Hidden columns, saved views and the other table settings are now kept per database too, so a column hidden in one
  project is no longer hidden in another that has a table of that name. What you had is taken over.
- **The name of the database** shows at the bottom of the sidebar and in the tab's title with a `url` as well.
- **Cookies of earlier Studios are cleared.** Every start of the CLI left one, and browsers send those of `localhost` to
  every app there, until one of them answered 400 or 431 because the header was too long. Studio keeps the ten latest.
- **Typing Japanese, Chinese or Korean:** the Enter that confirms a word no longer saves the cell with half of it and closes
  the editor, nor does Escape throw the edit away. The same goes for the search boxes, filters and dialogs.
- **Shortcuts on keyboards of other scripts** (Russian, Greek, Arabic, Khmer…): Ctrl/⌘ with S, Z, Y, D, A, K and F did
  nothing there, or what the browser does with them. Typing a Khmer or Hindi letter of two characters now starts an edit.
- **Phones and tablets:** the keyboard no longer starts a cell's value, a filter or a name with a capital, nor replaces
  words in it.
- **Pages translated by the browser:** the values in the grid, names of tables and columns, and SQL are left as they are.
- **Contrast themes of Windows:** Studio's icons were blank there, and nothing showed the open table, selected rows and
  cells, or unsaved changes.
- **Copy buttons and menus on a page of `http://` that isn't localhost** (`http://192.168.1.20:5555`, say) did nothing,
  because the browser has no clipboard for pages there. They now copy in another way.
- SQL Server 2025: a table can be sorted by a `vector` column, and filtered by its value. Both ended in an error of the
  database.
- MySQL 9: "Explain" of an UPDATE or DELETE said "not executable by iterator executor" instead of the plan, a filter for
  one of several dates left out `0000-00-00`, and the SQL editor wrote a table named `library`, a reserved word there,
  without quotes.
- MySQL 5.7, and 8.0 before 8.0.18: "Explain" in the SQL editor failed with "Unknown EXPLAIN format name: 'TREE'". It
  now shows the plan as a table there.
- CockroachDB: the SQL editor said "The script left a transaction open, so Studio rolled it back" after every script,
  also when it had left none and all of its changes were stored. Tables and columns named `family` or `none`, reserved
  words there, are written in quotes.
- **PostgreSQL behind PgBouncer, Supabase's or Neon's pooler** (in transaction mode): what a script in the SQL editor
  set for its session, such as `SET ROLE` or `SET search_path`, its temporary tables and its advisory locks stayed on
  the pooler's connection, and the application's queries met them there. They are now undone when the script ends.
- The SQL editor no longer marks every statement as an error ("SHOWPLAN permission denied") for a user of SQL Server
  without the right to see plans, nor one that reads a view for a user of MySQL or MariaDB without `SHOW VIEW`.
- The README says which versions of each database the tests have passed on: PostgreSQL 11 to 18, MySQL 5.7 to 9, MariaDB
  10.6 to 12, SQL Server 2019 to 2025 and MongoDB 4.4 to 8.
- **With the package `mysql`**, which TypeORM 0.3 takes before `mysql2` when both are installed: a result in the SQL
  editor with two columns of the same name showed only one of them, and dates before the year 100 as other ones. The
  editor also underlined the whole statement instead of the name that is wrong.
- **PGlite** (`typeorm-pglite`): a script in the SQL editor failed and, as its driver has one connection for everything,
  closed the application's database; one in memory lost its data. Scripts work there now, and leave the connection open.
- **One of a kind** is said as one: "1 row" under a table with a single row, not "1–1 of 1 rows", "1 column differs" when
  comparing rows, and "1 entity" when the CLI starts.
- **TypeScript 7:** the CLI said that `ts-node` isn't installed, as `ts-node` can't compile with that version. It works now
  when Microsoft's `@typescript/typescript6` is there too, and else the message says what to install. With `tsx`, a column
  without a type of its own is told so, instead of the advice to set `emitDecoratorMetadata`, which `tsx` ignores.
- **TiDB:** Explain works; it failed with a syntax error. Analyze shows all that the database measured, not only the names of
  the steps.
- **YugabyteDB**, through PostgreSQL's driver: changing one column of a foreign key of two could empty the other one, as this
  database makes `SET a = a` NULL. And a mistake in an edited materialized view lost the view, as a `DROP` isn't rolled
  back there: the old version is put back now.
- **PostgreSQL's partitioned tables** have their rows counted in the sidebar, which said ~0; so do TimescaleDB's hypertables
  and other tables that some inherit from.
- **Indexes and constraints** of a table are shown as the database has them: the columns in the order of the index, not of
  the table, and expressions such as `lower(name)`, which were left out or empty. The columns that an index only
  carries along (`INCLUDE`) and the condition of a partial index of SQLite are told as such.
- **A change that a trigger throws away** without an error, as one of PostgreSQL or SQLite can, was reported as saved. It is
  reported as not saved now, and the edit stays.
- **MongoDB: "Document failed validation" names the rules** of the collection that failed, with their fields: "pages: maximum
  10; title is missing", or the description that the schema has for a field.
- **MongoDB's indexes:** a text index lists its fields instead of `_fts`, and a TTL index says when it removes documents. A
  view says that it has no indexes, instead of an error.
- **Database errors say what helps:** on PostgreSQL also the detail and the hint, such as "Key (email)=(a@b.c) already exists."
  or "Perhaps you meant to reference the column …". Errors don't start with "Error: " or "SqliteError: " any more, and text
  too long for a SQL Server column is refused with its length and the column's, instead of a message about the protocol.
- **A statement that takes too long can be stopped** in the SQL view: **Stop** appears while it runs, on PostgreSQL, MySQL,
  MariaDB and SQL Server. Before, it went on, with one of the application's connections, even after the page was closed.
  **Analyze** can be stopped too.
- **A query that nobody waits for is cancelled** on PostgreSQL, MySQL and MariaDB: when the page is closed, or asks for
  another table, sort or filter by then. On a large table such queries piled up, and after some the next one was refused.
- **The rows of a very large table don't wait for their count** on PostgreSQL, MySQL and MariaDB. If counting takes long, the
  page shows the rows and "1–50 of … rows", and fills the number in when it is there.
- **The statistics of a column of a large table** show its nulls, minimum and maximum when the distinct values take too long.
  Before, there was only an error, which spoke of a search.
- **Very long values don't freeze the page.** The grid and the results of the SQL view hold the first 1,000 characters of a value,
  the row preview the first 50,000 with a button for the rest. Copying, editing and exporting take the whole value, as before.
- **The first rows don't wait for the comparison with the database**, which takes seconds with very many entities.
- **A statement in the SQL view that gives millions of rows no longer ends the process.** `SELECT * FROM` a very large table filled
  the memory, and an application with Studio in it went down with it. Studio keeps the first 100,000 rows of a statement
  now, and says how many there were (PostgreSQL, MySQL and MariaDB through `mysql2`, SQL Server, SQLite).
  The same goes for a procedure that is run in the Objects view on MySQL and SQL Server.
- **Exports and SQL results with very large rows no longer end the process.** An export of 20,000 rows with some JSON was enough
  where Node had 512 MB. Studio now holds rows for an eighth of the memory that Node may use, and 250 MB at most, and says how
  many of them there are.
- **Large MongoDB collections:** turning a page no longer counts all documents again, the rows don't wait for a slow count, and an
  export holds only as many documents as fit in memory. `db.x.find()` says when there are more than the 1,000 it shows.
- **Tables that store files open at once.** Every page came with the content of all its files: 25 rows of 10 MB took 16 seconds, and 50
  couldn't be shown at all. Binary values of more than 100 KB now come as their size. The preview, copying and editing get the
  content when they need it. PostgreSQL, MySQL, MariaDB, SQL Server and SQLite, for tables with a primary key.
- **Saving many rows is much faster when the database is far away.** Each row was a statement of its own, or two. New rows on
  PostgreSQL and MariaDB, one change to many rows, and deletions go together now: with 20 ms to the database, 300 rows
  take 0.1 to 0.3 seconds instead of 7 to 13. Different edits take half as long.
- API: a column that is in `sortOrder` twice counts once, as it is there first. With joined columns, the pages could repeat
  rows and leave out others.

## [2.2.2] - 2026-12-20

### Fixed

- Editing an object keeps the settings it was created with, which its code may
  rely on: `QUOTED_IDENTIFIER` and `ANSI_NULLS` on SQL Server, and `sql_mode` and
  an event's time zone on MySQL and MariaDB. Before, the edited version got the
  settings of Studio's connection. The object's properties show these settings.
- Procedures and functions stored with the `ANSI_QUOTES` mode can be edited.

## [2.2.1] - 2026-12-20

Documentation only: Studio itself works as in 2.2.0.

### Fixed

- README: `--read-only` also blocks creating, editing and dropping database
  objects, MongoDB has no Objects view, and the `db-object` reply lists all its
  fields.
- README: versions up to 2.2.0 have no npm provenance, and the editor bundle has
  been minified since 2.1.1. It said otherwise.
- The changelog lists 2.0.3 to 2.2.0 as separate versions.

## [2.2.0] - 2026-12-20

### Added

- **Objects view**: views, procedures, functions, triggers and other database
  objects, with their definitions, parameters and properties. Which types appear
  depends on the database: SQL Server also has assemblies, synonyms and
  sequences, for example. You can search and filter them, and create, edit and
  drop them. Available on PostgreSQL, MySQL, MariaDB, SQL Server and SQLite.
- **Insert call** writes the statement that runs a procedure or function into
  the SQL view. It never runs by itself.
- The SQL editor completes the names of views, procedures and functions.
- Handler option `dbObjects: false`, which turns the Objects view off.
  Read-only mode shows definitions but can't change them.

### Changed

- The SQL view shows the rows a MySQL `CALL` returns. On PostgreSQL it shows the
  rows of `UPDATE … RETURNING` and the right number of affected rows.
- The SQL editor no longer marks the statements inside a procedure or trigger
  body as errors (MySQL, MariaDB, SQL Server and SQLite).
- Opening a statement in the SQL view keeps the draft it replaces in the
  history.

## [2.1.1] - 2026-12-17

### Changed

- **Faster start**: the SQL editor is minified (456 KB instead of 970 KB, 150 KB
  instead of 233 KB gzipped) and is only downloaded the first time you open the
  SQL view, so the other views no longer load it.
- **SQL history** opens a styled menu instead of the browser's own list. The
  list no longer repeats "History (n)" as its first entry, and a new **Clear
  history** item empties it.
- Smoother scrolling: in infinite-scroll mode the table is no longer laid out
  again on every scroll frame. Cell tooltips are built when you first hover a
  cell, not for every cell drawn, and moving with the arrow keys no longer
  copies the list of loaded rows.
- In infinite-scroll mode, when the first page does not fill the view, the next
  page loads straight away instead of waiting for a scroll.
- The SQL draft and the sidebar width are saved when you pause typing or let go
  of the sidebar edge, not on every key press or mouse move.
- The UI uses your system's font (Segoe UI, San Francisco, Roboto, …) instead
  of the bundled Inter font. The package is about 220 KB smaller and no longer
  ships files under the SIL Open Font License, so it is MIT throughout.

### Security

- **Access token**: the CLI now prints a link with a random token
  (`http://127.0.0.1:5555/?token=…`), new on every start. Without it the page
  and the API answer `401`, so other programs and users on the same machine
  can no longer read your data or run SQL through Studio. Opening the link
  keeps the token in an HttpOnly, `SameSite=Strict` cookie. `--no-token` turns
  it off. The embedded handler takes a `token` option, and
  `createStudioToken()` makes one.
- `createStudioHandler()` warns once when it has no `token` and is not
  read-only, because anyone who reaches the route can then run any SQL. If your
  app already checks every request before it reaches Studio, pass the new
  `authenticated: true` option to say so. `startStudio()` and the CLI don't
  warn.
- An unexpected server error no longer sends its message to the browser. The
  CLI's server answers `Internal error` and logs the details to the console. A
  failure while sending a reply can no longer stop the process, and a result
  that can't be encoded as JSON now gets an error reply instead of a dropped
  connection.
- The server no longer imports Node's `net` module. The `Host` check now asks
  the URL parser whether a host is an IP address, with the same results, so
  security scanners have one less network module to report.
- The README's Security section now says plainly that the SQL view and SQL
  filters run your SQL on purpose, and who should be able to reach Studio.
  SECURITY.md lists 2.1.x as the supported version (it still said 1.2.x).

## [2.1.0] - 2026-12-15

### Added

- **Table info**: a button under the grid that shows the open table in the side
  panel: its row count, columns with their types and keys, its relations and
  the tables that reference it. Click a related table to open it.
- **Table details in the Visualizer**: click a card to see the same details in a
  panel. The card and its relation lines are highlighted, and clicking a related
  table moves the diagram to it. Esc or a click on empty canvas closes the panel.
- Postgres and MySQL simulation databases for contributors. `npm run db:up`
  starts both in Docker, and the Postgres one has extra `billing` and `audit`
  schemas for trying the schema picker. See
  [CONTRIBUTING.md](CONTRIBUTING.md).

### Changed

- **Large tables stay fast**: the grid draws only the rows in view, so it
  holds about 1,000 page elements whatever the number of rows loaded (80,000 for
  5,000 rows before). With 5,000 rows loaded, ticking a row now takes 3 ms
  instead of 875 ms, selecting all takes 5 ms instead of 811 ms and moving with
  the arrow keys takes 2 ms instead of 47 ms. Resizing the window and opening
  the row preview no longer redraw the table. Scrolling, keys, selection and
  copying behave as before.
- The **schema** and **rows per page** pickers open a styled list instead of the
  browser's own. The list works with the arrow keys, Home, End, Enter and Esc,
  and the schema list shows how many tables each schema has. With a single
  schema the picker is disabled.
- Soft shadows set the table, toolbars, sidebar and side panel apart from the
  page, and buttons have a light outline shadow.
- The row preview shows each value in its own box, and the column type after
  it.

### Fixed

- Visualizer: the pointer is now dark with a light edge, so you can see it over
  the white cards and canvas.

## [2.0.3] - 2026-12-12

### Added

- **Row preview**: click a row to see it in full in a panel on the right. The
  panel moves the page over instead of covering it, and you can drag its edge
  to resize it. It shows every column, also hidden ones, with formatted JSON,
  unsaved edits and links to related rows. The toolbar button and Shift+Space
  open it too.
- **Editing in the row preview**: click a value to edit it with the same
  editors as in the grid. Tab goes on to the next field.
- **Fit columns**: a toolbar button that sizes every column to its values, like
  AutoFit in Excel. Double-clicking a column's edge fits only that column.
- **Light and dark theme switch**: the sun or moon button at the bottom of the
  sidebar. Studio remembers your choice. Until you make one, it follows your
  system setting as before.
- The row under the pointer is highlighted across its full width, in tables,
  SQL results and Queries.

### Changed

- New look, modelled on the Minimal UI kit: bolder buttons, soft status
  colours, rounded cards and menus, a shaded table header and a teal colour
  scheme in both themes. Most text is 1px larger.
- New logo in the sidebar, the browser tab and the README.
- The whole UI, including table data, SQL and JSON, now uses the Inter font.
  Digits in tables have equal widths, so numbers still line up. The font comes
  with the package and is served by Studio, so it works offline and the
  Content-Security-Policy is unchanged.
- The Studio views (Visualizer, Console, SQL, Queries) moved from the sidebar
  into a **⋯** menu at the top of it, which leaves more room for tables.
- The sidebar no longer shows row counts, so Studio no longer counts every
  table when it opens. The open table's count is still under the grid.
- Double-clicking a column's edge used to reset its width. To reset widths, use
  **Columns → Reset column widths**, which resets all of them.

### Fixed

- Visualizer: relation labels (`1:n`, `1:1`) no longer cover cards or each
  other, and cards with several relations get the room they need.
- Pinned columns are no longer see-through on every other row.
- Double-clicking a column's edge now works while a column is pinned.
- A request over 10 MiB now gets the "too large" error. Sometimes the
  connection was dropped before the message arrived.

## [2.0.2] - 2026-12-11

### Security

- The release workflow on GitHub Actions can publish with npm provenance.
  Versions 2.0.1 and 2.0.2 were published by hand, so they don't have it.
- The bundled editor no longer reads environment variables. A debug-logging
  check in the SQL parser read `process.env.LOG`.
- Removed a fallback that loaded this package's own copy of `tsx`, which is
  not one of its dependencies. `tsx` and `ts-node` are now loaded only from
  your project.

### Notes

- Some dependency scanners report the deprecated `prebuild-install` package
  for typeorm-studio. typeorm-studio does not install it. It is a dependency
  of `better-sqlite3` 12, which typeorm 0.3 allows as an optional SQLite
  driver, so it is installed only if you add `better-sqlite3` 12 to your
  project yourself. `better-sqlite3` 13 does not use it.

## [2.0.1] - 2026-12-11

### Security

- The bundled editor (`ui/vendor/codemirror.js`) ships unminified, with each
  module's source path in a comment, so it can be reviewed and diffed.
- `typeorm`, `ts-node` and `tsx` are loaded from your project by name instead
  of from computed paths. The only file loaded from a computed path is the
  data source you pass with `-d`.

### Fixed

- A data-source file that is an ES module now loads on Node versions where
  `require()` cannot load ES modules. The `import()` fallback was being
  compiled into another `require()`.

## [2.0.0] - 2026-12-11

This release has breaking changes, marked **Breaking** below.

### Security

- **Breaking: DNS-rebinding protection is now on by default** for the embedded
  handler (`createStudioHandler`) and for the CLI on any address. Before, only
  the CLI on a loopback address checked the `Host` header. A website you
  visited could point its own domain at your machine and run SQL through an
  embedded Studio, or through the CLI with `--host 0.0.0.0`. Studio now answers
  only to `localhost`, `*.localhost`, IP addresses and the names you allow.
  - If you serve Studio under a host name, list it:
    `createStudioHandler(ds, { allowedHosts: ["admin.example.com"] })`, or
    `--allowed-host admin.example.com` on the CLI. An
    entry starting with `.` also allows subdomains. `allowedHosts: "all"`
    turns the check off (only behind a proxy that checks `Host`).
  - Refused requests get a 403 whose message names the option to set.
- **Breaking: the `typeorm` peer dependency is now `^0.3.31 || ^1.0.0`**
  (it was `^0.3.31` in 1.2.2 and `^0.3.0` before). TypeORM releases before
  0.3.31 have published advisories: SQL injection through
  `repository.save`/`update` (GHSA-q2pj-6v73-8rgj, high), SQL injection in
  update/soft-delete `orderBy` on MySQL/MariaDB (GHSA-9ggv-8w38-r7pm) and code
  injection in `migration:generate` (GHSA-2rp8-mm9q-fp49). Upgrade TypeORM in
  your project if npm reports a peer conflict.
- **TypeORM 1.x is supported.** TypeORM 0.3 pins the MongoDB driver to 6.x or
  older, which has a critical advisory (GHSA-qmhq-mh7j-xr7c: SRV records can
  redirect database traffic). MongoDB projects should move to TypeORM 1 with
  `mongodb` 7.8 or newer.
- The UI page sends `X-Frame-Options: SAMEORIGIN`, a Content-Security-Policy
  (`frame-ancestors 'self'`, scripts and connections only from Studio) and
  `Referrer-Policy: no-referrer`, so other sites can't frame Studio to trick
  you into clicking (clickjacking). Every response sends
  `X-Content-Type-Options: nosniff`.
- Downloaded CSV files (table Export and the SQL view's Export CSV) neutralise
  spreadsheet formulas: text starting with `=`, `+`, `-`, `@`, tab or carriage
  return gets a leading `'`. Numbers, JSON exports and clipboard copies are
  unchanged.
- Read-only mode no longer lets anyone reset Query Insights, and the Queries
  view hides its Reset button there.
- A request body over 10 MiB now gets a 413 response instead of a dropped
  connection.

### Added

- **Joined columns.** Show columns of related rows next to each row, as in
  `post LEFT JOIN user`. Open **Columns → Join related columns**, expand a
  many-to-one or one-to-one relation and tick its columns. Relations open into
  their own relations, up to three deep (`author.profile.bio`).
  - Joined columns are read-only and sit after their foreign key.
  - You can sort, filter, pin and search them.
  - They are saved per table, in the URL, in saved views, and in exports and
    copies.
  - The `query` and `export` procedures take `joins: ["relation.column", …]`.
    Filters and sort orders can name the same paths.
  - Up to 24 joined columns at a time. To-many relations can't be joined, and
    MongoDB data sources don't offer joined columns.
- **Export**: download every row that matches the table view's filters, search
  and sort as CSV or JSON, through the new `export` procedure. One export
  stops at 100,000 rows and reports how many rows matched. It is allowed in
  read-only mode, but not with SQL filters.
- **Import**: add rows from a CSV, TSV or JSON file as draft rows to review
  before saving. Headers are matched by column name or property path, unknown
  headers are listed, and generated and managed columns are skipped unless
  you choose to keep them.
- **Duplicate N rows**: copy the selected rows into draft rows, without their
  primary keys or generated and managed columns.
- **Show and hide columns** from a menu in the toolbar, remembered per table.
- **Saved views**: name and reapply a table's filters, sort, search and hidden
  columns. The toolbar shows which saved view is active.
- Escape now closes any open menu or popover and returns focus to its button.

### Changed

- A query that fails now shows its error in place of the rows, with buttons to
  remove SQL filters, clear filters or retry; the failing SQL filter pill turns
  red. Before, the grid read "No rows match the current filters" while the
  error showed briefly in a pop-up.
- Error messages stay until dismissed (they have a close button) and are
  cleared when you switch views. Other notices still fade after a moment.
- Tab now moves out of the grid instead of between cells, so the pager and
  everything after the grid can be reached from the keyboard. Arrow keys
  still move between cells, and Tab in an open editor still saves and moves on.
- On phones the sidebar is a slide-over drawer, and the toolbar names the
  open table. Before, the table list was cut off.
- Column types, NULL and other secondary text use a darker grey that meets
  the WCAG AA contrast ratio (4.8:1, was 2.6:1). Small icon buttons are 26px.
- Number cells open a single-line field that reports invalid numbers (and
  non-whole numbers for integer columns) as you type, with Save disabled until
  the value is valid. JSON is checked as you type too.
- Timestamps are shown in local time (`2026-12-10 09:38:05`), matching the
  date editor, with the UTC value in the tooltip. Copy, export and the stored
  values are unchanged.
- The **→** button in foreign-key cells appears on row hover or focus, and
  relation buttons are lighter. A checkbox outline shows where to select rows.
- The filter button shows the number of applied filters, and "active" toolbar
  buttons use a filled style instead of the keyboard-focus ring.
- **Export** and **Import** are separate, labelled buttons, and **Columns** is
  labelled too. The labels collapse to icons when the toolbar is narrow.
- Saving a view uses an in-app dialog that lists what the view keeps, instead
  of the browser's prompt.
- The sidebar shows each table's row count, and the Studio views use the UI
  font with icons. The SQL view explains its empty results area and shows
  query errors in place. The Visualizer opens at a readable zoom (the fit
  button still fits everything).
- Development setup: `typeorm` 1.1.4, `mongodb` 7.10 and `mssql` 12.8, and
  `pnpm audit` reports no known vulnerabilities. `better-sqlite3` is back on
  12.x (12.11.1), because 13 needs Node 22 and crashed the tests on Node 20;
  pnpm now runs its install script, which downloads the prebuilt binary. This
  brings back the deprecated `prebuild-install` as a development dependency.

### Performance

Measured on 1M rows (Postgres and SQLite). `bench/README.md` has the scripts and results.

- **Paging reuses the total.** Moving between pages, changing the page size, infinite scroll
  and re-sorting no longer recount every matching row. The count is over 90 % of a page's cost:
  on Postgres, p50 falls from 27 ms to 1.9 ms. Refresh, edits, filters and search still count.
  The `query` procedure takes `count: false`.
- **Joined columns are joined after paging**, so only the rows shown are joined: a deep page
  went from 1.1 s to 45 ms. The row count joins only what its filter or search needs:
  368 ms → 18 ms on SQLite.
- **Exports count once and page by key** in the default order: 100k rows with two joined
  columns went from 10.9 s to 0.9 s on Postgres, and from 8.5 s to 0.3 s on SQLite.
- **Infinite scroll appends rows** instead of rebuilding the grid: 1.7 s → 0.35 s per append
  with 3,000 rows loaded. The grid also no longer forces a layout after each render.
- **Sorting adds the primary key as a tie-breaker**, so pages sorted by a column with repeated
  values never repeat or skip rows.

## [1.2.3] - 2026-12-09

### Changed

- The README shows a Snyk vulnerability badge. No code changes.

## [1.2.2] - 2026-12-06

### Changed

- Development dependencies updated: `@codemirror/commands` 6.11.2,
  `@codemirror/lint` 6.9.8, `@codemirror/view` 6.44.2, `@types/node` 26.6.11,
  `mysql2` 3.26.1 and `better-sqlite3` 13.2.0.
- The `typeorm` peer dependency range is now `^0.3.31` (was `^0.3.0`).
- pnpm only runs install scripts for `esbuild`.

### Security

- Fixed advisories in development dependencies, reported by `pnpm audit`:
  - `glob` 10.5.0 (absolute `ignore` pattern bypassed when the path contains
    braces; `AbortSignal` cancellation bypass) is now required to be 14.0.6
    or later.
  - `minimatch` 9.0.9 (denial of service through globparts amplification;
    `minimatch.escape()` output matching more or less than the literal input)
    is now required to be 11.0.8 or later.
- Dropped the deprecated `prebuild-install` by moving to `better-sqlite3` 13.
- These packages are only used while developing and testing Studio and are not
  shipped. The published package depends only on `reflect-metadata`, so users
  were not affected.

## [1.2.1]

### Removed

- The AI assistant ("Ask AI" in the filter menu and the SQL view), the `ai`
  procedure, the `ai` handler option and the `askAi` export. Studio no longer
  has `@anthropic-ai/sdk` as an optional peer dependency.

### Fixed

- Saving an edit to a row that was deleted in the meantime now reports "Row no
  longer exists" on every TypeORM 0.3 release. Early 0.3 versions failed with
  `repo.exist is not a function`.

## [1.2.0] - 2026-11-22

### Changed

- Requires Node.js 20 or later.
- `@anthropic-ai/sdk` is no longer installed automatically. It is now an
  optional peer dependency: install it yourself to use the AI assistant.
- The package now has an `exports` map. Import from `typeorm-studio`;
  deep imports such as `typeorm-studio/dist/adapter` are no longer allowed.
- The UI's files are served gzip-compressed with ETags, so reloads re-use the
  browser's copy instead of downloading about 590 KB again.
- Query Insights does its SQL parsing once per distinct statement instead of on
  every query, which lowers the overhead on your app's own queries.
- Column type detection, entity lookups and the table metadata sent to the UI
  are computed once and reused.

### Fixed

- The MongoDB example's `objectId` column no longer fails the TypeScript check.
