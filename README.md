<img src="ui/logo.svg" width="72" alt="" />

# TypeORM Studio

[![npm version](https://img.shields.io/npm/v/typeorm-studio)](https://www.npmjs.com/package/typeorm-studio)
[![Socket security](https://socket.dev/api/badge/npm/package/typeorm-studio)](https://socket.dev/npm/package/typeorm-studio)
[![Unpacked size](https://img.shields.io/npm/unpacked-size/typeorm-studio)](https://www.npmjs.com/package/typeorm-studio)
[![Snyk vulnerabilities](https://snyk.io/test/npm/typeorm-studio/badge.svg)](https://security.snyk.io/package/npm/typeorm-studio)
[![npm downloads](https://img.shields.io/npm/dm/typeorm-studio)](https://www.npmjs.com/package/typeorm-studio)
[![Dependencies](https://img.shields.io/badge/dependencies-npmgraph-blue)](https://npmgraph.js.org/?q=typeorm-studio)
[![License: MIT](https://img.shields.io/npm/l/typeorm-studio)](LICENSE)

A visual editor for **TypeORM** projects that works like Prisma Studio. Point it
at your `DataSource`, and you can browse, filter, edit and link through your
data in the browser. It also has a schema visualizer, an operations console, a
SQL editor and live query insights.

![TypeORM Studio data grid](docs/screenshot.png)

The UI follows Prisma Studio's layout and interactions, but the code, name and
logo are this project's own.

## Requirements

- Node.js 20 or later. Bun and Deno work too (checked by hand with Bun 1.5 and Deno 2.9), in your application and
  as `bunx --bun typeorm-studio …` or `deno run -A npm:typeorm-studio …`
- TypeORM 0.3.31 or newer, or TypeORM 1.x (a peer dependency: Studio uses your
  project's copy). Older 0.3 releases have known SQL-injection advisories.
- For a `.ts` data source: `ts-node` or `tsx` installed in your project

## Supported databases

| Database | Status |
|---|---|
| SQLite (`better-sqlite3`) | Tested end to end |
| SQLite (`sql.js`) | Covered by the test suite |
| PostgreSQL | Tested end to end (11 to 18) |
| MariaDB | Tested end to end (10.6 to 12, through the MySQL driver) |
| MySQL | Covered by the test suite (5.7 to 9) |
| SQL Server | Covered by the test suite (2019 to 2025) |
| MongoDB | Covered by its own test suite (4.4 to 8), with some differences (below) |

Oracle (23ai, through `oracledb`) and CockroachDB (24.3 and 26.4) work too, without the
Objects view, and so does SQLite through `sqlite3`, though its SQL results show
only one of several columns with the same name. These were checked by hand. In
Oracle's scripts, a line with only `/` ends a PL/SQL block. TiDB works
through the MySQL driver, and YugabyteDB through the PostgreSQL one. Other databases TypeORM supports may work, but are untested.

PostgreSQL may be behind PgBouncer, also in transaction mode. The page is
checked in Firefox and in the engines of Chrome, Edge and Safari.

**MongoDB** gets a mongosh-style console instead of the SQL editor (for
example `db.users.find({ age: { $gt: 30 } }).sort({ name: 1 })`; mongosh's
`count()`, `find(…).count()`, `getIndexes()`, `.explain()`, `db.getName()` and
`db.getCollectionInfos()` work too), and raw
filters take a MongoDB query document instead of a SQL `WHERE` clause. The
Queries view, the Objects view and schema drift are not available for MongoDB.
Typed values inside `json` and `array` fields are shown and edited as MongoDB
Extended JSON, such as `{"$oid": "…"}` and `{"$date": "2024-05-06T07:08:09Z"}`.
Mark ObjectId reference fields with `@Column({ type: "objectId" })` so Studio
edits and filters them as ObjectIds. The row preview shows when each ObjectId
was made (the time it carries in its first 4 bytes).

## Features

### Tables (the Prisma Studio grid)
- **Command palette** (Ctrl/⌘+K, or **Jump to…** in the ⋯ menu): one search
  box for every table (in every schema), the other Studio views, the saved
  views of the open table and common actions (insert row, refresh, fit
  columns, table info, dark theme). The closest name comes first.
- **Sidebar**: a schema picker (each schema with its number of tables) and a
  searchable table list with each table's row count (in the search box **Enter**
  opens the first match and **↓** moves into the list; arrows, Home and End move
  between tables). The pin next to a table keeps it at the top of the list
  (remembered per database in this browser). **Right-click** a table for Open,
  Open in new tab, Query in SQL (its first 100 rows, written for your database),
  Show in Visualizer and Copy name. You can collapse and resize it. The
  **⋯** button at the top switches between the Studio views
  (Tables, Visualizer, Objects, Console, SQL, Queries). The sun or moon button at the
  bottom switches between the light and dark theme, and **Compact rows** in the
  **⋯** menu makes the grid's rows shorter (30 px instead of 40) to fit more on screen.
- **Toolbar**: sidebar toggle, row search that expands in place, filter menu,
  **Insert row** and refresh. Context buttons appear when needed:
  - **Save N rows** and **Discard edits** while you have pending edits;
  - **copy as** (CSV, JSON, Markdown, TSV, or SQL `INSERT` statements written
    in your database's dialect, ready for a seed or migration script),
    **Edit N rows**, **Duplicate N rows** and **Delete N rows** while rows are
    selected, and **Compare** with exactly two: the rows side by side, column by
    column, with the differences marked. **Edit N rows** picks a column and opens
    its usual editor; the value is staged in every selected row, to save or
    discard with the other edits.
  - On the right: **Views** (saved views), **Columns**, **Export** and
    **Import**. On a narrow toolbar these shrink to icons.
  - The filter button shows how many filters are applied.
  - **Auto** (clock button) reloads the rows every 5, 10 or 30 seconds or every
    minute, to watch a table change. It waits while you have unsaved edits, an
    editor or menu open, rows selected, or the tab hidden. It always starts off.
- **Column headers** show `name type`. The type is the database's own name
  (`int4`, `varchar`, `timestamp`, `user_role_enum`…). Headers also show a key
  icon for primary and foreign keys and a red `*` for required columns. On
  hover you get **values**, **pin** (column sticks to the left) and **sort**
  (Shift adds a second sort). **Values** shows, under the current filter and
  search, the row count, nulls, distinct values, the range and the 10 most common
  values with their share. Click one to filter on it. It runs under the same
  5 s limit as search. **Right-click** a header for its menu: sort ascending or
  descending, add it to or remove it from a multi-column sort, filter by it,
  pin, fit its width, hide it, or copy its name (Shift+right-click keeps the
  browser's menu). Primary keys come first, then columns in alphabetical order.
- **Filters**: pick a column from a searchable menu, then an operator from
  grouped lists (comparison, text, list: *is one of* / *is not one of*, null
  checks). The negative operators (*does not contain*, *is not one of*) keep
  rows where the column is NULL. Each filter becomes a
  **pill** with column, operator, value, ✓ and ✕. For boolean and enum
  columns the value box suggests the values the column can hold. Click the
  join between two pills to switch it between AND and OR. With two or more
  filters, **Clear all** at the end of the bar removes them all.
  - **Is between** takes `low..high`, both ends included, for numbers, dates
    and text. Leave one end out for an open range: `100..` or `..2026-01-31`.
  - **Is empty** / **Is not empty** treat NULL and `''` alike for text (on
    MongoDB also a missing field). For other types they mean Is null / Is not null.
  - **SQL WHERE clause** pills take a raw expression.
  - On a datetime column, a plain date such as `2026-01-31` means that whole
    day, as the grid shows it: *=* matches the day, *>* starts after it,
    *<=* includes it. A full timestamp is compared as a moment.
  - **Relative dates**: on date and datetime columns a value can be `now`,
    `today`, `yesterday` or `tomorrow`, optionally with an offset in `min`, `h`,
    `d`, `w`, `mo` or `y`, for example *createdAt ≥ `today-7d`* or
    *expiresAt < `now+2h`*. Saved views and shared links that use them stay
    current. Days start at midnight in the time zone that the grid shows.
- **Search** across text columns, with matches highlighted. A slow search is
  cancelled after 5 s.
- **Cell editors** open in a popover under the cell:
  - text: Enter saves, Shift+Enter adds a new line;
  - number: a single-line field that says as you type when the value isn't a
    number (or isn't a whole number, for integer columns);
  - JSON: checked as you type; **Format** (Shift+Alt+F) indents it without
    rewriting numbers or escapes, and a save that fails puts the caret where
    the JSON goes wrong;
  - true/false and enum: a pick list;
  - dates: a picker that edits in local time (or UTC, see below), with **Now**;
  - foreign keys: the rows of the referenced table, each with its key and name
    (its `name`, `title`, `label`, `email`… column). Type to search them, then
    pick one with the arrow keys and Enter, or click it.
  - Every editor has **Esc** to cancel and **Set NULL** for nullable columns.
- **Row counts** beside the table names come from the database's catalog, so
  they cost no table scan. Estimates show as `~1.2k`. SQLite counts exactly, and
  so does the open table once its unfiltered page loads. They refresh after
  you save or delete rows.
- **Edits are staged** (yellow) and saved together in one transaction.
  MongoDB has none here: if one document can't be saved, Studio puts the others
  of that save back as they were.
  After a save, **Undo** in the toast (or Ctrl/⌘+Z in the grid) puts the
  edited cells back to their earlier values and deletes the rows that save
  inserted. It covers the last save on the open table; deletes can't be undone.
  **Review** lists every staged change before you save: new rows with their
  values, and each edited cell as old → new, with a button to put any one back.
- **Insert row** adds a draft row at the top. Each cell shows what will be
  stored if you leave it alone: `(default value)`, `NULL` or `(empty string)`.
- **Generate sample rows** (the arrow beside **Insert row**) adds up to 500 draft
  rows of plausible values: by column name (emails, names, URLs, titles, phone
  numbers…) and type (numbers, dates, booleans, enum values, JSON). Foreign keys
  point at rows that exist, and keys, generated and managed columns are left to
  the database. Review them, then save.
- **Spreadsheet keys**: arrow keys, Home/End and PageUp/PageDown move
  between cells. Tab moves out of the grid (inside an open editor it saves and
  moves to the next cell). Typing or Enter starts an edit, Space flips true/false,
  Delete sets NULL, and Shift with any of those keys selects a range;
  **Ctrl/⌘+A** selects every loaded cell. Click a column header (or press
  Ctrl+Space) to select the column's loaded rows; Shift+click stretches the
  selection over more columns. **Ctrl/⌘+C** and
  **Ctrl/⌘+V** copy and paste ranges as TSV, to and from spreadsheets; with
  rows ticked, Ctrl/⌘+C copies those. Paste
  several lines into an inserted row to add one new row per line; a header line
  maps values to columns by name.
  While a range is selected, the footer shows how many cells and values it
  holds and, over its numbers, the sum, average, min and max (click to copy).
  **Ctrl/⌘+Z** undoes the last unsaved change (an edit, a paste, a Delete
  over a range, an inserted or removed draft row), one step at a time;
  **Ctrl/⌘+Shift+Z** or **Ctrl/⌘+Y** redoes it.
  **Ctrl/⌘+Enter** on a foreign-key or relation cell follows it, like its
  arrow button.
- **Cell menu**: right-click a cell (or press Shift+F10 or the menu key) to
  keep only the rows with that value, or leave them out; for an empty cell, to
  keep only the rows where it is null or not null. The menu also copies the
  value, the selected cells or the row as JSON, edits the cell, sets it to
  NULL and opens the row a foreign key points to. Dates, JSON and binary values
  aren't offered for = filters, because an exact match on them is unreliable.
  Shift+right-click still opens the browser's own menu.
  **Ctrl/⌘+D** fills down: the top cell of each selected column is copied
  into the selected cells below it, as staged edits.
- **Rows**: click the left gutter (a checkbox appears on hover) to select a
  row; Shift+click selects a range.
- **Fit columns**: the **Fit** button sizes every column to its header and the
  longest value loaded, like AutoFit in Excel. Double-click a column's right
  edge to fit only that one, or drag it to set your own width. **Columns →
  Reset column widths** goes back to the default.
- **Row preview**: click a row to open it in full beside the table (or use the
  panel button in the toolbar, or **Shift+Space**). The page makes room
  for it instead of being covered, and you can drag its edge to resize it. It
  shows every column in full, also the hidden ones, with formatted JSON, unsaved
  edits and links to related rows with how many there are, and follows the
  row you click or move to.
  Click a value to edit it with the same editors as in the grid; **Tab** goes
  on to the next field. Edits are staged until you save, like those in the grid.
  The link button copies a link to the row: it opens the table filtered to that
  row's primary key, with the row in the preview.
- **Table info**: the button under the grid shows the open table in the same
  panel: its row count, columns with types and keys, its relations, the
  tables that reference it, and its indexes and constraints as the database
  has them. Click a related table to open it.
- **Comments**: `@Entity({ comment })` and `@Column({ comment })` show up in
  Table info, under the field name in the row panel, and in the column header's
  tooltip. A commented column's name has a dotted underline.
- **Relations**: the **→** button in a foreign-key cell (shown when you hover
  over or focus the row) opens the referenced row. The arrows are links:
  Ctrl/⌘+click or middle-click opens the related rows in a new tab. Hovering a
  foreign key, or previewing its row, names the row it points at
  (`6 → user: Donald Knuth`), from that row's `name`, `title` or similar text
  column. Columns for the "many" side of a relation (for example `posts` on
  `user`) have a **→** that opens the related rows, with the filter shown as a
  pill.
- **Joined columns** (`post LEFT JOIN user`): **Columns → Join related
  columns** lists the table's many-to-one and one-to-one relations. Expand one
  and tick the columns to show, for example `author.name` and `author.email`
  on `post`. Relations open into their own relations too, up to three deep
  (`author.profile.bio`).

  ![Joined columns](docs/screenshot-joined.png)

  - Joined columns sit right after the foreign key they come through, tinted
    and marked with a link icon. They are read-only: edit them in their own
    table.
  - Each relation is a `LEFT JOIN`, so rows with no related row stay and show
    `NULL`.
  - You can sort, filter and pin them like any column, and search covers them.
  - They are kept per table, in the URL (`join=author.name`), in saved views,
    and in exports and copies.
  - Not available for MongoDB.
- **Pagination** (first, previous, page number, rows per page, next, last) or
  an **infinite scroll** toggle. The rows per page you pick last apply to
  links that don't set their own.
- **Large tables**: the grid draws only the rows in view, so scrolling,
  selecting and moving around stay quick with thousands of rows loaded.
- **Typed values**: booleans, JSON and column transformers appear as your
  entities see them. Timestamps are shown in your local time
  (`2026-12-10 09:38:05`), with the UTC value in the cell's tooltip. **Show
  times in UTC** in the **⋯** menu shows and edits them in UTC instead, with
  local time in the tooltip.
- **Masked columns**: values of columns the entity marks `select: false`, such
  as password hashes, show as `••••••` in the grid, the row preview, tooltips,
  the column's values, comparisons and the review of staged changes,
  so they aren't on screen by accident. The eye in the column header shows them
  until you reload the page. This only covers the display: the values still reach
  the browser, opening a cell's editor shows its value, and copies, exports and
  the SQL view contain them.
- **Errors stay visible**: a query that fails (for example a SQL filter naming
  a column that doesn't exist) shows its message in place of the rows, with
  buttons to remove the SQL filters, clear all filters, or retry, and the
  failing filter pill turns red. Error messages stay until you dismiss them.
- **Contrast themes** of Windows work: icons, selections and unsaved changes show in the theme's colours.
- **Phones**: the sidebar is a drawer that opens from the toolbar button and
  closes once you pick a table.
- **Duplicate rows**: copies the selected rows into draft rows. Primary keys,
  generated columns and create/update dates are left out, so the database fills
  them in when you save.
- **Reopens where you left off**: a link without a table (the one the CLI
  prints, say) opens the table you had open last in that database.
- **Ctrl/⌘+F** (or **/** outside the grid) opens the table search, which
  searches every row, not just the ones on screen. Press Ctrl/⌘+F again in the
  search box for the browser's own find.
- **Lock edits** (in the ••• menu) makes the tables read-only in your browser,
  per database: no editing, pasting, inserting, importing or deleting until you
  unlock. Handy on a production database. It is not a security setting: the
  SQL view still runs what you type, and `--read-only` is the server-side lock.
- **Show and hide columns** from the eye menu. The choice is remembered per
  table, like pinned columns and widths. On wide tables, type to find a
  column, then **Show only these columns** to hide the rest.
- **Column order**: drag a column's header onto another to move it. The eye
  menu switches between the key first then A–Z (the default) and the order the
  entity declares, which also undoes a dragged order. The row preview, copy and
  export follow the same order. It is remembered per table.
- **Saved views**: save the current filters, sort, search and hidden columns
  under a name (the dialog lists what will be kept), then reapply them from the **Views** menu. The button shows the
  view you're on. Views are kept per table and database in the browser's local storage.
- **Export** every row that matches the current filters, search and sort (not
  just the page you see) as CSV or JSON, with all columns, or only the columns
  you haven't hidden. **CSV for Excel** adds a UTF-8 byte-order mark, so Excel
  shows accents and other non-ASCII text correctly. Files have whole values,
  such as the microseconds that the grid leaves out. One export stops at
  100,000 rows and says so.
- **TypeORM code**: **Export → TypeORM find() code** writes the table's filters,
  sort order and page as a `repository.find({ where, order, relations, skip,
  take })` call, ready to paste into your app. OR filters become an array of
  `where` objects, foreign-key and joined columns nest under their relation, and
  what `find()` can't express (SQL clauses, search across columns) is listed in
  comments. SQL databases only.
- **Open this page's query in SQL** (in the Export menu, SQL databases) puts the
  SELECT behind the page you see, with your filters, search, sort, joined
  columns and page written in as values, into the SQL view to edit or run.
- **Import** a CSV, TSV (header row first) or JSON (array of objects) file.
  Headers are matched to columns by database name or property path, and Studio
  lists any it ignores. Files from Excel work as they are: with commas,
  semicolons or tabs, in UTF-8, UTF-16 or Windows-1252. Rows are added as **draft rows**, so you can review and
  edit them before **Save** writes them in one transaction. Empty cells use the
  column's default, and `NULL` sets a nullable column to NULL. Values for
  generated and managed columns (such as an auto-increment `id`) are skipped
  unless you choose to keep them. Up to 5,000 rows per file.
- **No silent overwrites**: when you save an edit, Studio checks that the
  cells you changed still hold the values you loaded. If someone (or your app)
  changed one of them since, nothing is saved: Studio names the rows and columns
  and asks whether to overwrite them or keep your edits unsaved while you
  refresh. The check reads and locks the rows in the save's transaction where
  the database can lock them.
- **Writes go through TypeORM repositories**, so subscribers, generated values,
  create/update date columns, cascades and transformers apply (TypeORM has no
  transformers on MongoDB).

### Visualizer
![Visualizer](docs/screenshot-schema.png)
- An entity diagram laid out top-down along foreign keys, with a Primary Key /
  Nullable / Foreign Key legend and `1:n` / `1:1` labels.
- Pan by dragging, zoom with the wheel or the +, − and fit buttons, and drag
  cards to rearrange them. Double-click a card, or use its ↗ button, to open
  the table.
- **Table details**: click a card to see its columns, relations, the tables
  that reference it, and the indexes and constraints (primary key, unique,
  check, exclusion) the database actually has, in a side panel. The card and its lines are highlighted,
  and clicking a related table moves the diagram to it. Esc closes the panel.
- **Find**: type in the find box (or press Ctrl/⌘ + F) to dim every card
  whose table and column names don't match. Matching columns are marked.
  Enter selects the next match and moves the diagram to it (Shift+Enter goes
  back), and Esc clears the box.
- **Export**: save the diagram as **SVG** (vector, for docs and design
  reviews) or **PNG** (2×), drawn as it's laid out on screen and in the
  current theme.
- **Schema drift**: the SQL that `synchronize` would run to make the database
  match your entities (computed, never executed), plus which migrations have
  run.

### Objects
![Objects](docs/screenshot-objects.png)
What lives in the database besides tables, read from its catalog:

| Database | Objects |
|---|---|
| PostgreSQL (11+) | Views, materialized views, procedures, functions, triggers, sequences, types, extensions |
| MySQL, MariaDB | Views, procedures, functions, triggers, events; sequences on MariaDB |
| SQL Server | Views, procedures, functions, triggers, sequences, types, synonyms, assemblies |
| SQLite | Views, triggers |

- **Find** an object by name, type or schema, and see its definition, parameters
  and properties. An assembly shows its files and the procedures that use it.
- **New** starts from a template. The name, schema and table fields and the
  statement stay in step.
- **Edit** changes an object in place where the database can (`CREATE OR
  REPLACE`, `CREATE OR ALTER`). Otherwise Studio drops it and creates it
  again, and says so first. If the new version fails, the old one stays. On
  MySQL, which can't roll this back, Studio tries a routine under a temporary
  name first, and restores a trigger or event if the new version fails. An
  object that changed since you opened it isn't overwritten.
- **Run** a procedure or function from a form with one field per parameter. You
  see every result set (up to 1,000 rows each), the output parameters, the rows
  it changed, its messages (PostgreSQL notices, T-SQL `PRINT` and `RAISERROR`,
  MySQL warnings) and, on SQL Server, the return code.
  - Each field checks its value as you type: whole numbers, numbers, booleans,
    dates, JSON and UUIDs. Enter moves to the next field; only the **Run**
    button runs.
  - What it changes is kept, so Studio asks first, unless the database itself
    stops it from changing data (immutable and stable PostgreSQL functions, SQL
    Server functions).
  - **Roll back when done** (PostgreSQL and SQL Server) runs it in a
    transaction and rolls that back, to try it without keeping anything.
  - **Cancel** asks the database to stop it. `--run-timeout` stops every run
    after a time.
  - The last values you ran it with are kept in your browser.
- **Insert call** writes the `CALL`, `EXEC` or `SELECT` that runs a procedure
  or function into the SQL view, with the values of the Run form once you have
  opened it, for you to check and run.
- **Drop** shows the statement before it runs. On PostgreSQL it can also drop
  what depends on the object.

Read-only mode shows objects but can't change them.

### Console
![Console](docs/screenshot-console.png)
A log of every operation Studio performs: query, insert, update, delete, raw
SQL. Each entry shows the exact SQL, its parameters and how long it took.
Search finds operations by procedure, SQL, parameters or error text, **Errors
only** keeps the ones that failed or ran a failing statement, and **Download**
saves the operations shown as JSON. A statement without parameters opens in the
SQL (or Query) view with one click.

### SQL
![SQL](docs/screenshot-sql.png)
- A CodeMirror editor with highlighting for your database's dialect and
  autocomplete of your tables and columns, and the names of views, procedures
  and functions.
- **Live error checking**: each statement is EXPLAINed, which never executes it.
- **Run SQL** (Ctrl/⌘+Enter) runs everything, or just the selection. A
  script runs statement by statement on one connection, so `SET`, variables
  and temporary tables carry over, and you see each statement's rows or how
  many rows it changed. A statement that fails stops the script. SQL Server
  runs the text in batches, which `GO` lines end, and shows every result set;
  on MySQL and MariaDB `DELIMITER` lines work. Each run has a session of its
  own, so nothing it sets reaches your application's connections or the next
  run (SQLite has only one connection). If a script leaves a transaction open,
  Studio rolls it back and says so.
  **Shift+Ctrl/⌘+Enter** runs the statement under the cursor and selects it,
  so in a file of several statements you can run one without selecting it.
- **Stop** appears while a statement runs, and asks the database to cancel it
  (PostgreSQL, MySQL, MariaDB, SQL Server). The rest of the script doesn't run;
  what came before it stays, unless that is in a transaction, which is rolled back.
- **Explain** shows how the database would run each statement (or each one in
  the selection) without running it: the plan as text on PostgreSQL, MySQL and
  SQL Server, as a tree on SQLite, and as a table on MariaDB.
  - **Analyze** (PostgreSQL, MySQL, MariaDB) runs each statement to measure it,
    with actual times and row counts, in a transaction that is rolled back.
    Studio asks first. MySQL analyzes only `SELECT` and multi-table `UPDATE`
    and `DELETE`; for other statements it shows the estimated plan.
- **Format** (Shift+Alt+F) lays the script, or just the selection, out on
  several lines in your database's dialect. Keyword case and comments are kept,
  Ctrl/⌘+Z undoes it, and SQL it can't parse is left as it is.
- **Parameters**: write `:name` in a query (`WHERE views > :min`) and Run asks
  for the values, remembered by name. They are bound by the driver, never pasted
  into the SQL. A number goes as a number, `NULL` as NULL, anything else as text.
  `::casts`, strings and comments are left alone.
- A history. Opening a statement from another view keeps your draft in the
  history.
- Click a result column's header to sort the result (again to reverse, a third
  time for the statement's own order; NULLs stay last). **Export** downloads the
  result as CSV or JSON, or copies it as TSV or Markdown, in the sorted order.
- **Chart**: a result with numeric columns can be drawn instead of listed:
  columns against a text column, a line against dates or numbers (dots when
  they repeat), up to three numeric columns on one axis. **Table** goes back.
- Saved queries: <kbd>Ctrl/Cmd</kbd> + <kbd>S</kbd> (or **Save current query…**
  in the History menu) names the editor's query and keeps it until you delete it.
  The History menu lists saved queries above recent ones, searches both as you
  type, and removes single entries. Clearing the history keeps saved queries.
- **Files**: open a `.sql` file (`.js` for MongoDB) with the upload button or
  by dropping it on the editor. Download the editor's text with the download
  button or Ctrl/⌘+Shift+S; it keeps the name of the file you opened. Files over
  5 MB are refused.

### Queries
![Queries](docs/screenshot-insights.png)
Every statement that goes through the DataSource, grouped by shape. You see
calls, total, average, median (p50), 95th percentile (p95, of the last 256
calls) and maximum time, rows returned and errors. Click a column to sort by
it, tick **Errors only** to see failing statements, and **Export CSV** to
download what is shown. Your app's own traffic appears when Studio is embedded
in your app (see below). Click a statement to open it in the SQL view.

### Keyboard shortcuts

Press <kbd>?</kbd> anywhere outside a text field (or choose **Keyboard
shortcuts** in the ••• menu) to list the shortcuts of the grid, the cell
editor, the SQL editor, the Visualizer and the Objects list.

## Usage

### CLI

```bash
npm i -D typeorm-studio
```

```bash
npx typeorm-studio -d src/data-source.ts
```

Open the link it prints, `http://127.0.0.1:5555/?token=…`. The token is new on
every start and keeps other programs and users on your machine out of Studio.

| Flag | |
|---|---|
| `-d, --dataSource <path>` | File that exports a `DataSource` (default, named or `module.exports = …`), as with the TypeORM CLI |
| `-p, --port <n>` | Port. Without it, Studio uses `5555` or, if that is taken (say, by another Studio), the next free port up to `5564`, and says so. A port you give is used as is, or Studio stops with a clear message. `0` picks any free port. |
| `--host <host>` | Bind address (default `127.0.0.1`). Studio warns when this is not a loopback address. |
| `--allowed-host <name>` | Also answer to this host name (repeatable, or comma-separated). `localhost`, `*.localhost` and IP addresses always work; `.example.com` also allows its subdomains. See [Security](#security). |
| `--read-only` | Disable edits, SQL filters, the SQL view, and creating, editing, dropping and running database objects |
| `--no-token` | Don't require the access token. Anyone who can reach the port can then use Studio. |
| `--run-timeout <s>` | Stop a procedure or function run from the Objects view after this many seconds (default: no limit) |
| `-o, --open` | Open Studio in your browser once it is up, token included. Set `BROWSER` to use another program, or `BROWSER=none` to skip it. |
| `-v, --version` | Print the version |

Opening Studio leaves your schema as it is: like the TypeORM CLI, it turns off
`synchronize`, `migrationsRun` and `dropSchema` of the data source, except for an
in-memory SQLite database. See what `synchronize` would change under **Schema
drift** in the Visualizer.

`.ts` data sources load with `ts-node` when it is installed (it emits the
decorator metadata TypeORM uses to infer column types), otherwise with `tsx`.
Paths of your `tsconfig.json`, such as `src/users/user.entity` in a NestJS project,
work with tsx, and with ts-node when `tsconfig-paths` is installed too.
With tsx, give columns explicit types and use `Relation<T>` for circular
relations. ES module projects (`"type": "module"`) work with both.
With TypeScript 7, which `ts-node` can't compile with, install Microsoft's
`@typescript/typescript6` next to it: Studio lets `ts-node` use that.

### Embedded in your own server (also shows your app's queries)

```ts
import express from "express";
import { createStudioHandler } from "typeorm-studio";
import { AppDataSource } from "./data-source";

const app = express();
app.use("/admin/studio/", createStudioHandler(AppDataSource));
```

In NestJS, with the data source of `@nestjs/typeorm`:

```ts
import { DataSource } from "typeorm";
import { createStudioHandler } from "typeorm-studio";

const app = await NestFactory.create(AppModule);
app.use("/admin/studio/", createStudioHandler(app.get(DataSource)));
```

In Fastify, with [`@fastify/middie`](https://github.com/fastify/middie):

```ts
await app.register(middie);
app.use("/admin/studio/", createStudioHandler(AppDataSource));
```

Anything else that gives you Node's request and response works too: the handler is
a plain `(req, res)` function, and takes the path after the one it is mounted at from
`req.url`.

If your app is bundled, leave `typeorm-studio` out of the bundle, since it brings the
files of its page along: `--external:typeorm-studio` in esbuild, `externals` in webpack,
`serverExternalPackages` in Next.js.

You can mount it before your app calls `AppDataSource.initialize()`: a request that comes
early waits a moment for it.

It works before or after `express.json()`. After it, that parser's size limit
(100 kB unless you set one) also applies to what you save in Studio, so mounting
Studio first is better.

Options: `readOnly`, `insights` (default `true`), `dbObjects` (default
`true`, the Objects view), `runTimeoutMs` (default: no limit), `allowedHosts`,
`token`, `authenticated`.

Studio uses your data source's own connection pool. Its reads take half of the
pool at most, so that a slow query or a locked table can't leave your app
without a connection.

Put your app's own authentication in front of the handler, or pass a `token`
(for example from `createStudioToken()`). With a token, open the page once as
`/admin/studio/?token=<token>`; Studio keeps it in an HttpOnly cookie. API
clients can send it in an `x-studio-token` header instead.

A handler with no `token` that is not `readOnly` prints a warning once when it
is created, because anyone who reaches the route can run SQL. If your app
already checks every request before it reaches Studio, pass
`authenticated: true` to say so. It only stops the warning:

```ts
app.use("/admin/studio/", requireAdmin, createStudioHandler(AppDataSource, { authenticated: true }));
```

If Studio is reached under a host name (for example
`https://admin.example.com/admin/studio/`), list that name, or `.example.com`
for every subdomain:

```ts
app.use("/admin/studio/", createStudioHandler(AppDataSource, { allowedHosts: ["admin.example.com"] }));
```

Without it, requests for that name get a 403 that names the option. Pass
`allowedHosts: "all"` to switch the check off, but only behind a proxy that
already checks the `Host` header.

A proxy in front of Studio should pass on the browser's `Host` header. In nginx:

```nginx
location /admin/studio/ {
  proxy_pass http://127.0.0.1:5555/;
  proxy_set_header Host $http_host;
}
```

### Programmatic

```ts
import { createStudioDispatcher } from "typeorm-studio";
import { AppDataSource } from "./data-source";

await AppDataSource.initialize();
const studio = createStudioDispatcher(AppDataSource);
const answer = await studio({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 20 });
if (answer.ok) console.log(answer.result, answer.queries);
else console.error(answer.error.message);
```

## Security

Studio can read and change everything the DataSource can reach. Running SQL is
part of what it does: the SQL view sends your statements to the database as
written (the `raw` procedure), and SQL filters add your expression to the
query's `WHERE`. Security scanners report this as a risk, and they are right
that it is one if untrusted people can reach Studio. So only you, or people you
trust with the database, should be able to open it. It protects you in these
ways:

- **Localhost only by default**: the CLI binds to `127.0.0.1`.
- **Access token**: the CLI prints a link with a random token, new on every
  start. Without it, the page and the API answer `401`, so other programs and
  other users on the same machine can't read your data or run SQL through
  Studio. Opening the link stores the token in an HttpOnly, `SameSite=Strict`
  cookie.
- **DNS rebinding is blocked everywhere**: the CLI and the embedded handler
  only answer to `localhost`, `*.localhost`, IP addresses and the names you
  list in `allowedHosts` / `--allowed-host`. Without this, a website you visit
  could point its own domain at your machine and use Studio as if it were you.
- **No cross-site requests**: the API only accepts same-origin
  `application/json` requests. A page on another site cannot forge a request
  to your Studio.
- **No framing by other sites**: the page sends `X-Frame-Options: SAMEORIGIN`
  and a Content-Security-Policy (`frame-ancestors 'self'`, scripts and
  connections only from Studio itself), which blocks clickjacking and limits
  what injected content could do.
- **CSV exports are safe to open in spreadsheets**: in downloaded CSV files,
  text that starts with `=`, `+`, `-` or `@` gets a leading `'`, so Excel and
  Sheets show it instead of running it as a formula. Numbers, JSON exports and
  clipboard copies are unchanged.
- **Injection-safe queries**: values are always bound as parameters, and
  table and column names are checked against your entity metadata.
- **SQL filters** must be a single expression, with no `;` and no comments.
- **Error checking never runs your SQL**: statements are only EXPLAINed (in a
  transaction that is rolled back on Postgres and MySQL), and anything that
  could hide a second statement is skipped.
- **`--read-only`** turns off writes, SQL filters, the SQL view, resetting
  Query Insights, and creating, editing, dropping and running database objects. The code
  of procedures, functions and views stays visible. If the people using Studio
  shouldn't see it, pass `dbObjects: false`.

- **Errors stay on the server**: in the CLI and `startStudio`, an unexpected failure answers
  `Internal error` and is logged to the console, instead of sending its
  message (which can hold driver or file details) to the browser.

When you embed Studio in your own server, put your app's authentication in
front of the route, or pass a `token`. Without either, `createStudioHandler`
warns you once at start-up.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

### Supply chain

- **One runtime dependency**, `reflect-metadata`. TypeORM is a peer
  dependency, so Studio uses your project's copy, and there are no install
  scripts.
- **Provenance**: a release that GitHub Actions publishes has a *Provenance*
  badge on its npm page, which links to the commit and workflow run that built
  it. Check it with `npm audit signatures`. A version without the badge was
  published by hand.
- **Reviewable code**: the package ships compiled TypeScript and the UI's own
  source. Only the editor bundle (`ui/vendor/codemirror.js`, CodeMirror and
  `sql-formatter`) is minified. Its source is `ui-src/`, and `npm run build:ui` in
  the repository rebuilds it. CI rebuilds it on every push and fails if the result
  differs from the committed file. Both are dev dependencies, so nothing more is
  installed with the package.
- **No outgoing network calls and no environment variables**: the package
  only opens the local server Studio runs on, and the only file it loads from
  a path you give it is the data source passed with `-d`. `ts-node` and `tsx`
  are loaded from your project.
- Some scanners list the deprecated `prebuild-install` package. Studio does not
  install it. It comes from `better-sqlite3` 12, an optional SQLite driver for
  TypeORM 0.3, and is installed only if you add that driver yourself.
  `better-sqlite3` 13 does not use it.

## Protocol

All requests are `POST /api` with `Content-Type: application/json` and body
`{ procedure, … }`. Every reply is `{ ok, result | error, queries }`, where
`queries` is the SQL the operation ran.

Any request can have `timeZone`, a name such as `"Asia/Tokyo"` or `"UTC"`. Days (`2026-01-31`, `today`) and
times without a zone are then in that zone, and otherwise in the server's.

| procedure | payload | result |
|---|---|---|
| `introspect` | none | `{ driver, database, tables[], filterOperators[], capabilities }` |
| `query` | `table, pageIndex, pageSize, offset?, sortOrder?, filter?, search?, joins?, count?, countWithin?, rows?, largeOver?` | `{ rows, filteredRowCount, sql, durationMs, counting? }`. With `countWithin` (ms), a count that takes longer is left out and `counting` is `true`: `rows: false` asks for it alone. With `largeOver` (bytes), larger binary values come as `{ "$studioLarge": <bytes> }` |
| `export` | `table, sortOrder?, filter?, search?, joins?, limit?` | `{ columns, rows, total, truncated }` (at most 100,000 rows, fewer if they are very large) |
| `view-sql` | same as `query` | `{ sql }`: the page's SELECT with its values written in; nothing is run (SQL databases) |
| `insert` | `table, rows[], existing?` | `{ rows }`. Fails with `RowExists` if a primary key is already in the table, unless `existing` is `"update"` |
| `update` | `table, updates[{ row (pk), changes, original? }]` | `{ rows }`. With `original` (the changed columns' values as loaded), a row that changed since fails the whole save with an `EditConflict` error. |
| `delete` | `table, rows[] (pk), asLoaded?` | `{ affected }`. With `asLoaded: true`, `rows` hold the values as loaded, and nothing is deleted if one of them changed since (`EditConflict`). |
| `save` | `table, rows[]?, existing?, updates[]?, deletes[]?, asLoaded?, largeOver?` | `{ inserted[], updated[], affected }`. New rows, edits and deletions (as in the three requests above) in one transaction, in this order: if one fails, nothing is saved. |
| `rows-sql` | `table, rows[] (pk)` | `{ sql, rows }`: `INSERT` statements in the database's dialect (SQL databases only, at most 1,000 rows) |
| `raw` | `sql`, `params?` (values for `:name` placeholders, bound by the driver), `runId?` (any text, with which `raw-cancel` can stop it) | `{ rows, rowCount, durationMs, results[{ statement, from, to, rows, rowCount, truncated?, durationMs, error }], error, note }` (at most the first 100,000 rows of a statement, fewer if they are very large, then `truncated` is `true`; `rows` and `rowCount` are the last statement's) |
| `raw-cancel` | `runId` | `{ cancelled }`. On PostgreSQL, MySQL, MariaDB and SQL Server the statement that runs is cancelled, elsewhere the ones after it don't run |
| `count` | `tables?` | `{ [entity]: number }` |
| `table-structure` | `table` | `{ primaryKey[], indexes[], uniques[], checks[], exclusions[], note? }`: read from the database catalog (MongoDB: the collection's indexes) |
| `row-estimates` | none | `{ rows: { [entity]: number }, exact }`: from the catalog without scanning (PostgreSQL `reltuples`, InnoDB `TABLE_ROWS`, SQL Server partition rows, MongoDB `estimatedDocumentCount`); exact `COUNT(*)` on SQLite |
| `column-stats` | `table, column, filter?, search?` | `{ rows, nulls, distinct, min?, max?, top[] }` |
| `sql-schema` | none | `{ dialect, namespace }` |
| `table-ddl` | `table` | `{ statements[], note }`: the CREATE TABLE (with indexes and foreign keys) or CREATE VIEW that TypeORM would run for the entity. Nothing is executed. SQL databases only. |
| `sql-lint` | `sql` | `{ diagnostics[] }` |
| `sql-explain` | `sql, analyze?, runId?` (`raw-cancel` stops an analysis) | `{ plans[{ statement, from, to, text, rows, note, error }] }` (at most 20 statements) |
| `insights` | `since?, limit?, includeStudio?, reset?, sort?` (`total`, `avg`, `p95`, `max`, `count`, `rows`, `errors`, `lastSeen`) | `{ totalQueries, studioQueries, queries[] }` |
| `schema-diff` | none | `{ inSync, up[], down[] }` |
| `migrations` | none | `{ configured, migrations[] }` |
| `db-objects` | none | `{ types[], objects[], errors[], truncated, templates }` |
| `db-object` | `type, id` | the object with `definition, definitionNote, parameters[], returns, properties[], edit, callSql, changesData, canRollback, dropSql, canCascade` |
| `db-object-save` | `type, sql, id?, base?` | `{ mode }` (creates an object without `id`) |
| `db-object-drop` | `type, id, cascade?` | `{ sql }` |
| `db-object-run` | `type, id, args[{ value } or { useDefault: true }], rollback?, runId?` | `{ sets[][], truncated[], out[{ name, value }], affected, messages[], rolledBack, durationMs }` |
| `db-object-run-cancel` | `runId` | `{ cancelled }` |
| `db-object-call` | `type, id, args[]` (as for `db-object-run`) | `{ sql }` |

Filters are a tree of `ColumnFilter`, `SqlFilter` and `FilterGroup` nodes.

A JSON column whose document holds a number that JavaScript would round, such as a 64-bit id,
is sent as `{ "$json": "<the document's text>" }`, and can be sent back that way. Bytes are
`{ "$binary": "<base64>" }`.

`withDeleted: true` on `query`, `export`, `view-sql` and `column-stats` includes
soft-deleted rows (entities with a `@DeleteDateColumn()`), which are otherwise left out.

`joins` lists related columns as `relation.column` paths, such as
`["author.name", "author.profile.bio"]`. Only to-one relations can be joined,
at most 3 relations deep and 24 columns per query. Rows carry the values under
the same path. Filters and sort orders can name these paths as columns too,
and Studio adds the join they need. Every relation and column name is checked
against entity metadata, so a path can't carry SQL.

`count: false` skips counting the matching rows (`filteredRowCount` is then `-1`).
On a large table the count usually costs far more than the page itself, so the
UI reuses the total it already has while you page and sort.

## Limitations

- **MariaDB 10.10+ shows false drift**: right after a sync, TypeORM still
  reports `CHANGE … NULL` and foreign-key statements for nullable columns
  (`typeorm schema:log` reports the same). The Visualizer says so.
- **Search timeouts on other databases**: outside Postgres and MySQL/MariaDB,
  a slow search is abandoned after 5 s, but the database may finish running
  the query in the background.
- **Not ported**: Prisma Studio's *Streams* view, which depends on Prisma
  Postgres.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for building from source, the example
database and running the tests.

## License

[MIT](LICENSE)
