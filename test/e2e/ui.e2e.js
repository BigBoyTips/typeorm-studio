// Browser test of the Studio UI. Needs a running Studio on the seeded example DB:
//   npm run seed && npm run studio:example   (then)   node test/e2e/ui.e2e.js
// BASE=http://127.0.0.1:5555/ by default. Uses Playwright (not a dependency of the package).
const fs = require("fs");
const { chromium } = require("playwright");
const BASE = process.env.BASE || "http://127.0.0.1:5555/";

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 860 }, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  page.on("dialog", (d) => d.accept());
  // wait, then for as long as requests are still running: a slow machine needs more than the fixed time
  const running = new Set();
  let lastRequest = 0;
  page.on("request", (r) => { running.add(r); lastRequest = Date.now(); });
  for (const ended of ["requestfinished", "requestfailed"]) page.on(ended, (r) => { running.delete(r); lastRequest = Date.now(); });
  const settle = async (ms) => {
    await page.waitForTimeout(ms);
    for (const end = Date.now() + 10_000; Date.now() < end && (running.size || Date.now() - lastRequest < 100); ) await page.waitForTimeout(25);
    running.clear(); // one that never ends (a reply nobody reads) must not hold up every later step
  };
  let fails = 0;
  const step = async (name, fn) => {
    try { await fn(); console.log("ok  ", name); } catch (e) { fails++; console.log("FAIL", name, "-", e.message.split("\n")[0]); }
  };
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
  const go = async (hash) => { await page.goto(BASE + hash); await settle(900); };
  const cell = (r, c) => page.locator(`#grid td[data-r="${r}"][data-c="${c}"]`);
  const colIndex = async (name) => (await page.$$eval("#grid thead th", (ths) => ths.map((th) => th.querySelector(".name")?.textContent))).indexOf(name) - 1;
  // rows in the page: the grid holds only those in view (plus a margin), between two spacer rows
  const rowCount = () => page.locator("#grid tbody tr[data-r]").count();
  // a single row is said as "1 row": as the others here, so the steps can read any count in one way
  const counter = async () => (await page.textContent("#row-count")).replace(/^1 row$/, "1–1 of 1 rows");
  // a table's link in the sidebar, by its exact name (the link also shows the row count)
  const tableLink = (re) => page.locator("#tables a", { has: page.locator(".t-name", { hasText: re }) });
  const openView = async (view) => { await page.click("#more-btn"); await page.click(`#menu [data-view="${view}"]`); };

  await step("opens the first table with typed values and Prisma-style headers", async () => {
    await go("");
    await page.waitForSelector("#grid tbody tr[data-r]");
    assert(/table=post/.test(page.url()), page.url());
    const heads = await page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent));
    assert(heads[0] === "id" && heads[1] === "authorId", "PK first, then alphabetical: " + heads.join(","));
    assert((await page.locator("#grid th .req").count()) >= 1, "required marker");
    const pub = (await cell(0, await colIndex("published")).textContent()).trim();
    assert(pub === "true" || pub === "false", "boolean " + pub);
    const dc = cell(0, await colIndex("createdAt"));
    const d = (await dc.textContent()).trim();
    assert(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{3})?$/.test(d), "local date " + d);
    await dc.hover(); // tooltips are built on hover
    assert(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \(UTC\)/.test(await dc.getAttribute("title")), "UTC on hover: " + (await dc.getAttribute("title")));
    assert(/1–25 of 56/.test(await counter()), await counter());
  });

  await step("sidebar: tables list, table search, views", async () => {
    await page.click("#tables-search-btn");
    await page.fill("#tables-search", "pro");
    assert((await page.locator("#tables a").count()) === 1, "filtered");
    await page.keyboard.press("Escape");
    assert((await page.locator("#tables a").count()) === 5, "restored");
    await page.click('#tables a:has-text("user")');
    await settle(500);
    assert(/table=user/.test(page.url()), page.url());
  });

  await step("sidebar: row counts beside the tables (exact on SQLite)", async () => {
    await page.waitForSelector('#tables a:has-text("post") .t-rows');
    const badge = (name) => page.locator("#tables a", { has: page.locator(`.t-name:text-is("${name}")`) }).locator(".t-rows");
    // the previous step opened user: its badge is the grid's total
    const total = (await counter()).match(/of ([\d,]+)/)[1].replace(/,/g, "");
    assert((await badge("user").textContent()) === total, `${await badge("user").textContent()} vs ${total}`);
    assert(/^\d+$/.test(await badge("post").textContent()), await badge("post").textContent());
    assert(!/~/.test(await page.textContent("#tables")), "SQLite counts are exact");
    assert(/^\d[\d,]* rows?$/.test(await badge("user").getAttribute("title")), await badge("user").getAttribute("title"));
  });

  await step("sidebar: pin tables to the top, kept after a reload, then unpin", async () => {
    const names = () => page.$$eval("#tables .t-name", (a) => a.map((x) => x.textContent).join(","));
    const before = await names();
    await page.hover('#tables .t-row:has(.t-name:text-is("user"))');
    await page.click('#tables .t-pin[data-id="User"]');
    await page.click('#tables .t-pin[data-id="Tag"]');
    assert((await names()).startsWith("tag,user,"), await names());
    assert((await page.locator("#tables .t-split").count()) === 1, "separator");
    assert((await page.getAttribute('#tables .t-pin[data-id="Tag"]', "aria-pressed")) === "true", "pressed");
    await page.reload();
    await page.waitForSelector("#tables .t-name");
    assert((await names()).startsWith("tag,user,"), "after reload: " + (await names()));
    await page.click('#tables .t-pin[data-id="Tag"]');
    await page.click('#tables .t-pin[data-id="User"]');
    assert((await names()) === before, await names());
    assert((await page.locator("#tables .t-split").count()) === 0, "no separator");
  });

  await step("search expands, highlights matches and clears", async () => {
    await go("#table=post&view=table");
    await page.click("#search-btn");
    await page.keyboard.type("hamilton");
    await settle(700);
    assert(/of 13 rows/.test(await counter()), await counter());
    assert((await page.locator("#grid mark").count()) >= 13, "highlights");
    await page.click("#search-clear");
    await settle(500);
    assert(/of 56 rows/.test(await counter()), await counter());
  });

  await step("Ctrl/Cmd+F and / open the table search; Ctrl/Cmd+F in it is the browser's find", async () => {
    await cell(1, 1).click();
    await page.keyboard.press("ControlOrMeta+f");
    assert(await page.evaluate(() => document.activeElement.id === "search"), "Ctrl/Cmd+F from the grid focuses the search");
    await page.keyboard.type("hamilton");
    await settle(700);
    assert(/of 13 rows/.test(await counter()), await counter());
    const prevented = await page.evaluate(() => {
      const ev = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      document.getElementById("search").dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    assert(!prevented, "a second Ctrl+F is left to the browser");
    await page.keyboard.press("Escape");
    await settle(500);
    assert(/of 56 rows/.test(await counter()), "Escape clears: " + (await counter()));
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press("/");
    assert(await page.evaluate(() => document.activeElement.id === "search"), "/ focuses the search");
    assert((await page.inputValue("#search")) === "", "the slash is not typed");
    await page.keyboard.press("Escape");
  });

  await step("filter: column menu → operator menu → value → pill; AND/OR; Clear all", async () => {
    await page.click("#filter-btn");
    await page.keyboard.type("views");
    await page.keyboard.press("Enter");
    await page.keyboard.type("greater than or");
    await page.keyboard.press("Enter");
    await page.keyboard.type("400");
    await page.keyboard.press("Enter");
    await settle(500);
    const n1 = await counter();
    assert(/of \d+ rows/.test(n1), n1);
    assert((await page.textContent("#filter-count")) === "1", "filter count badge");
    await page.click("#filter-btn");
    await page.keyboard.type("published");
    await page.keyboard.press("Enter");
    await page.keyboard.type("equal");
    await page.keyboard.press("Enter");
    await page.keyboard.type("true");
    await page.keyboard.press("Enter");
    await settle(500);
    const n2 = await counter();
    assert(Number(n2.match(/of (\d+)/)[1]) < Number(n1.match(/of (\d+)/)[1]), `AND narrows: ${n1} -> ${n2}`);
    await page.click(".pill .join");
    await settle(500);
    const n3 = await counter();
    assert(Number(n3.match(/of (\d+)/)[1]) > Number(n1.match(/of (\d+)/)[1]), `OR widens: ${n3}`);
    assert(/filter=/.test(page.url()), "filter in URL");
    // two filters: "Clear all" removes both at once
    assert(await page.locator("#filters-clear").isVisible(), "Clear all shown");
    await page.click("#filters-clear");
    await settle(500);
    assert(!(await page.locator(".pill").count()), "no pills left");
    assert(/of 56 rows/.test(await counter()), await counter());
    assert(!/filter=/.test(page.url()), "filter gone from the URL");
  });

  await step("filter: Is between takes low..high and matches >= and <=", async () => {
    const expected = await page.evaluate(async () => {
      const f = (operator, value) => ({ kind: "ColumnFilter", id: operator, column: "views", operator, value, after: "and" });
      const res = await fetch("api", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 1, filter: { kind: "FilterGroup", id: "g", after: "and", filters: [f(">=", 100), f("<=", 400)] } }) });
      return (await res.json()).result.filteredRowCount;
    });
    await page.click("#filter-btn");
    await page.keyboard.type("views");
    await page.keyboard.press("Enter");
    await page.keyboard.type("between");
    await page.keyboard.press("Enter");
    assert(/10\.\.20/.test(await page.getAttribute(".pill .val", "placeholder")), "placeholder shows the format");
    await page.keyboard.type("100..400");
    await page.keyboard.press("Enter");
    await settle(500);
    assert(new RegExp(`of ${expected} rows`).test(await counter()), `${await counter()} (expected ${expected})`);
    assert(/Is between/.test(await page.textContent(".pill .op")), "operator label");
    await page.locator(".pill .remove").click();
    await settle(400);
    assert(/of 56 rows/.test(await counter()), await counter());
  });

  await step("filter: Is empty / Is not empty need no value and split the rows", async () => {
    const pick = async (op) => {
      await page.click("#filter-btn");
      await page.keyboard.type("body");
      await page.keyboard.press("Enter");
      await page.keyboard.type(op);
      await page.keyboard.press("Enter");
      await settle(500);
      return Number(/of (\d+) rows/.exec(await counter())[1]);
    };
    const total = Number(/of (\d+) rows/.exec(await counter())[1]);
    const empty = await pick("is empty");
    assert(!(await page.locator(".pill .val").count()), "no value box");
    assert(empty > 0 && empty < total, `empty ${empty} of ${total}`);
    await page.locator(".pill .remove").click();
    await settle(400);
    const filled = await pick("is not empty");
    assert(empty + filled === total, `${empty} + ${filled} = ${total}`);
    await page.locator(".pill .remove").click();
    await settle(400);
    assert(new RegExp(`of ${total} rows`).test(await counter()), await counter());
  });

  await step("filter: SQL WHERE clause pill", async () => {
    await page.click("#filter-btn");
    await page.keyboard.type("sql where");
    await page.keyboard.press("Enter");
    await page.keyboard.type("views < 30"); // unquoted: portable across Postgres, MySQL and SQLite
    await page.keyboard.press("Enter");
    await settle(500);
    assert(/of \d+ rows/.test(await counter()) && !/of 56/.test(await counter()), await counter());
    await page.locator(".pill .remove").click();
    await settle(400);
  });

  await step("cell menu: right-click filters by the value, sets NULL, opens the referenced row", async () => {
    const pub = await colIndex("published");
    const value = (await cell(0, pub).textContent()).trim();
    await cell(0, pub).click({ button: "right" });
    await page.waitForSelector('#menu [data-act="filter-eq"]');
    await page.click('#menu [data-act="filter-eq"]');
    await settle(500);
    assert((await page.inputValue(".pill input")) === value, "a pill with the cell's value");
    const only = Number((await counter()).match(/of (\d+)/)[1]);
    await page.locator(".pill .remove").click();
    await settle(400);
    await cell(0, pub).click({ button: "right" });
    await page.click('#menu [data-act="filter-ne"]');
    await settle(500);
    const rest = Number((await counter()).match(/of (\d+)/)[1]);
    assert(only + rest === 56, `= and ≠ split the rows: ${only} + ${rest}`);
    await page.locator(".pill .remove").click();
    await settle(400);
    // the keyboard opens it too, and Set to NULL stages an edit
    const body = await colIndex("body");
    let r = 0;
    while ((await cell(r, body).textContent()).trim() === "NULL") r++;
    await cell(r, body).click();
    await page.keyboard.press("Shift+F10");
    await page.waitForSelector('#menu [data-act="set-null"]');
    await page.click('#menu [data-act="set-null"]');
    assert((await cell(r, body).textContent()).trim() === "NULL", "staged as NULL");
    assert(await page.isVisible("#discard-btn"), "an edit is pending");
    await page.click("#discard-btn");
    const author = await colIndex("authorId");
    await cell(0, author).click({ button: "right" });
    await page.click('#menu .m-item:has-text("Open referenced")');
    await page.waitForFunction(() => /table=user/i.test(location.hash));
    await settle(500);
    assert(/of 1 row/.test(await counter()), await counter());
    await go("#table=post");
  });

  await step("column stats: counts, values, and a value filters the table", async () => {
    const th = page.locator("#grid thead th", { has: page.locator('.name:text-is("published")') });
    await th.hover();
    await th.locator("button.stats").click();
    await page.waitForSelector("#popover .cs-top");
    const text = await page.innerText("#popover");
    assert(/Rows\s+56/.test(text) && /Distinct\s+2/.test(text), text);
    const counts = await page.$$eval("#popover .cs-n", (x) => x.map((n) => Number(n.textContent.split(" ")[0].replace(/,/g, ""))));
    assert(counts.length === 2 && counts[0] + counts[1] === 56 && counts[0] >= counts[1], JSON.stringify(counts));
    await page.locator("#popover .cs-top").first().click();
    await settle(500);
    assert(new RegExp(`of ${counts[0]} rows`).test(await counter()), await counter());
    // under the filter, the same column has one value
    await th.hover();
    await th.locator("button.stats").click();
    await page.waitForSelector("#popover .cs-top");
    assert(/Rows\s+\d+ \(filtered\)/.test(await page.innerText("#popover")) && (await page.locator("#popover .cs-top").count()) === 1, await page.innerText("#popover"));
    await page.keyboard.press("Escape");
    await page.locator(".pill .remove").click();
    await settle(400);
    // a large table: its distinct values take too long
    const late = async (route) => {
      if (route.request().postDataJSON().procedure !== "column-stats") return route.fallback();
      const json = await (await route.fetch()).json();
      Object.assign(json.result, { distinct: null, top: [], partial: true });
      await route.fulfill({ json });
    };
    await page.route("**/api", late);
    await th.hover();
    await th.locator("button.stats").click();
    await page.waitForSelector("#popover .cs-facts");
    const part = await page.innerText("#popover");
    assert(/Rows\s+56/.test(part) && !/Distinct\s/.test(part) && /took too long/.test(part), part);
    await page.unroute("**/api", late);
    await page.keyboard.press("Escape");
  });

  await step("sort and pin from the header controls", async () => {
    const th = page.locator("#grid thead th", { has: page.locator('.name:text-is("views")') });
    await th.hover();
    await th.locator('button[aria-label="Sort ascending"]').click();
    await settle(400);
    await th.hover();
    await th.locator('button[aria-label="Sort descending"]').click();
    await settle(500);
    assert(/sort=views%3Adesc|sort=views:desc/.test(page.url()), page.url());
    assert((await cell(0, await colIndex("views")).textContent()).trim() === "840", "desc sort");
    await th.hover();
    await th.locator('button[aria-label="Pin column"]').click();
    assert((await colIndex("views")) === 0, "pinned first");
    assert(await page.locator("#grid thead th.pinned").count() === 1, "sticky");
    // other columns scroll behind pinned cells, so none of them may be see-through
    const clear = await page.$$eval("#grid .pinned", (cells) => cells.filter((n) => /transparent|rgba\(.*, 0(\.\d+)?\)|\/ 0?\.\d+\)/.test(getComputedStyle(n).backgroundColor)).length);
    assert(clear === 0, `${clear} see-through pinned cells`);
    await page.locator("#grid thead th.pinned").hover();
    await page.locator('#grid thead th.pinned button[aria-label="Unpin column"]').click();
    // a second sort column (Shift): each sorted header shows its place, the first one carries aria-sort
    const tt = page.locator("#grid thead th", { has: page.locator('.name:text-is("title")') });
    await tt.hover();
    await tt.locator('button[aria-label="Sort ascending"]').click({ modifiers: ["Shift"] });
    await settle(500);
    const marks = await page.$$eval("#grid thead th", (ths) => ths.filter((th) => th.querySelector(".sort-mark")).map((th) => [th.querySelector(".name").textContent, th.querySelector(".sort-n")?.textContent, th.getAttribute("aria-sort")]));
    assert(JSON.stringify(marks.sort()) === JSON.stringify([["title", "2", null], ["views", "1", "descending"]]), JSON.stringify(marks));
    assert(/sort 2 of 2/.test(await tt.locator(".sort-mark").getAttribute("title")), "tooltip");
    await go("#table=post&view=table&sort=views:desc");
    assert((await page.locator("#grid thead .sort-n").count()) === 0, "one sort column: no number");
  });

  await step("popover editors: text, boolean, datetime, NULL; Save N rows", async () => {
    await go("#table=post&view=table&sort=views:desc");
    const t = await colIndex("title"), b = await colIndex("published"), d = await colIndex("updatedAt"), body = await colIndex("body");
    await cell(0, t).dblclick();
    await page.waitForSelector("#popover textarea");
    await page.fill("#popover textarea", "Edited in Studio");
    await page.keyboard.press("Enter");
    await cell(1, b).dblclick();
    const before = (await cell(1, b).textContent()).trim();
    await page.locator("#popover .opt-list button", { hasText: before === "true" ? "false" : "true" }).click();
    await cell(2, d).dblclick();
    await page.locator("#popover button", { hasText: "Now" }).click();
    await cell(3, body).dblclick();
    await page.locator("#popover button", { hasText: "Set NULL" }).click();
    assert((await page.locator("#grid td.edited").count()) >= 3, "edited cells highlighted");
    const label = await page.textContent("#save-btn");
    assert(/Save 4 rows/.test(label), label);
    await page.screenshot({ path: process.env.SHOT_DIR ? process.env.SHOT_DIR + "/e2e-edits.png" : "/dev/null" }).catch(() => {});
    await page.click("#save-btn");
    await settle(700);
    assert(await page.locator("#save-btn").isHidden(), "saved");
    assert((await cell(0, t).textContent()).trim() === "Edited in Studio", "persisted");
  });

  await step("a save over a change made elsewhere asks before overwriting it", async () => {
    await go("#table=tag&view=table&sort=id:asc");
    const label = await colIndex("label"), id = await colIndex("id");
    const tagId = (await cell(0, id).textContent()).trim();
    await cell(0, label).dblclick();
    await page.waitForSelector("#popover textarea");
    await page.fill("#popover textarea", "e2e mine");
    await page.keyboard.press("Enter");
    // someone else changes the same cell after it was loaded
    await page.evaluate((tid) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure: "raw", sql: `UPDATE tag SET label = 'e2e theirs' WHERE id = ${Number(tid)}` }) }).then((r) => r.json()), tagId);
    const asked = [];
    const listen = (d) => asked.push(d.message());
    page.on("dialog", listen);
    await page.click("#save-btn");
    await settle(700);
    page.off("dialog", listen);
    assert(asked.length === 1 && /changed since you loaded it: id \d+ \(label\)/.test(asked[0]), asked.join(" | "));
    assert((await cell(0, label).textContent()).trim() === "e2e mine", "overwritten once confirmed");
    await go("#table=post&view=table&sort=views:desc"); // where the next steps start
  });

  await step("JSON editor: Format keeps literals; a failed save puts the caret on the error", async () => {
    await go("#table=profile&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    await cell(0, await colIndex("settings")).dblclick();
    const ta = page.locator("#popover textarea");
    await ta.waitFor();
    await ta.fill('{"n":12345678901234567890,"tags":["a, b",{}],"e":[]}');
    await page.locator("#popover button", { hasText: "Format" }).click();
    const v = await ta.inputValue();
    assert(v === '{\n  "n": 12345678901234567890,\n  "tags": [\n    "a, b",\n    {}\n  ],\n  "e": []\n}', JSON.stringify(v));
    await ta.fill('{"a":1}');
    await ta.press("Shift+Alt+KeyF");
    assert((await ta.inputValue()) === '{\n  "a": 1\n}', "Shift+Alt+F formats");
    await ta.fill('{"a": 1,\n "b" 2}');
    await ta.press("ControlOrMeta+Enter");
    assert(/Invalid JSON/.test(await page.textContent("#field-err")), "error shown");
    const at = await ta.evaluate((t) => [t.selectionStart, document.activeElement === t]);
    assert(at[0] === 14 && at[1], "caret on the error: " + at);
    await ta.press("Escape");
    assert(await page.locator("#save-btn").isHidden(), "nothing staged");
    await go("#table=post&view=table&sort=views:desc"); // where the next steps start
  });

  await step("Esc cancels an edit; Discard edits drops staged changes", async () => {
    const t = await colIndex("title");
    await cell(4, t).dblclick();
    await page.fill("#popover textarea", "nope");
    await page.keyboard.press("Escape");
    assert(!(await page.locator("#save-btn").isVisible()), "cancelled");
    await cell(4, t).click();
    await page.keyboard.type("x");
    await page.keyboard.press("Enter");
    assert(await page.locator("#discard-btn").isVisible(), "staged");
    assert(/^● post( · .*)? — TypeORM Studio$/.test(await page.title()), "tab title marks unsaved changes: " + (await page.title()));
    await page.click("#discard-btn");
    assert(await page.locator("#discard-btn").isHidden(), "discarded");
    assert(/^post( · | — )/.test(await page.title()), await page.title());
  });

  await step("Ctrl/Cmd+Z undoes staged changes one step at a time; Ctrl/Cmd+Shift+Z redoes", async () => {
    const t = await colIndex("title");
    const before4 = (await cell(4, t).textContent()).trim();
    const before5 = (await cell(5, t).textContent()).trim();
    await cell(4, t).click();
    await page.keyboard.type("u1");
    await page.keyboard.press("Enter");
    await cell(5, t).click();
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Delete");
    assert(/Save 3 rows/.test(await page.textContent("#save-btn")), await page.textContent("#save-btn"));
    await page.keyboard.press("ControlOrMeta+z");
    assert(/Save 1 row\b/.test(await page.textContent("#save-btn")), "one Delete over two cells is one step: " + (await page.textContent("#save-btn")));
    assert((await cell(5, t).textContent()).trim() === before5, "cell 5 restored");
    await page.keyboard.press("ControlOrMeta+z");
    assert(await page.locator("#save-btn").isHidden(), "nothing staged");
    assert((await cell(4, t).textContent()).trim() === before4, "cell 4 restored");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    assert((await cell(4, t).textContent()).trim() === "u1", "redo");
    await page.click("#insert-btn");
    assert((await page.locator("#grid tbody tr.new").count()) === 1, "draft row");
    await page.locator("#grid-wrap").focus();
    await page.keyboard.press("ControlOrMeta+z");
    assert((await page.locator("#grid tbody tr.new").count()) === 0, "draft undone");
    await page.click("#discard-btn");
    assert(await page.locator("#discard-btn").isHidden(), "discarded");
  });

  await step("keyboard navigation, range copy and paste", async () => {
    const t = await colIndex("title");
    await cell(5, t).click();
    // screen readers: the grid role and size, and the focused cell through aria-activedescendant
    const a11y = await page.evaluate(() => {
      const wrap = document.getElementById("grid-wrap"), grid = document.getElementById("grid");
      const active = document.getElementById(wrap.getAttribute("aria-activedescendant") || "-");
      return { role: grid.getAttribute("role"), rows: grid.getAttribute("aria-rowcount"), r: active && active.dataset.r, idx: active && active.parentElement.getAttribute("aria-rowindex"), focus: active && active.classList.contains("focus") };
    });
    assert(a11y.role === "grid" && a11y.rows === "57" && a11y.r === "5" && a11y.idx === "7" && a11y.focus, JSON.stringify(a11y));
    await page.keyboard.press("Shift+ArrowDown");
    assert((await page.locator("#grid td.in-range").count()) === 1, "range");
    assert((await page.locator('#grid td[aria-selected="true"]').count()) === 2, "focused cell and range are aria-selected");
    await page.keyboard.press("ControlOrMeta+c");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert(clip.split("\n").length === 2, JSON.stringify(clip));
    await cell(10, t).click();
    await page.keyboard.press("ControlOrMeta+v");
    assert((await cell(10, t).textContent()).trim() === clip.split("\n")[0], "pasted");
    assert(/Save 2 rows/.test(await page.textContent("#save-btn")), await page.textContent("#save-btn"));
    await page.click("#discard-btn");
  });

  await step("edit selected rows: one value staged in every selected row", async () => {
    await go("#table=post");
    const views = await colIndex("views");
    const before = await Promise.all([0, 1, 2, 3].map(async (r) => (await cell(r, views).textContent()).trim()));
    for (const r of [0, 1, 2]) await page.locator(`#grid tr[data-r="${r}"] td.rowsel`).click();
    assert((await page.textContent("#bulk-edit-btn")) === "Edit 3 rows", await page.textContent("#bulk-edit-btn"));
    await page.click("#bulk-edit-btn");
    await page.keyboard.type("views");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#popover .bulk-head");
    assert(/views in 3 selected rows/.test(await page.textContent("#popover .bulk-head")), await page.textContent("#popover .bulk-head"));
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("4242");
    await page.keyboard.press("Enter");
    for (const r of [0, 1, 2]) assert((await cell(r, views).textContent()).trim() === "4242", `row ${r} staged`);
    assert((await cell(3, views).textContent()).trim() === before[3], "an unselected row is left alone");
    assert((await page.textContent("#save-btn")) === "Save 3 rows", await page.textContent("#save-btn"));
    await page.click("#discard-btn");
    for (const r of [0, 1, 2]) assert((await cell(r, views).textContent()).trim() === before[r], "discarded");
    assert(!(await page.isVisible("#bulk-edit-btn")), "Discard clears the selection, and the button with it");
  });

  await step("copy as SQL INSERT: statements in the database's dialect", async () => {
    await go("#table=post");
    await page.click("#grid th.rowsel");
    const n = Number((await page.textContent("#delete-btn")).match(/Delete (\d+) rows/)?.[1]);
    assert(n > 1, await page.textContent("#delete-btn"));
    await page.click("#copy-btn");
    await page.locator("#menu .m-item", { hasText: "SQL INSERT" }).click();
    await page.waitForSelector(".toast:has-text('as SQL INSERT')");
    const sql = await page.evaluate(() => navigator.clipboard.readText());
    const lines = sql.split("\n");
    assert(lines.length === n && lines.every((l) => /^INSERT INTO "post" \("id", "title", .*\) VALUES \('[0-9a-f-]{36}', '.*\);$/.test(l)), sql);
    await page.click("#grid th.rowsel");
    assert(!(await page.isVisible("#delete-btn")), "selection cleared");
  });

  await step("foreign-key editor: pick the referenced row by name", async () => {
    await go("#table=post");
    const a = await colIndex("authorId");
    const before = (await cell(0, a).textContent()).trim();
    await cell(0, a).dblclick();
    await page.waitForSelector("#popover .fk-opt");
    assert(/^user · name/.test(await page.textContent("#popover .fk-note")), await page.textContent("#popover .fk-note"));
    assert((await page.locator("#popover .fk-opt.now").count()) <= 1, "the current row is marked");
    const [term, want] = before === "3" ? ["turing", "2"] : ["hopper", "3"];
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(term);
    await page.waitForFunction((w) => { const o = [...document.querySelectorAll("#popover .fk-opt .fk-key")]; return o.length === 1 && o[0].textContent === w; }, want);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert((await cell(0, a).textContent()).trim() === want, await cell(0, a).textContent());
    assert((await page.textContent("#save-btn")) === "Save 1 row", await page.textContent("#save-btn"));
    await page.click("#discard-btn");
    assert((await cell(0, a).textContent()).trim() === before, "discarded");
  });

  await step("command palette: Ctrl/⌘+K jumps to tables, views and actions", async () => {
    await go("#table=post");
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector("#menu.palette:not(.hidden)");
    const groups = await page.locator("#menu .m-group").allTextContents();
    assert(groups.join() === "Tables,Go to,Actions", groups.join());
    await page.keyboard.type("tag");
    // the exact name first, though post_tags_tag sorts before it
    assert((await page.locator("#menu .m-item").first().innerText()).startsWith("tag"), await page.locator("#menu .m-item").first().innerText());
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /table=tag(&|$)/.test(location.hash));
    // the grid scrolls as the new table loads; that must not close a palette opened meanwhile
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector("#menu.palette:not(.hidden)");
    await page.locator("#grid-wrap").evaluate((g) => g.dispatchEvent(new Event("scroll")));
    assert(await page.isVisible("#menu.palette"), "still open after a grid scroll");
    await page.keyboard.type("console");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#view-console:not(.hidden)");
    await page.keyboard.press("ControlOrMeta+k");
    await page.waitForSelector("#menu.palette:not(.hidden)");
    await page.keyboard.press("ControlOrMeta+k");
    assert(await page.locator("#menu").evaluate((m) => m.classList.contains("hidden")), "Ctrl+K again closes it");
    await page.click("#more-btn");
    await page.click("#palette-item");
    await page.waitForSelector("#menu.palette:not(.hidden)");
    await page.keyboard.type("post");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#grid tbody td.rowsel");
    assert(/table=post(&|$)/.test(await page.evaluate(() => location.hash)), "back to post");
  });

  await step("undo the last save: edited cells and inserted rows go back", async () => {
    await go("#table=post");
    const v = await colIndex("views");
    const before = [(await cell(0, v).textContent()).trim(), (await cell(1, v).textContent()).trim()];
    const total = await counter();
    for (const [r, val] of [[0, "9999"], [1, "8888"]]) {
      await cell(r, v).dblclick();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(val);
      await page.keyboard.press("Enter");
    }
    await page.click("#insert-btn");
    await page.click("#save-btn");
    // the earlier steps' saves left their own Undo toast; this save's replaces it
    await page.waitForSelector(".toast.with-action:has-text('Saved 3 rows')");
    assert((await page.locator(".toast.with-action").count()) === 1, "one Undo at a time");
    await settle(600);
    assert((await counter()) !== total, "a row was inserted");
    await page.click(".toast.with-action .toast-act");
    await page.waitForSelector(".toast:has-text('Undid the last save (3 rows)')");
    await settle(600);
    assert((await counter()) === total, await counter());
    assert((await cell(0, v).textContent()).trim() === before[0] && (await cell(1, v).textContent()).trim() === before[1], "values restored");
    // Ctrl/⌘+Z on the grid does the same
    await cell(0, v).dblclick();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("7777");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ControlOrMeta+s");
    await page.waitForSelector(".toast.with-action:has-text('Saved 1 row')");
    await settle(600);
    assert((await cell(0, v).textContent()).trim() === "7777", "saved");
    await page.locator("#grid-wrap").focus();
    await page.keyboard.press("ControlOrMeta+z");
    await page.waitForSelector(".toast:has-text('Undid the last save (1 row)')");
    assert((await page.locator(".toast.with-action").count()) === 0, "the Undo toast goes once used");
    await settle(600);
    assert((await cell(0, v).textContent()).trim() === before[0], await cell(0, v).textContent());
  });

  await step("undoing an edit sends back the digits that the grid doesn't show", async () => {
    await go("#table=tag&view=table");
    const label = await colIndex("label");
    const was = (await cell(0, label).textContent()).trim();
    const saves = [];
    await page.route("**/api", async (route) => {
      const sent = route.request().postData() || "";
      if (!/"procedure":"save"/.test(sent)) return route.fallback();
      saves.push(JSON.parse(sent));
      const response = await route.fetch();
      const json = await response.json();
      if (saves.length === 1) json.result.former = [{ label: `${was}.123456` }]; // as for a moment with microseconds
      await route.fulfill({ response, json });
    });
    try {
      await cell(0, label).dblclick();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("for a moment");
      await page.keyboard.press("Enter");
      await page.click("#save-btn");
      await page.click(".toast.with-action .toast-act");
      await settle(700);
      assert(saves.length === 2 && saves[1].updates[0].changes.label === `${was}.123456`, JSON.stringify(saves[1]));
    } finally {
      await page.unroute("**/api");
      await page.evaluate(([label, was]) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 100 }) }).then((r) => r.json())
        .then(({ result }) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure: "update", table: "Tag", updates: [{ row: { id: result.rows.find((x) => x.label === label).id }, changes: { label: was } }] }) })), [`${was}.123456`, was]);
    }
  });

  await step("undo asks before it takes back a change someone made after the save", async () => {
    const api = (body) => page.evaluate((b) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json()), body);
    const answer = (yes) => page.evaluate((y) => { window.asked = []; window.ownConfirm ??= window.confirm; window.confirm = (m) => { window.asked.push(m); return y; }; }, yes);
    await go("#table=tag&view=table&sort=id:asc");
    const label = await colIndex("label"), id = Number((await cell(0, await colIndex("id")).textContent()).trim());
    const was = (await cell(0, label).textContent()).trim();
    const now = async () => (await api({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 1, sortOrder: [{ column: "id", direction: "asc" }] })).result.rows[0].label;
    for (const yes of [false, true]) {
      await cell(0, label).dblclick();
      await page.waitForSelector("#popover textarea");
      await page.fill("#popover textarea", `mine ${yes}`);
      await page.keyboard.press("Enter");
      await page.click("#save-btn");
      await page.waitForSelector(".toast.with-action:has-text('Saved 1 row')");
      await settle(400);
      await api({ procedure: "update", table: "Tag", updates: [{ row: { id }, changes: { label: "theirs" } }] });
      await answer(yes);
      await page.click(".toast.with-action .toast-act");
      await settle(600);
      const asked = await page.evaluate(() => window.asked);
      assert(asked.length === 1 && /changed after you saved it: id \d+ \(label\)/.test(asked[0]), asked.join(" | "));
      assert((await now()) === (yes ? was : "theirs"), await now());
      if (!yes) { await api({ procedure: "update", table: "Tag", updates: [{ row: { id }, changes: { label: was } }] }); await go("#table=post"); await go("#table=tag&view=table&sort=id:asc"); }
    }
    await page.evaluate(() => { window.confirm = window.ownConfirm; });
  });

  await step("a slow server: one save at a time, and edits stay with their row", async () => {
    const api = (body) => page.evaluate((b) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json()), body);
    const rows = async () => (await api({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 250, sortOrder: [{ column: "id", direction: "asc" }] })).result.rows;
    const before = await rows();
    let slow = "";
    const wait = async (route) => {
      const { procedure, pageSize } = route.request().postDataJSON();
      if ((slow === "save" && /^(insert|update|save)$/.test(procedure)) || (slow === "load" && procedure === "query" && pageSize !== 250)) await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    };
    await page.route("**/api", wait);
    await go("#table=tag&view=table&sort=id:desc");
    const label = await colIndex("label");
    const type = async (r, text) => {
      await cell(r, label).dblclick();
      await page.waitForSelector("#popover textarea");
      await page.fill("#popover textarea", text);
      await page.keyboard.press("Enter");
    };
    const top = before[before.length - 1], next = before[before.length - 2];
    slow = "save";
    await page.click("#insert-btn");
    await page.keyboard.press("Escape");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ControlOrMeta+s");
    await settle(1000);
    assert((await rows()).length === before.length + 1, "one new row, however often it is saved");
    // typed while the save is under way: another cell, and the same one again
    await type(1, "sent");
    await page.keyboard.press("ControlOrMeta+s");
    await type(2, "later");
    await type(1, "sent, then changed");
    await settle(1000);
    let now = await rows();
    assert(now.find((r) => r.id === top.id).label === "sent" && now.find((r) => r.id === next.id).label === next.label, JSON.stringify(now));
    assert(/not saved yet/.test(await page.textContent("#toast")) && /Save 2 rows/.test(await page.textContent("#save-btn")), "still staged");
    await page.click("#save-btn");
    await settle(1000);
    now = await rows();
    assert(now.find((r) => r.id === top.id).label === "sent, then changed" && now.find((r) => r.id === next.id).label === "later", JSON.stringify(now));
    // someone adds a row; an edit made while the rows are loading again is not the new row's
    await api({ procedure: "insert", table: "Tag", rows: [{ label: "theirs" }] });
    slow = "load";
    await page.click("#refresh-btn");
    await type(1, "mine");
    await settle(900);
    assert((await cell(2, label).textContent()).trim() === "mine", "moved with its row: " + (await cell(1, label).textContent()));
    slow = "";
    await page.click("#save-btn");
    await settle(600);
    now = await rows();
    assert(now.find((r) => r.id === top.id).label === "mine" && now[now.length - 1].label === "theirs", JSON.stringify(now));
    await page.unroute("**/api", wait);
    await api({ procedure: "delete", table: "Tag", rows: now.slice(before.length).map(({ id }) => ({ id })) });
    await api({ procedure: "update", table: "Tag", updates: [top, next].map((r) => ({ row: { id: r.id }, changes: { label: r.label } })) });
  });

  await step("a new row and an edit are saved together: when one can't be, both stay unsaved", async () => {
    const api = (body) => page.evaluate((b) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json()), body);
    const labels = async () => (await api({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 250, search: "together" })).result.rows.map((r) => r.label).sort().join();
    const [gone] = (await api({ procedure: "insert", table: "Tag", rows: [{ label: "together old" }] })).result.rows;
    await go("#table=post");
    await go("#table=tag&view=table&sort=id:desc");
    const label = await colIndex("label");
    const type = async (r, text) => {
      await cell(r, label).dblclick();
      await page.waitForSelector("#popover textarea");
      await page.fill("#popover textarea", text);
      await page.keyboard.press("Enter");
    };
    await type(0, "together edited");
    await page.click("#insert-btn");
    await page.keyboard.press("Escape");
    await type(0, "together new");
    await api({ procedure: "delete", table: "Tag", rows: [{ id: gone.id }] });
    await page.click("#save-btn");
    await page.waitForSelector(".toast:has-text('no longer exists')");
    assert((await labels()) === "", "nothing is stored: " + (await labels()));
    assert(/2/.test(await page.textContent("#save-btn")), "both are still to be saved: " + (await page.textContent("#save-btn")));
    // back again, so both can be saved, and undone, in one go
    await api({ procedure: "insert", table: "Tag", rows: [{ id: gone.id, label: "together old" }] });
    const sent = [];
    const watch = (r) => { if (r.url().endsWith("/api") && r.method() === "POST") { const { procedure } = r.postDataJSON(); if (/^(insert|update|delete|save)$/.test(procedure)) sent.push(procedure); } };
    page.on("request", watch);
    await page.click("#save-btn");
    await page.waitForSelector(".toast.with-action:has-text('Saved 2 rows')");
    await settle(400);
    assert((await labels()) === "together edited,together new", await labels());
    await page.click(".toast.with-action .toast-act");
    await page.waitForSelector(".toast:has-text('Undid the last save (2 rows)')");
    page.off("request", watch);
    assert((await labels()) === "together old", await labels());
    assert(sent.join() === "save,save", sent.join());
    await api({ procedure: "delete", table: "Tag", rows: [{ id: gone.id }] });
  });

  await step("import reads what Excel writes: semicolons, tabs, UTF-16 and Windows-1252", async () => {
    await go("#table=tag&view=table&sort=id:asc");
    const label = await colIndex("label");
    const utf16be = (s) => Buffer.from("\ufeff" + s, "utf16le").swap16();
    const marked = (s) => Buffer.from("\ufeff" + s, "utf16le");
    for (const [what, name, buffer, want, warns] of [
      ["semicolons", "t.csv", Buffer.from("id;label\r\n;Zoë, the 1st\r\n"), "Zoë, the 1st"],
      ["semicolons, quoted", "t.csv", Buffer.from('\ufeff"id";"label"\r\n;"a;b"\r\n'), "a;b"],
      ["Excel's hint", "t.csv", Buffer.from("sep=;\r\nid;label\r\n;hint\r\n"), "hint"],
      ["commas still", "t.csv", Buffer.from('id,label\n,"a;b;c"\n'), "a;b;c"],
      ["one column", "t.csv", Buffer.from("label\na;b\n"), "a;b"],
      ["tabs in a .csv", "t.csv", Buffer.from("id\tlabel\n\ttab, bed\n"), "tab, bed"],
      ["Unicode Text", "t.txt", marked("id\tlabel\r\n\tភ្នំពេញ é\r\n"), "ភ្នំពេញ é"],
      ["UTF-16, no mark", "t.csv", Buffer.from("id,label\r\n,plain é\r\n", "utf16le"), "plain é"],
      ["UTF-16 big-endian", "t.csv", utf16be("id,label\r\n,big é\r\n"), "big é"],
      ["Windows-1252", "t.csv", Buffer.from("id;label\r\n;caf\xe9 \x80 5\r\n", "latin1"), "café € 5", true],
    ]) {
      await page.setInputFiles("#import-file", { name, mimeType: "text/csv", buffer });
      await page.waitForSelector("#import-confirm");
      const text = await page.textContent("#popover");
      assert(/isn't UTF-8/.test(text) === !!warns, `${what}: ${text}`);
      await page.click("#import-confirm");
      const got = (await cell(0, label).textContent()).trim();
      assert(got === want, `${what}: ${got}`);
      await page.click("#discard-btn");
    }
    await page.setInputFiles("#import-file", { name: "t.xlsx", mimeType: "application/zip", buffer: Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from([0, 0, 0, 1, 2, 0, 0, 255, 254, 0, 0, 0])]) });
    await page.waitForSelector(".toast.error:has-text('not a text file')");
    await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
    // a script as SQL Server Management Studio saves it
    await go("#view=sql");
    await page.setInputFiles("#sql-file", { name: "script.sql", mimeType: "application/sql", buffer: marked("SELECT 'é' AS a;\r\n") });
    await page.waitForSelector(".toast:has-text('Opened script.sql')");
    assert((await page.textContent(".cm-content")).includes("SELECT 'é' AS a;"), await page.textContent(".cm-content"));
  });

  await step("joined columns that no longer exist are left out, and the table still opens", async () => {
    const key = await page.evaluate(() => Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:joins:better-sqlite3:")));
    await go("#table=tag&view=table");
    const before = await page.evaluate((k) => localStorage.getItem(k), key);
    await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ Post: ["author.name", "author.gone", "gone.x"], User: ["gone.x"] })), key);
    await page.goto("about:blank");
    await go("#table=user&view=table");
    const email = await colIndex("email");
    assert((await page.locator(".empty-note.error").count()) === 0 && (await cell(0, email).textContent()).includes("@"), "user opens");
    await go("#table=post&view=table");
    await colIndex("author.name");
    assert((await page.locator(".empty-note.error").count()) === 0, "post opens, with the joined column there is");
    const link = decodeURIComponent(await page.evaluate(() => location.hash));
    assert(link.includes("join=author.name") && !link.includes("gone"), link);
    await page.evaluate(([k, v]) => (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)), [key, before]);
    await page.goto("about:blank");
    await go("#table=tag&view=table");
  });

  await step("when something in front of Studio answers, the message says so and the edits are kept", async () => {
    await go("#table=post");
    await go("#table=tag&view=table&sort=id:asc");
    const label = await colIndex("label");
    await cell(0, label).dblclick();
    await page.waitForSelector("#popover textarea");
    await page.fill("#popover textarea", "not stored");
    await page.keyboard.press("Enter");
    let reply;
    const front = (route) => (route.request().postDataJSON().procedure === "save" ? route.fulfill(reply) : route.continue());
    await page.route("**/api", front);
    for (const [r, says] of [
      [{ status: 413, contentType: "text/html", body: "<h1>Too large</h1>" }, "because it is too large (413"],
      [{ status: 200, contentType: "text/html", body: "<title>Sign in</title>" }, "If you were signed out"],
      [{ status: 401, contentType: "application/json", body: '{"statusCode":401,"message":"Unauthorized"}' }, "If you were signed out"],
      [{ status: 502, contentType: "text/html", body: "<h1>Bad Gateway</h1>" }, "answered 502"],
      [{ status: 200, contentType: "application/json", body: "null" }, "answered this request itself"],
    ]) {
      reply = r;
      await page.click("#save-btn");
      await page.waitForSelector(`.toast:has-text('${says}')`);
      assert((await cell(0, label).textContent()).trim() === "not stored" && /1/.test(await page.textContent("#save-btn")), "still staged");
      await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
    }
    await page.unroute("**/api", front);
    await page.click("#discard-btn");
  });

  await step("infinite scroll: no row twice or left out when others add and delete, and a save keeps your place", async () => {
    await go("#table=tag&view=table&size=25&sort=id:desc");
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
    const add = (n, label) => api({ procedure: "insert", table: "Tag", rows: Array.from({ length: n }, (_, i) => ({ label: `${label} ${i}` })) });
    const like = { kind: "FilterGroup", id: "g", filters: [{ kind: "ColumnFilter", id: "f", column: "label", operator: "starts with", value: "steady ", after: "and" }] };
    const mine = async () => (await api({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 1000, filter: like, sortOrder: [{ column: "id", direction: "desc" }] })).rows.map((r) => r.id);
    await add(120, "steady");
    const toggle = page.locator("label.toggle", { hasText: "infinite scroll" });
    await toggle.click(); await settle(500);
    const seen = [];
    const look = async () => seen.push(...(await page.$$eval('#grid tbody tr[data-r] td[data-c="0"]', (t) => t.map((x) => Number(x.textContent)))));
    const down = async () => { await page.locator("#grid-wrap").evaluate((w) => (w.scrollTop += 300)); await settle(80); await look(); };
    const before = await mine();
    await look();
    await api({ procedure: "delete", table: "Tag", rows: before.slice(0, 5).map((id) => ({ id })) });
    for (let i = 0; i < 25; i++) await down();
    const left = await mine();
    assert(left.every((id) => seen.includes(id)), `left out: ${left.filter((id) => !seen.includes(id))}`);
    // rows of others above must not make the next page repeat rows
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]"); await settle(300);
    await add(5, "steady");
    const bottom = async () => { await page.locator("#grid-wrap").evaluate((w) => (w.scrollTop = w.scrollHeight)); await settle(300); };
    await bottom(); await bottom(); await bottom();
    const loaded = () => page.$$eval('#grid tbody tr[data-r]', (t) => t.map((x) => [Number(x.dataset.r), Number(x.querySelector('td[data-c="0"]').textContent)]));
    const shown = (await loaded()).map(([, id]) => id);
    const from = (await mine()).indexOf(shown[0]);
    assert(from > 5 && shown.length > 20, `scrolled down: ${from}, ${shown.length} rows`);
    assert((await mine()).slice(from, from + shown.length).every((id, i) => id === shown[i]), `a gap or a repeat: ${shown}`);
    // a save loads as many rows as there were
    const count = async () => Number((await counter()).match(/^([\d,]+) of/)[1].replace(",", ""));
    const r = (await loaded()).at(-3)[0];
    const c = await colIndex("label");
    await page.locator(`#grid td[data-r="${r}"][data-c="${c}"]`).dblclick();
    await page.fill("#popover textarea", "steady saved");
    await page.keyboard.press("Enter");
    await settle(300);
    const [n, at] = [await count(), await page.locator("#grid-wrap").evaluate((w) => w.scrollTop)];
    await page.keyboard.press("ControlOrMeta+s");
    await settle(600);
    assert((await count()) >= n && Math.abs((await page.locator("#grid-wrap").evaluate((w) => w.scrollTop)) - at) < 60, "the place is kept");
    assert((await page.locator("#grid tbody tr[data-r]", { hasText: "steady saved" }).count()) === 1, "and the saved row is there");
    await toggle.click(); await settle(300);
    await api({ procedure: "delete", table: "Tag", rows: (await mine()).map((id) => ({ id })) });
  });

  await step("unsaved edits outlive deleting other rows, and clearing the search or a filter asks first", async () => {
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
    await go("#table=tag&view=table");
    await api({ procedure: "insert", table: "Tag", rows: ["a", "b", "c", "d"].map((x) => ({ label: `keeps ${x}` })) });
    await go("#table=tag&view=table&sort=id:desc");
    const c = await colIndex("label");
    const edit = async (r, text) => {
      await page.locator(`#grid td[data-r="${r}"][data-c="${c}"]`).dblclick();
      await page.fill("#popover textarea", text);
      await page.keyboard.press("Enter");
      await settle(100);
    };
    const staged = async () => ((await page.locator("#save-btn").isVisible()) ? page.textContent("#save-btn") : "");
    const labels = () => page.$$eval(`#grid tbody td[data-c="${c}"]`, (t) => t.map((x) => x.textContent.trim()));
    await edit(2, "keeps b, edited");
    await edit(0, "goes with its row");
    await page.locator('#grid tr[data-r="0"] td.rowsel').click();
    const wait = async (route) => {
      if (/^(delete|export)$/.test(route.request().postDataJSON().procedure)) await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    };
    await page.route("**/api", wait);
    await page.click("#delete-btn");
    await page.waitForTimeout(150);
    await edit(3, "keeps a, typed meanwhile");
    await settle(900);
    assert(/Save 2 rows/.test(await staged()), "both other edits are still there: " + (await staged()));
    const now = await labels();
    assert(now[0] === "keeps c" && now[1] === "keeps b, edited" && now[2] === "keeps a, typed meanwhile", "and in their rows: " + now.slice(0, 3));

    // Cancel at "Discard them?" leaves the edits, and what is asked for and shown stays the same
    await page.evaluate(() => { window.asked = 0; window.realConfirm = window.confirm; window.confirm = () => { window.asked++; return false; }; });
    const asked = () => page.evaluate(() => window.asked);
    await page.click("#search-btn");
    await page.fill("#search", "keeps");
    await settle(500);
    assert((await asked()) === 1 && (await staged()) && !(await page.inputValue("#search")), "searching asks");
    await page.click("#discard-btn");
    await page.click("#search-btn");
    await page.fill("#search", "keeps");
    await settle(700);
    await edit(0, "keeps c, edited");
    await page.evaluate(() => { window.asked = 0; window.confirm = () => { window.asked++; return false; }; });
    await page.press("#search", "Escape");
    await settle(300);
    assert((await asked()) === 1 && /Save 1 row/.test(await staged()) && (await page.inputValue("#search")) === "keeps", "clearing the search asks");
    await page.evaluate(() => (window.confirm = window.realConfirm));
    await page.click("#discard-btn");
    await page.click("#search-clear");
    await settle(400);
    const like = { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "label", operator: "starts with", value: "keeps", after: "and" }] };
    await go(`#table=tag&view=table&sort=id:desc&filter=${encodeURIComponent(JSON.stringify(like))}`);
    assert((await page.locator("#filter-bar .pill .remove").count()) === 1, "a filter from the link");
    await edit(0, "keeps c, edited");
    await page.evaluate(() => { window.realConfirm = window.confirm; window.confirm = () => false; });
    await page.locator("#filter-bar .remove").click();
    await settle(300);
    assert((await page.locator("#filter-bar .remove").count()) === 1 && /Save 1 row/.test(await staged()), "the filter still in use is still shown");
    await page.evaluate(() => (window.confirm = window.realConfirm));
    await page.locator("#filter-bar .remove").click();
    await settle(300);
    assert(!(await page.locator("#filter-bar .remove").count()) && !(await staged()), "and goes once agreed");

    // an export holds the columns of the table it was started for
    await go("#table=post&view=table");
    await page.click("#export-btn");
    const file = page.waitForEvent("download");
    await page.locator("#menu .m-item", { hasText: "CSV" }).first().click();
    await tableLink(/^tag$/).click();
    const head = require("node:fs").readFileSync(await (await file).path(), "utf8").split("\n")[0];
    assert(/id/.test(head) && /title/.test(head), "the post's columns: " + head);
    await page.unroute("**/api", wait);
    const left = (await api({ procedure: "query", table: "Tag", pageIndex: 0, pageSize: 100 })).rows.filter((r) => /^keeps/.test(r.label));
    await api({ procedure: "delete", table: "Tag", rows: left.map((r) => ({ id: r.id })) });
  });

  await step("two tabs: a view or a column setting stored in one outlives what the other stores", async () => {
    await go("#table=post&view=table");
    const other = await page.context().newPage();
    try {
      await other.goto(BASE + "#table=tag&view=table");
      await other.waitForSelector("#grid tbody tr[data-r]");
      const saveView = async (p, name) => {
        await p.click("#views-btn");
        await p.locator("#menu button", { hasText: /Save current view|^Update/ }).click();
        await p.fill('#popover [aria-label="View name"]', name);
        await p.keyboard.press("Enter");
      };
      await saveView(page, "first tab");
      await saveView(other, "of tag");
      await other.goto(BASE + "#table=post&view=table&sort=id:desc");
      await other.waitForSelector('#grid thead th .name >> text="title"');
      await saveView(other, "second tab");
      await saveView(page, "first tab again");
      await page.click("#views-btn");
      const menu = await page.textContent("#menu");
      for (const name of ["first tab", "second tab", "first tab again"]) assert(menu.includes(name), `${name}: ${menu}`);
      await page.keyboard.press("Escape");
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:views:better-sqlite3:")))));
      assert(Object.values(stored).flat().some((v) => v.name === "of tag"), "another table's view");
    } finally {
      await other.close();
      await page.evaluate(() => localStorage.removeItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:views:better-sqlite3:"))));
      await page.reload();
      await page.waitForSelector("#grid tbody tr[data-r]");
    }
  });

  await step("a slow server: another table's rows go at once, and a running query isn't run again", async () => {
    await go("#table=post");
    let ran = 0;
    const wait = async (route) => {
      const { procedure } = route.request().postDataJSON();
      if (procedure === "raw") ran++;
      if (/^(query|raw)$/.test(procedure)) await new Promise((r) => setTimeout(r, 700));
      await route.continue();
    };
    await page.route("**/api", wait);
    await tableLink(/^tag$/).click();
    await page.waitForTimeout(400); // not settle(): that would wait for the rows
    assert((await rowCount()) === 0 && /Loading/.test(await page.textContent("#view-table")), `the posts are gone while the tags load: ${await rowCount()} ${(await page.textContent("#grid-wrap")).slice(0, 300)}`);
    await page.waitForSelector("#grid tbody tr[data-r]");
    await openView("sql");
    await page.click("#sql-editor .cm-content");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("SELECT 1 AS one");
    await page.keyboard.press("Escape");
    for (let i = 0; i < 3; i++) await page.keyboard.press("ControlOrMeta+Enter");
    await settle(1200);
    assert(ran === 1, `ran ${ran} times`);
    await page.unroute("**/api", wait);
  });

  await step("review staged changes: old → new per cell, revert one, save from the panel", async () => {
    await go("#table=post");
    const v = await colIndex("views");
    const t = await colIndex("title");
    const before = { v0: (await cell(0, v).textContent()).trim(), t0: (await cell(0, t).textContent()).trim(), v2: (await cell(2, v).textContent()).trim() };
    const edit = async (r, c, val) => { await cell(r, c).dblclick(); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.type(val); await page.keyboard.press("Enter"); };
    await edit(0, v, "4242");
    await edit(0, t, "Reviewed title");
    await edit(2, v, "7");
    await page.click("#review-btn");
    await page.waitForSelector("#popover .review");
    assert(/3 changed cells in 2 rows/.test(await page.textContent("#popover .imp-head")), await page.textContent("#popover .imp-head"));
    const first = await page.locator("#popover .rv-row").first().innerText();
    assert(first.includes(`${before.v0}\n→\n4242`) && first.includes(`${before.t0}\n→\nReviewed title`), first);
    // put views of the first row back; the grid follows
    await page.locator("#popover .rv-row").first().locator(".rv-revert").first().click();
    assert(/2 changed cells in 2 rows/.test(await page.textContent("#popover .imp-head")), await page.textContent("#popover .imp-head"));
    assert((await cell(0, v).textContent()).trim() === before.v0, "reverted in the grid");
    await page.click("#review-save");
    await page.waitForSelector(".toast:has-text('Saved 2 rows')");
    await settle(600);
    assert((await cell(0, t).textContent()).trim() === "Reviewed title" && (await cell(2, v).textContent()).trim() === "7", "saved");
    // put the data back for the steps after this one
    await edit(0, t, before.t0);
    await edit(2, v, before.v2);
    await page.click("#save-btn");
    await page.waitForSelector(".toast:has-text('Saved 2 rows')");
    await settle(600);
  });

  await step("insert menu: generate sample rows as drafts", async () => {
    await go("#table=post");
    await page.click("#insert-more");
    await page.click("#sample-item");
    await page.fill("#sample-count", "3");
    await page.click("#sample-go");
    await page.waitForSelector(".toast:has-text('Created 3 draft rows')");
    assert((await page.textContent("#save-btn")) === "Save 3 rows", await page.textContent("#save-btn"));
    const a = await colIndex("authorId"), t = await colIndex("title"), v = await colIndex("views");
    for (const r of [0, 1, 2]) {
      assert(/^[1-8]$/.test((await cell(r, a).textContent()).trim()), "a real author: " + (await cell(r, a).textContent()));
      assert(/ \d+$/.test((await cell(r, t).textContent()).trim()), "a sample title: " + (await cell(r, t).textContent()));
      assert(/^\d+$/.test((await cell(r, v).textContent()).trim()), "a number: " + (await cell(r, v).textContent()));
    }
    await page.click("#discard-btn");
  });

  await step("sample rows fit types with a notation of their own", async () => {
    // the demo database has none of these types: the UI is told that Post's columns are
    const types = { views: { type: "decimal", dbType: "numeric", precision: 4, scale: 2 }, body: { type: "time", dbType: "time", group: "time" }, title: { type: "int4range", dbType: "int4range", group: "raw" } };
    await page.route("**/api", async (route) => {
      if (!/"introspect"/.test(route.request().postData() || "")) return route.fallback();
      const response = await route.fetch();
      const json = await response.json();
      json.result.driver = "postgres";
      for (const c of json.result.tables.find((t) => t.id === "Post").columns) Object.assign(c, types[c.name]);
      await route.fulfill({ response, json });
    });
    try {
      await go("#table=post");
      await page.reload();
      await settle(900);
      await page.click("#insert-more");
      await page.click("#sample-item");
      await page.fill("#sample-count", "20");
      if (await page.locator("#popover input[type=checkbox]").count()) await page.locator("#popover input[type=checkbox]").first().check();
      await page.click("#sample-go");
      await page.waitForSelector(".toast:has-text('Created 20 draft rows')");
      for (const [name, want] of [["views", /^\d{1,2}\.\d\d$/], ["body", /^\d\d:\d\d:\d\d$/], ["title", /^\[\d+,\d+\)$/]]) {
        const at = await colIndex(name);
        for (let r = 0; r < 5; r++) assert(want.test((await cell(r, at).textContent()).trim()), `${name}: ${await cell(r, at).textContent()}`);
      }
      await page.click("#discard-btn");
      // a simple-array is stored with commas between its elements, so none of them can have one
      Object.assign(types, { title: { type: "simple-array", dbType: "text", group: "string", isArray: true } });
      await page.reload();
      await settle(900);
      await page.click("#insert-more");
      await page.click("#sample-item");
      await page.click("#sample-go");
      await page.waitForSelector(".toast:has-text('Created 10 draft rows')");
      const list = (await cell(0, await colIndex("title")).textContent()).trim();
      assert(/^\["[\w ]+","[\w ]+"\]$/.test(list), list);
      await page.click("#discard-btn");
    } finally {
      await page.unroute("**/api");
      await page.reload();
      await settle(900);
    }
  });

  await step("arrays of booleans, enums and dates are shown and edited as lists", async () => {
    // only PostgreSQL has them: the UI is told that Post has, and gets such values
    const lists = { title: ["boolean", [true, false]], body: ["enum", ["x", "y"]], views: ["datetime", ["2026-01-05T10:00:00.000Z"]] };
    let saved = null;
    await page.route("**/api", async (route) => {
      const { procedure, ...req } = JSON.parse(route.request().postData() || "{}");
      if (procedure === "save") { saved = req; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { message: "seen" } }) }); }
      if (procedure !== "introspect" && !(procedure === "query" && req.table === "Post")) return route.fallback();
      const response = await route.fetch();
      const json = await response.json();
      if (procedure === "query") for (const row of json.result.rows) for (const c in lists) row[c] = lists[c][1];
      else for (const c of json.result.tables.find((t) => t.id === "Post").columns) if (lists[c.name]) Object.assign(c, { group: lists[c.name][0], isArray: true, enumValues: lists[c.name][0] === "enum" ? ["x", "y"] : [] });
      await route.fulfill({ response, json });
    });
    try {
      await go("#table=post");
      await page.reload();
      await settle(900);
      for (const [name, [, value]] of Object.entries(lists)) {
        const at = await colIndex(name);
        assert((await cell(0, at).textContent()).trim() === JSON.stringify(value), `${name}: ${await cell(0, at).textContent()}`);
        await cell(0, at).dblclick();
        assert((await page.inputValue("#popover textarea")) === JSON.stringify(value), `${name} in the editor`);
        await page.keyboard.press("Enter");
        assert(!(await page.isVisible("#save-btn")), `${name}: nothing changed`);
      }
      await cell(0, await colIndex("title")).dblclick();
      await page.fill("#popover textarea", "[false]");
      await page.keyboard.press("Enter");
      await page.click("#save-btn");
      await page.waitForSelector(".toast:has-text('seen')");
      assert(JSON.stringify(saved.updates[0].changes) === '{"title":"[false]"}', JSON.stringify(saved));
      await page.click("#discard-btn");
      await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
    } finally {
      await page.unroute("**/api");
      await page.reload();
      await settle(900);
    }
  });

  await step("a day in a filter is the day the grid shows, wherever the server is", async () => {
    // at least one of these zones isn't the server's
    for (const [timezoneId, utc] of [["Asia/Phnom_Penh", false], ["America/St_Johns", false], ["Asia/Phnom_Penh", true]]) {
      const context = await browser.newContext({ viewport: { width: 1300, height: 800 }, timezoneId });
      const other = await context.newPage();
      try {
        await other.addInitScript((on) => localStorage.setItem("typeorm-studio:utc", JSON.stringify(on)), utc);
        await other.goto(BASE);
        const made = await other.evaluate(async () => {
          const api = (q) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(q) }).then((r) => r.json());
          const { result } = await api({ procedure: "introspect" });
          const t = result.tables.find((x) => x.columns.some((c) => c.group === "datetime" && c.type !== "date") && x.id === "Post");
          const c = t.columns.find((x) => x.group === "datetime" && x.type !== "date").name;
          const { result: r } = await api({ procedure: "query", table: t.id, pageIndex: 0, pageSize: 500 });
          return { column: c, table: t.tableName, values: r.rows.map((x) => x[c]).filter(Boolean) };
        });
        const day = await other.evaluate(([v, u]) => { const d = new Date(v), p = (n) => String(n).padStart(2, "0"); return u ? v.slice(0, 10) : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }, [made.values[0], utc]);
        const want = await other.evaluate(([vs, on, u]) => vs.filter((v) => { const d = new Date(v), p = (n) => String(n).padStart(2, "0"); return (u ? v.slice(0, 10) : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`) === on; }).length, [made.values, day, utc]);
        const sent = [];
        other.on("request", (r) => { if (r.method() === "POST") sent.push(r.postDataJSON()); });
        const filter = { kind: "FilterGroup", id: "root", after: "and", filters: [{ kind: "ColumnFilter", id: "a", column: made.column, operator: "=", value: day, after: "and" }] };
        await other.goto(`${BASE}?zone#table=${made.table}&view=table&filter=${encodeURIComponent(JSON.stringify(filter))}`);
        await other.waitForFunction((n) => document.querySelector("#row-count")?.textContent.includes(`of ${n.toLocaleString()} row`), want);
        assert(sent.filter((r) => r.procedure === "query").every((r) => r.timeZone === (utc ? "UTC" : timezoneId)), JSON.stringify(sent[0]));
      } finally {
        await context.close();
      }
    }
  });

  await step("a column with a transformer takes what it shows, whatever its type", async () => {
    // the demo has none: the UI is told that Post's views have one, that shows a price for cents
    let saved = null;
    await page.route("**/api", async (route) => {
      const { procedure, ...req } = JSON.parse(route.request().postData() || "{}");
      if (procedure === "save") { saved = req; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { message: "seen" } }) }); }
      if (procedure !== "introspect" && !(procedure === "query" && req.table === "Post")) return route.fallback();
      const response = await route.fetch();
      const json = await response.json();
      if (procedure === "query") for (const row of json.result.rows) Object.assign(row, { views: 12.34, body: { x: 1 } });
      else for (const c of json.result.tables.find((t) => t.id === "Post").columns) if (/^(views|body)$/.test(c.name)) c.hasTransformer = true;
      await route.fulfill({ response, json });
    });
    try {
      await go("#table=post");
      await page.reload();
      await settle(900);
      await cell(0, await colIndex("views")).dblclick();
      await page.fill("#popover input", "0.5");
      await page.keyboard.press("Enter");
      await page.click("#save-btn");
      await page.waitForSelector(".toast:has-text('seen')");
      assert(saved.updates[0].changes.views === "0.5", JSON.stringify(saved));
      await page.click("#discard-btn");
      await page.click("#insert-more");
      await page.click("#sample-item");
      await page.fill("#sample-count", "2");
      await page.click("#sample-go");
      await page.waitForSelector(".toast:has-text('Created 2 draft rows')");
      assert((await cell(0, await colIndex("views")).textContent()).trim() === "12.34", "sample rows have values like the others");
      assert((await cell(1, await colIndex("body")).textContent()).trim() === '{"x":1}', await cell(1, await colIndex("body")).textContent());
      await page.click("#discard-btn");
      await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
    } finally {
      await page.unroute("**/api");
      await page.reload();
      await settle(900);
    }
  });

  await step("a SET's values are ticked in its editor", async () => {
    // only MySQL has one: the UI is told that Post's title is
    let saved = null;
    await page.route("**/api", async (route) => {
      const { procedure, ...req } = JSON.parse(route.request().postData() || "{}");
      if (procedure === "save") { saved = req; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: false, error: { message: "seen" } }) }); }
      if (procedure !== "introspect" && !(procedure === "query" && req.table === "Post")) return route.fallback();
      const response = await route.fetch();
      const json = await response.json();
      if (procedure === "query") for (const row of json.result.rows) row.title = ["mon"];
      else Object.assign(json.result.tables.find((t) => t.id === "Post").columns.find((c) => c.name === "title"), { type: "set", isArray: true, enumValues: ["mon", "tue", "all day"] });
      await route.fulfill({ response, json });
    });
    try {
      await go("#table=post");
      await page.reload();
      await settle(900);
      const title = cell(0, await colIndex("title"));
      const ticked = () => page.$$eval("#popover .opt-ticks input", (x) => x.filter((i) => i.checked).map((i) => i.value).join());
      await title.dblclick();
      assert((await ticked()) === "mon", await ticked());
      await page.fill("#popover textarea", "all day, mon");
      assert((await ticked()) === "mon,all day", "ticks follow what is typed: " + (await ticked()));
      await page.locator("#popover .opt-ticks label", { hasText: "tue" }).click();
      assert((await page.inputValue("#popover textarea")) === '["mon","tue","all day"]', await page.inputValue("#popover textarea"));
      await page.locator("#popover .opt-ticks label", { hasText: "mon" }).click();
      await page.keyboard.press("Enter");
      assert((await title.textContent()).trim() === '["tue","all day"]', await title.textContent());
      await page.click("#save-btn");
      await page.waitForSelector(".toast:has-text('seen')");
      assert(saved.updates[0].changes.title === '["tue","all day"]', JSON.stringify(saved));
      await page.click("#discard-btn");
      await title.dblclick();
      await page.keyboard.press("Enter");
      assert(!(await page.isVisible("#save-btn")), "nothing changed");
      await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
    } finally {
      await page.unroute("**/api");
      await page.reload();
      await settle(900);
    }
  });

  await step("compare two selected rows, differences marked", async () => {
    await go("#table=user");
    await page.locator("#grid tbody td.rowsel").nth(0).click();
    assert(!(await page.isVisible("#compare-btn")), "needs two rows");
    await page.locator("#grid tbody td.rowsel").nth(1).click();
    await page.click("#compare-btn");
    await page.waitForSelector("#compare-table");
    const heads = await page.locator("#compare-table thead th").allTextContents();
    assert(heads.join("|") === "column|id = 1|id = 2", heads.join("|"));
    const diff = await page.locator("#compare-table tr.diff th").allTextContents();
    const differ = await page.$$eval("#compare-table tbody tr", (trs) => trs.filter((tr) => tr.cells[1].textContent !== tr.cells[2].textContent).map((tr) => tr.cells[0].textContent));
    assert(diff.includes("email") && diff.includes("name") && diff.join() === differ.join(), `${diff.join()} marked, ${differ.join()} differ`);
    assert((await page.textContent("#compare-summary")) === `${diff.length} columns differ`, await page.textContent("#compare-summary"));
    await page.check("#compare-only");
    assert((await page.locator("#compare-table tbody tr").count()) === diff.length, "only differences");
    await page.uncheck("#compare-only");
    await page.keyboard.press("Escape");
    for (const i of [0, 1]) await page.locator("#grid tbody td.rowsel").nth(i).click();
    await go("#table=post"); // where the next step expects to be
  });

  await step("Ctrl/⌘+A selects every loaded cell; Shift+PageDown extends a range", async () => {
    const t = await colIndex("title");
    await cell(2, t).click();
    await page.keyboard.press("ControlOrMeta+a");
    const all = await page.locator("#grid td[data-r]").count();
    const picked = await page.locator("#grid td.in-range, #grid td.focus").count();
    assert(all > 0 && picked === all, `${picked} of ${all} cells`);
    const rows = new Set(await page.$$eval("#grid td[data-r]", (tds) => tds.map((td) => td.dataset.r))).size;
    assert((await page.evaluate(() => window.getSelection().toString())) === "", "no page text selected");
    await page.keyboard.press("ControlOrMeta+c");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    assert(clip.split("\n").length === rows, `${clip.split("\n").length} lines`);
    await cell(0, t).click();
    await page.keyboard.press("Shift+PageDown");
    assert((await page.locator(`#grid td.in-range[data-c="${t}"]`).count()) >= 10, "page range");
    await page.keyboard.press("Escape");
  });

  await step("a range of cells shows count, sum, average, min and max in the footer", async () => {
    const v = await colIndex("views");
    await cell(0, v).click();
    assert(await page.locator("#sel-stats").isHidden(), "one cell: no summary");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    const nums = [];
    for (const r of [0, 1, 2]) nums.push(Number((await cell(r, v).textContent()).replace(/[^\d.-]/g, "")));
    const sum = nums.reduce((a, b) => a + b, 0);
    const text = await page.textContent("#sel-stats");
    assert(text.startsWith("3 cells · 3 values"), text);
    assert(text.includes(`Sum ${sum.toLocaleString()}`) && text.includes(`Max ${Math.max(...nums).toLocaleString()}`), text);
    await page.click("#sel-stats");
    await settle(200);
    assert((await page.evaluate(() => navigator.clipboard.readText())) === text, "copied");
    await cell(0, v).click();
    assert(await page.locator("#sel-stats").isHidden(), "range cleared");
  });

  await step("row selection: copy as JSON, Delete N rows", async () => {
    await page.locator("#grid tbody td.rowsel").nth(0).click();
    await page.locator("#grid tbody td.rowsel").nth(2).click({ modifiers: ["Shift"] });
    assert(/Delete 3 rows/.test(await page.textContent("#delete-btn")), await page.textContent("#delete-btn"));
    await page.click("#copy-btn");
    await page.locator("#menu .m-item", { hasText: "JSON" }).click();
    await settle(200);
    const json = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    assert(json.length === 3 && "title" in json[0], "copied JSON");
    await page.locator("#grid tbody td.rowsel").nth(1).click();
    await page.locator("#grid tbody td.rowsel").nth(2).click();
    await page.click("#delete-btn");
    await settle(700);
    assert(/of 55 rows/.test(await counter()), await counter());
  });

  await step("insert row shows placeholders and saves required text as empty string", async () => {
    await go("#table=tag&view=table");
    await page.click("#insert-btn");
    const ph = await page.$$eval("#grid tbody tr.new td", (tds) => tds.map((t) => t.textContent));
    assert(ph.includes("(default value)") && ph.includes("(empty string)"), ph.join("|"));
    await cell(0, await colIndex("label")).dblclick();
    await page.fill("#popover textarea", "e2e");
    await page.keyboard.press("Enter");
    await page.click("#save-btn");
    await settle(600);
    assert(/of 5 rows/.test(await counter()), await counter());
    await page.click("#insert-btn");
    await page.click("#save-btn");
    await settle(600);
    assert(/of 6 rows/.test(await counter()), "empty-string label inserted: " + (await counter()));
  });

  await step("relation arrows: FK → parent row, back-reference → children", async () => {
    await go("#table=post&view=table");
    // the arrow is a link: Ctrl/Cmd+click opens the referenced row in a new tab, this one stays
    const fk = cell(0, await colIndex("authorId")).locator(".go");
    await cell(0, await colIndex("authorId")).hover();
    const [tab] = await Promise.all([page.context().waitForEvent("page"), fk.click({ modifiers: ["ControlOrMeta"] })]);
    await tab.waitForSelector("#grid tbody tr[data-r]");
    await tab.waitForTimeout(600);
    assert(/table=user/.test(tab.url()) && (await tab.textContent("#row-count")) === "1 row", "new tab: " + tab.url());
    await tab.close();
    assert(/table=post/.test(page.url()), "this tab stays: " + page.url());
    await fk.click();
    await settle(600);
    assert(/table=user/.test(page.url()) && (await page.textContent("#row-count")) === "1 row", page.url());
    const postsCol = (await page.$$eval("#grid thead th", (ths) => ths.map((th) => th.textContent.trim()))).findIndex((x) => x === "posts") - 1;
    await cell(0, postsCol).locator(".go").click();
    await settle(600);
    assert(/table=post/.test(page.url()) && (await page.locator(".pill").count()) === 1, "filtered children");
  });

  await step("row preview counts related rows, and the count matches the rows the link opens", async () => {
    for (const table of ["user", "tag"]) {
      await go(`#table=${table}&view=table`);
      await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
      await cell(0, 0).click();
      if ((await page.getAttribute("#preview-btn", "aria-expanded")) !== "true") await page.click("#preview-btn");
      const badge = page.locator(".rp-rel .rp-count").first();
      await page.waitForFunction(() => /^\d[\d,]*$/.test(document.querySelector(".rp-rel .rp-count")?.textContent || ""));
      const n = Number((await badge.textContent()).replace(/,/g, ""));
      if (table === "user") {
        // the count lookups (LIMIT 1) stay out of the Console; the grid's own query (LIMIT 25) is there
        await openView("console");
        const logged = await page.locator("#console").innerText();
        assert(/LIMIT 25/i.test(logged) && !/LIMIT 1\b/i.test(logged), "Console: " + logged.slice(-400));
        await page.goBack();
        await settle(500);
      }
      await page.locator(".rp-rel").first().click();
      await settle(600);
      const m = /of ([\d,]+) rows/.exec(await counter());
      const shown = m ? Number(m[1].replace(/,/g, "")) : 0;
      assert(shown === n, `${table}: badge ${n}, table shows ${await counter()}`);
      if ((await page.getAttribute("#preview-btn", "aria-expanded")) === "true") await page.click("#preview-btn");
    }
  });

  await step("table list: search Enter opens the first match; arrows move; focus stays on the list", async () => {
    await go("#table=post&view=table");
    await page.click("#tables-search-btn");
    await page.keyboard.type("ta");
    await page.keyboard.press("Enter");
    await settle(500);
    assert(/table=post_tags_tag/.test(page.url()), "first match opened: " + page.url());
    await page.fill("#tables-search", "");
    await page.keyboard.press("ArrowDown");
    assert(await page.evaluate(() => document.activeElement?.querySelector(".t-name")?.textContent === "post"), "ArrowDown enters the list");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert(await page.evaluate(() => document.activeElement?.querySelector(".t-name")?.textContent === "profile"), "arrows move");
    await page.keyboard.press("Enter");
    await settle(500);
    assert(/table=profile/.test(page.url()), page.url());
    assert(await page.evaluate(() => document.activeElement?.matches("#tables a.active[aria-current=page]")), "focus stays on the opened table");
    await page.keyboard.press("End");
    assert(await page.evaluate(() => document.activeElement?.querySelector(".t-name")?.textContent === "user"), "End");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    assert(await page.evaluate(() => document.activeElement?.id === "tables-search"), "ArrowUp from the top goes back to search");
    await page.keyboard.press("Escape");
    assert(await page.locator("#tables-search-wrap").isHidden(), "Escape closes the search");
    await go("#table=post&view=table");
  });

  await step("table menu (right-click in the sidebar): query in SQL, Visualizer, new tab, copy name", async () => {
    await go("#table=post&view=table");
    const pick = async (name, act) => {
      await tableLink(new RegExp(`^${name}$`)).click({ button: "right" });
      await page.waitForSelector(`#menu [data-act="${act}"]`);
      assert(await page.evaluate(() => document.activeElement?.closest("#menu") !== null), "menu has focus");
      await page.click(`#menu [data-act="${act}"]`);
      await settle(500);
    };
    await pick("profile", "sql");
    await page.waitForFunction(() => /FROM "profile"\s+LIMIT 100;/.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForFunction(() => /rows? ·/.test(document.querySelector("#sql-status").textContent));
    await pick("tag", "viz");
    await page.waitForSelector('#erd-panel:not(.hidden)');
    assert(/tag/.test(await page.textContent("#erd-panel")) && /view=visualizer/.test(page.url()), "tag selected in the diagram");
    const [popup] = await Promise.all([page.context().waitForEvent("page"), pick("user", "new-tab")]);
    await popup.waitForLoadState();
    assert(/table=user/.test(popup.url()) && /view=table/.test(popup.url()), popup.url());
    await popup.close();
    await pick("post_tags_tag", "copy-name");
    assert((await page.evaluate(() => navigator.clipboard.readText())) === "post_tags_tag", "copied");
    // keyboard: the context-menu key opens it on the focused table; Escape returns focus there
    await tableLink(/^post$/).focus();
    await page.keyboard.press("Shift+F10");
    await page.waitForSelector('#menu [data-act="open"]');
    await page.keyboard.press("Escape");
    assert(await page.evaluate(() => document.activeElement?.querySelector(".t-name")?.textContent === "post"), "focus back on the table");
    await go("#table=post&view=table");
  });

  await step("Ctrl/Cmd+Enter on a cell follows its foreign key or relation", async () => {
    await go("#table=post&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    await page.keyboard.press("Escape");
    await cell(0, await colIndex("title")).click();
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForFunction(() => /reference another table/.test(document.querySelector("#toast").textContent));
    assert(/table=post/.test(page.url()), "stayed");
    const author = (await cell(0, await colIndex("authorId")).textContent()).trim();
    await cell(0, await colIndex("authorId")).click({ position: { x: 8, y: 8 } }); // not on its arrow
    assert(/table=post/.test(page.url()), "the click only focused the cell");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    assert(/table=user/.test(page.url()) && (await page.textContent("#row-count")) === "1 row", "followed the FK: " + page.url());
    assert((await cell(0, await colIndex("id")).textContent()).trim() === author, "the referenced user");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const postsCol = (await page.$$eval("#grid thead th", (ths) => ths.map((th) => th.textContent.trim()))).findIndex((x) => x === "posts") - 1;
    await cell(0, postsCol).click({ position: { x: 8, y: 8 } });
    assert(/table=user/.test(page.url()), "the click only focused the cell");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    assert(/table=post/.test(page.url()) && (await page.locator(".pill").count()) === 1, "followed the relation");
    await go("#table=post&view=table");
  });

  await step("ids are cut in the middle so their distinct end shows; the cell keeps the whole value", async () => {
    await go("#table=post&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const idc = cell(0, await colIndex("id"));
    const full = (await idc.textContent()).trim();
    assert(/^[0-9a-f-]{36}$/.test(full), "whole uuid in the cell: " + full);
    assert((await idc.locator(".mid-b").textContent()) === full.slice(-8), "the end is its own part");
    const box = await idc.boundingBox(), end = await idc.locator(".mid-b").boundingBox();
    assert(end.x + end.width <= box.x + box.width + 1, "the end is inside the cell");
    // a search that matches the id highlights it as usual
    await go(`#table=post&view=table&search=${full.slice(0, 8)}`);
    await page.waitForSelector("#grid tbody td mark");
    assert(!(await cell(0, await colIndex("id")).locator(".mid").count()), "plain text while highlighted");
    await go("#table=post&view=table");
  });

  await step("filter: boolean and enum values are suggested", async () => {
    const addFilter = async (table, column) => {
      await go(`#table=${table}&view=table`);
      await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
      await page.click("#filter-btn");
      await page.keyboard.type(column);
      await page.keyboard.press("Enter");
      await page.keyboard.type("equal");
      await page.keyboard.press("Enter");
      const input = page.locator(".pill input.val").last();
      const list = await input.getAttribute("list");
      return { input, options: list ? await page.$$eval(`#${list} option`, (o) => o.map((x) => x.value)) : [] };
    };
    let r = await addFilter("post", "published");
    assert(JSON.stringify(r.options) === '["true","false"]', JSON.stringify(r.options));
    assert((await r.input.getAttribute("placeholder")) === "true / false", "placeholder");
    r = await addFilter("user", "role");
    assert(JSON.stringify(r.options) === '["admin","editor","reader"]', JSON.stringify(r.options));
    await r.input.fill("editor");
    await r.input.press("Enter");
    await settle(500);
    assert(/of 3 rows/.test(await counter()), "3 editors: " + (await counter()));
    r = await addFilter("user", "email");
    assert(r.options.length === 0 && !(await r.input.getAttribute("list")), "no suggestions for free text");
    await go("#table=post&view=table");
  });

  await step("click a header to select its column; Shift+click extends; Ctrl+C copies it", async () => {
    await go("#table=post&view=table&size=10");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const t = await colIndex("title"), v = await colIndex("views");
    await page.locator("#grid thead th").nth(t + 1).locator(".name").click();
    assert(await page.evaluate(() => document.activeElement?.id === "grid-wrap"), "grid focused");
    await page.keyboard.press("ControlOrMeta+c");
    let lines = (await page.evaluate(() => navigator.clipboard.readText())).split("\n");
    assert(lines.length === 10 && lines[0] === (await cell(0, t).textContent()).trim(), "10 titles: " + lines.length);
    assert(/of \d+ rows/.test(await counter()) && (await page.locator("#grid td.in-range").count()) >= 9, "range painted");
    await page.locator("#grid thead th").nth(v + 1).locator(".name").click({ modifiers: ["Shift"] });
    await page.keyboard.press("ControlOrMeta+c");
    lines = (await page.evaluate(() => navigator.clipboard.readText())).split("\n");
    assert(lines.length === 10 && lines[0].split("\t").length === Math.abs(v - t) + 1, "columns title..views: " + lines[0]);
    // Ctrl+Space selects the focused cell's column
    await page.keyboard.press("Escape");
    await cell(3, t).click();
    await page.keyboard.press("Control+Space");
    await page.keyboard.press("ControlOrMeta+c");
    assert((await page.evaluate(() => navigator.clipboard.readText())).split("\n").length === 10, "Ctrl+Space");
    // a resize drag that ends on the header doesn't select anything
    await page.keyboard.press("Escape");
    const h = page.locator("#grid thead th").nth(t + 1).locator(".resize");
    const b = await h.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x - 40, b.y + b.height / 2, { steps: 4 });
    await page.mouse.up();
    assert((await page.locator("#grid td.in-range").count()) === 0, "no selection after a resize");
    await go("#table=post&view=table");
  });

  await step("Ctrl/Cmd+D fills the top value down the selected cells", async () => {
    await go("#table=post&view=table&sort=views:desc");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const t = await colIndex("title"), b = await colIndex("published");
    const top = (await cell(0, t).textContent()).trim(), flag = (await cell(0, b).textContent()).trim();
    await page.keyboard.press("Escape");
    await cell(0, t).click();
    await cell(3, b).click({ modifiers: ["Shift"] }); // the block from title to published, rows 0-3
    await page.keyboard.press("ControlOrMeta+d");
    for (let r = 1; r <= 3; r++) {
      assert((await cell(r, t).textContent()).trim() === top, `row ${r} title`);
      assert((await cell(r, b).textContent()).trim() === flag, `row ${r} published`);
    }
    // cells that already held the value aren't edits: the three titles below the first one are
    assert((await page.locator(`#grid td.edited[data-c="${t}"]`).count()) === 3, "staged as edits");
    assert(await page.locator("#discard-btn").isVisible(), "pending edits shown");
    await page.click("#discard-btn");
    assert((await page.locator("#grid td.edited").count()) === 0, "nothing staged after discard");
    // one cell: nothing to fill, says how
    await cell(2, t).click();
    await page.keyboard.press("ControlOrMeta+d");
    await page.waitForFunction(() => /Shift\+↓/.test(document.querySelector("#toast").textContent));
  });

  await step("pagination: next/last/first, page input, page size, infinite scroll", async () => {
    await go("#table=post&view=table");
    await page.click("#pg-next"); await settle(400);
    assert(/26–50/.test(await counter()), await counter());
    await page.click("#pg-last"); await settle(400);
    assert((await page.inputValue("#pg-input")) === "3", "last page");
    await page.fill("#pg-input", "2"); await page.press("#pg-input", "Enter"); await settle(400);
    assert(/26–50/.test(await counter()), await counter());
    const pageSize = async (n) => { // a listbox picker, not a <select>
      await page.click("#pg-size");
      await page.locator('#menu [role="option"]', { hasText: new RegExp(`^${n}\\b`) }).click();
      await settle(400);
    };
    await pageSize(10);
    assert((await rowCount()) === 10, "10 rows");
    assert(/10 rows per page/.test(await page.textContent("#pg-size")), "page size label");
    await go("#table=tag&view=table");
    assert(/10 rows per page/.test(await page.textContent("#pg-size")), "the size picked last applies to a link without one");
    await go("#table=post&view=table&size=50");
    assert(/^1–50 of/.test(await counter()), "a link's own size wins: " + (await counter()));
    await go("#table=post&view=table");
    await pageSize(25);
    await page.locator("label.toggle", { hasText: "infinite scroll" }).click(); await settle(500);
    assert((await rowCount()) === 25, "first chunk");
    await page.locator("#grid-wrap").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await settle(800);
    // Only the rows in view are rendered, so read the loaded count from the counter rather than counting rows.
    assert(/^50 of /.test(await counter()), "appended: " + (await counter()));
    await page.locator("label.toggle", { hasText: "infinite scroll" }).click(); await settle(400);
  });

  await step("column resize persists across reloads", async () => {
    const th = page.locator("#grid thead th", { has: page.locator('.name:text-is("body")') });
    const w0 = (await th.boundingBox()).width;
    const hb = await th.locator(".resize").boundingBox();
    await page.mouse.move(hb.x + 2, hb.y + 10); await page.mouse.down();
    await page.mouse.move(hb.x + 150, hb.y + 10, { steps: 5 }); await page.mouse.up();
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const w1 = (await page.locator("#grid thead th", { has: page.locator('.name:text-is("body")') }).boundingBox()).width;
    assert(Math.abs(w1 - (w0 + 148)) < 6, `${w0} -> ${w1}`);
  });

  await step("fit columns to their values: button, double-click on one edge, reset", async () => {
    await go("#table=post&view=table");
    const widths = () => page.$$eval("#grid thead th", (ths) => Object.fromEntries(ths.slice(1).map((th) => [th.querySelector(".name").textContent, Math.round(th.getBoundingClientRect().width)])));
    // cells whose text is cut off, leaving out columns at the width limit
    const cut = () => page.$$eval("#grid td[data-c], #grid th .name", (ns) => ns.filter((n) => n.closest("td, th").offsetWidth < 480 && [n, ...n.querySelectorAll("span")].some((x) => x.scrollWidth > x.clientWidth + 1 && x.clientWidth > 0)).length);
    const start = await widths();
    await page.click("#fit-btn");
    const fit = await widths();
    assert((await cut()) === 0, `${await cut()} values cut off after fitting`);
    assert(fit.published < start.published && fit.id > start.id, `short values shrink, long ones grow: ${JSON.stringify(start)} -> ${JSON.stringify(fit)}`);
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    assert((await widths()).id === fit.id, "kept after a reload");
    // one column, while another is pinned
    await page.click("#columns-btn"); await page.locator("#menu .m-item", { hasText: "Reset column widths" }).click();
    assert((await widths()).id < fit.id && (await page.evaluate(() => !JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:widths:better-sqlite3:")))).Post)), "reset");
    const base = await widths();
    const th = (name) => page.locator("#grid thead th", { has: page.locator(`.name:text-is("${name}")`) });
    await th("title").hover(); await th("title").locator('button[aria-label="Pin column"]').click();
    const edge = await th("published").locator(".resize").boundingBox();
    await page.mouse.dblclick(edge.x + 3, edge.y + 10);
    const one = await widths();
    assert(Math.abs(one.published - fit.published) <= 1 && one.published < base.published, `published: ${base.published} -> ${one.published}, fit ${fit.published}`);
    assert(one.id >= base.id, "other columns keep their width");
    await th("title").hover(); await th("title").locator('button[aria-label="Unpin column"]').click();
    await page.click("#columns-btn"); await page.locator("#menu .m-item", { hasText: "Reset column widths" }).click();
  });

  await step("visualizer: cards, relation lines, zoom, drift panel", async () => {
    await openView("visualizer");
    await settle(900);
    assert((await page.locator("#viz-stage .erd").count()) === 5, "cards");
    assert((await page.locator("#viz-lines path").count()) >= 4, "lines");
    const t0 = await page.locator("#viz-stage").evaluate((e) => e.style.transform);
    await page.click("#zoom-in");
    const t1 = await page.locator("#viz-stage").evaluate((e) => e.style.transform);
    assert(t0 !== t1, "zoom changes transform");
    await page.click("#drift-btn"); await settle(800);
    const side = await page.textContent("#drift-panel");
    assert(/In sync|MariaDB 10.10\+/.test(side), side.slice(0, 80));
  });

  await step("table details list the indexes and constraints the database has", async () => {
    await page.click("#drift-btn"); // close the drift panel
    await page.click('#viz-stage .erd[data-id="User"]');
    await page.waitForSelector('#ep-body [data-sec="constraints"]');
    const idx = await page.innerText('#ep-body [data-sec="indexes"]');
    assert(/Primary key/.test(idx) && /\bid\b/.test(idx), idx);
    const cons = await page.innerText('#ep-body [data-sec="constraints"]');
    assert(/unique/.test(cons) && /email/.test(cons), cons);
    await page.keyboard.press("Escape");
    await go("#table=post");
    await page.click("#info-btn");
    await page.waitForSelector('#rp-body [data-sec="indexes"] ul');
    assert(/Primary key/.test(await page.textContent('#rp-body [data-sec="indexes"]')), "in the table view's info panel too");
    await page.click("#info-btn");
  });

  await step("visualizer: find a table or column", async () => {
    if (!(await page.isVisible("#viz"))) await openView("visualizer");
    await page.click("#viz");
    await page.keyboard.press("Control+f");
    assert(await page.evaluate(() => document.activeElement.id === "viz-find"), "Ctrl+F focuses the find box");
    await page.keyboard.type("email");
    await page.waitForFunction(() => document.querySelector("#viz-find-count").textContent === "1 of 1");
    assert(await page.evaluate(() => document.querySelector(".erd.sel")?.dataset.id === "User"), "the only match is selected");
    assert((await page.locator(".erd.dim").count()) === 4, "the other cards are dimmed");
    assert((await page.locator('.erd .row.found[data-col="email"]').count()) === 1, "the matching column is marked");
    await page.fill("#viz-find", "post");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert(/^2 of \d+$/.test(await page.textContent("#viz-find-count")), await page.textContent("#viz-find-count"));
    await page.keyboard.press("Escape");
    assert((await page.inputValue("#viz-find")) === "" && (await page.locator(".erd.dim").count()) === 0, "Esc clears it");
    await page.keyboard.press("Escape");
  });

  await step("visualizer: export the diagram as SVG and PNG", async () => {
    const grab = async (format) => {
      await page.click("#viz-export");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click(`#menu [data-format="${format}"]`)]);
      return { name: dl.suggestedFilename(), data: fs.readFileSync(await dl.path()) };
    };
    const svg = await grab("svg");
    assert(/\.svg$/.test(svg.name), svg.name);
    const text = svg.data.toString("utf8");
    assert(text.startsWith("<svg") && /xmlns="http:\/\/www.w3.org\/2000\/svg"/.test(text), text.slice(0, 80));
    for (const t of ["post", "user", "profile", "tag", "email"]) assert(text.includes(`>${t}<`), `the SVG names ${t}`);
    assert((text.match(/<path /g) || []).length >= 4, "relation lines");
    const png = await grab("png");
    assert(/\.png$/.test(png.name) && png.data.slice(1, 4).toString() === "PNG", png.name);
  });

  await step("console lists operations with their SQL", async () => {
    await openView("console");
    await settle(400);
    // the log is per page session (like Prisma Studio); this session has at least introspect + query
    assert((await page.locator(".op").count()) >= 2, "ops: " + (await page.locator(".op").count()));
    assert((await page.locator(".op-q .box").first().textContent()).length > 10, "sql shown");
    assert(/query, /.test(await page.locator(".op-head").last().textContent()), "labels");
  });

  await step("console: search, errors only, download, open in SQL", async () => {
    const total = await page.locator(".op").count();
    await page.fill("#console-search", "COUNT(*)");
    await page.waitForFunction((n) => document.querySelectorAll(".op").length < n, total);
    assert(/of \d+ operations?/.test(await page.textContent("#console-count")), await page.textContent("#console-count"));
    for (const box of await page.locator(".op").allTextContents()) assert(/COUNT\(\*\)/i.test(box), "every match has the text");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#console-download")]);
    const ops = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
    assert(ops.length === (await page.locator(".op").count()) && ops.every((o) => o.queries.some((q) => /COUNT\(\*\)/i.test(q.sql))), "downloads what is shown");
    await page.fill("#console-search", "");
    await page.click("#console-errors");
    await page.waitForFunction(() => !document.querySelector(".op") || [...document.querySelectorAll(".op")].every((o) => o.classList.contains("err") || /failed/.test(o.textContent)));
    await page.click("#console-errors");
    await page.waitForFunction((n) => document.querySelectorAll(".op").length === n, total);
    await page.locator(".op-open").first().click();
    await page.waitForFunction(() => /view=sql/.test(location.hash));
    await page.waitForFunction(() => /SELECT/i.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
  });

  await step("SQL view: autocomplete, lint, run, history", async () => {
    await openView("sql");
    await page.waitForSelector("#sql-editor .cm-editor");
    assert(/^SQL( · .*)? — TypeORM Studio$/.test(await page.title()), "tab title: " + (await page.title()));
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select * fromm post");
    await page.waitForSelector(".cm-lint-marker-error", { timeout: 5000 });
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select title from po");
    await page.waitForSelector(".cm-tooltip-autocomplete", { timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.keyboard.type("st where views > 500");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    assert(/rows/.test(await page.textContent("#sql-status")), await page.textContent("#sql-status"));
  });

  await step("SQL view: a script shows every statement's result, and stops at an error", async () => {
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select count(*) as n from post; select 'a;b' as t; select nope from post; select 4");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForSelector("#sql-results:not(.hidden) .sql-result-item");
    assert((await page.locator(".sql-result-item").count()) === 3, "stops at the failed statement");
    assert((await page.locator(".sql-result-item").nth(1).locator("tbody td").textContent()) === "a;b", "a semicolon in a string");
    assert(/nope/.test(await page.textContent(".sql-result-item.failed")), "the error is shown");
    assert(/^3 statements · \d+ ms · stopped at statement 3$/.test(await page.textContent("#sql-status")), await page.textContent("#sql-status"));
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select title from post where views > 500");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    assert(await page.isHidden("#sql-results") && /rows/.test(await page.textContent("#sql-status")), "one statement shows the grid again");
    const run = async (sql) => {
      await page.locator("#sql-editor .cm-content").click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(sql);
      await page.keyboard.press("Escape");
      await page.keyboard.press("ControlOrMeta+Enter");
      await settle(600);
      return page.locator("#sql-grid thead th").allTextContents();
    };
    const joined = await run("select p.id, u.id, p.title from post p join user u on u.id = p.authorId where p.id = 1");
    assert(joined.join() === "id,id (2),title", "both ids: " + joined);
    const none = await run("select title, views from post where id = -1");
    assert(none.join() === "title,views" && (await page.isVisible("#sql-empty")), "columns of an empty result: " + none);
  });

  await step("SQL editor: Ctrl+F opens find & replace in the app's colours, light and dark", async () => {
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+f");
    await page.waitForSelector("#sql-editor .cm-search");
    const colours = () => page.evaluate(() => {
      const bg = (n) => getComputedStyle(n).backgroundColor;
      return { panel: bg(document.querySelector("#sql-editor .cm-panels")), field: bg(document.querySelector("#sql-editor .cm-search .cm-textfield")), page: bg(document.querySelector(".sql-top")) };
    });
    let c = await colours();
    assert(c.panel === c.page, "light: " + JSON.stringify(c));
    const theme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    c = await colours();
    assert(c.panel === c.page && c.panel !== "rgb(245, 245, 245)", "dark: " + JSON.stringify(c));
    await page.evaluate((t) => (t ? document.documentElement.setAttribute("data-theme", t) : document.documentElement.removeAttribute("data-theme")), theme);
    await page.keyboard.press("Escape");
    assert(!(await page.locator("#sql-editor .cm-search").count()), "Escape closes the panel");
  });

  await step("SQL view: Explain shows each statement's plan without running it", async () => {
    assert(await page.isVisible("#sql-explain") && await page.isHidden("#sql-analyze"), "Explain, and no Analyze on SQLite");
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type('select title from post where views > 500;\ndelete from "user" where id = 1;\ndrop table tag;');
    await page.click("#sql-explain");
    await page.waitForSelector("#sql-plan:not(.hidden) .sql-plan-item");
    assert((await page.locator(".sql-plan-text").count()) === 2, "two plans");
    assert(/SCAN|SEARCH/.test(await page.textContent(".sql-plan-text")), await page.textContent(".sql-plan-text"));
    assert(/Only SELECT/.test(await page.textContent(".sql-plan-err")), "DROP has no plan");
    assert(/^Plan of 3 statements · 1 without a plan$/.test(await page.textContent("#sql-status")), await page.textContent("#sql-status"));
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type('select count(*) as n from "user" where id = 1');
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    const n = await page.textContent("#sql-grid tbody td").catch(() => null);
    assert(await page.isHidden("#sql-plan") && n === "1", `the DELETE didn't run, and results replace the plan: ${n} · ${await page.textContent("#sql-status")}`);
  });

  await step("SQL view: Format lays the query out, undo puts it back, bad SQL is left alone", async () => {
    const text = () => page.evaluate(() => [...document.querySelectorAll("#sql-editor .cm-line")].map((l) => l.textContent).join("\n"));
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("select id, title from post where views > 500 order by views desc");
    await page.click("#sql-format");
    const formatted = await text();
    assert(/^select\n  id,\n  title\nfrom\n  post\nwhere\n  views > 500\norder by\n  views desc$/.test(formatted), formatted);
    await page.keyboard.press("ControlOrMeta+z");
    assert((await text()) === "select id, title from post where views > 500 order by views desc", "undo: " + (await text()));
    await page.keyboard.press("Shift+Alt+F");
    assert((await text()) === formatted, "shortcut formats too");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("select (( from");
    const bad = await text();
    await page.click("#sql-format");
    await page.waitForSelector(".toast.error", { timeout: 3000 });
    assert(/Can't format this SQL/.test(await page.locator(".toast.error").last().textContent()), "error toast");
    assert((await text()) === bad && bad.startsWith("select (( from"), "unchanged: " + JSON.stringify(await text()));
    await page.locator(".toast.error .toast-x").last().click().catch(() => undefined);
  });

  await step("SQL view: :name placeholders ask for values, bind them, and remember them", async () => {
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("select title from post where views >= :min and title <> :skip order by views limit :n");
    await page.click("#sql-run");
    await page.waitForSelector(".sql-params");
    assert((await page.$$eval(".sql-params code", (c) => c.map((x) => x.textContent).join(","))) === ":min,:skip,:n", "fields");
    await page.fill('.sql-params [data-name="min"]', "100");
    await page.fill('.sql-params [data-name="skip"]', "x' or '1'='1");
    await page.fill('.sql-params [data-name="n"]', "2");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /3 parameters/.test(document.querySelector("#sql-status").textContent), null, { timeout: 5000 });
    assert((await page.locator("#sql-grid tbody tr").count()) === 2, "LIMIT :n bound as a number");
    await settle(900); // the live check runs after a pause
    assert(!(await page.locator("#sql-editor .cm-lint-marker-error").count()), "placeholders are not lint errors");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForSelector(".sql-params");
    assert((await page.inputValue('.sql-params [data-name="n"]')) === "2", "remembered");
    await page.waitForFunction(() => document.activeElement?.closest(".sql-params")); // the form takes focus just after it opens
    await page.keyboard.press("Escape");
    assert(!(await page.locator(".sql-params").count()), "Esc closes");
  });

  await step("SQL view: sort the result by a header, copy it as TSV", async () => {
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select title, views from post");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settle(600);
    const views = () => page.$$eval("#sql-grid tbody td:nth-child(2)", (tds) => tds.map((t) => Number(t.textContent)));
    await page.click("#sql-grid th:nth-child(2)");
    const asc = await views();
    assert(asc.every((v, i) => !i || asc[i - 1] <= v), "ascending");
    await page.click("#sql-grid th:nth-child(2)");
    const desc = await views();
    assert(desc.every((v, i) => !i || desc[i - 1] >= v), "descending");
    await page.click("#sql-export");
    await page.locator("#menu .m-item", { hasText: "TSV" }).click();
    await settle(200);
    const tsv = (await page.evaluate(() => navigator.clipboard.readText())).split("\n");
    assert(tsv[0] === "title\tviews" && Number(tsv[1].split("\t")[1]) === desc[0], tsv.slice(0, 2).join(" / "));
  });

  await step("SQL view: Shift+Ctrl/Cmd+Enter runs the statement at the cursor", async () => {
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("select 1 as a;\n-- a comment; not the end of a statement\nselect 'x;y' as b, 2 as c;\n\nselect 3 as d");
    await page.keyboard.press("Escape"); // an autocomplete list would take the arrow keys
    const heads = async () => (await page.$$eval("#sql-grid th", (ths) => ths.map((t) => t.textContent.trim()))).join(",");
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+ControlOrMeta+Enter");
    await settle(400);
    assert((await heads()) === "b,c", "quoted ; and comment skipped: " + (await heads()));
    assert(/statement at the cursor/.test(await page.textContent("#sql-status")), await page.textContent("#sql-status"));
    assert((await page.locator("#sql-editor .cm-selectionBackground").count()) > 0, "the statement is selected");
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("Shift+ControlOrMeta+Enter");
    await settle(400);
    assert((await heads()) === "d", "last statement without a semicolon: " + (await heads()));
    await page.keyboard.press("ControlOrMeta+Home");
    await page.keyboard.press("Shift+ControlOrMeta+Enter");
    await settle(400);
    assert((await heads()) === "a", "first statement: " + (await heads()));
  });

  await step("SQL view: Chart draws a result as columns, a line or dots, and Table goes back", async () => {
    const run = async (sql) => {
      await page.locator("#sql-editor .cm-content").click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(sql);
      await page.keyboard.press("Escape");
      await page.keyboard.press("ControlOrMeta+Enter");
      await settle(500);
    };
    await run('select u.name, count(*) as posts, sum(p.views) as views from post p join "user" u on u.id = p.authorId group by u.name');
    assert(await page.locator("#sql-chart-btn").isVisible(), "a name and two numbers can be drawn");
    await page.click("#sql-chart-btn");
    assert(await page.locator("#sql-grid").isHidden() && (await page.locator("#sql-chart svg").count()) === 1, "chart shown");
    const bars = await page.locator("#sql-chart path.c-bar").count();
    assert(bars >= 2 && bars % 2 === 0, "two columns per name: " + bars);
    assert((await page.locator("#sql-chart .legend span").allTextContents()).join(",") === "posts,views", "legend");
    assert(/\nposts: \d+/.test(await page.locator("#sql-chart path.c-bar title").first().textContent()), "a tooltip per column");
    await run("select views, views * 2 as twice from post group by views");
    assert((await page.locator('#sql-chart path[stroke="var(--series-1)"]').count()) === 1, "unique numbers along x make a line");
    await run("select views, length(title) as tlen from post");
    assert((await page.locator("#sql-chart path[stroke]").count()) === 0 && (await page.locator("#sql-chart circle.dot").count()) > 2, "repeated x makes dots");
    await run("select title from post limit 3");
    assert(await page.locator("#sql-chart-btn").isHidden() && await page.locator("#sql-grid").isVisible(), "nothing to draw: the table");
    await run("select views, views * 2 as twice from post group by views");
    assert(await page.locator("#sql-chart").isVisible(), "the chart choice stays for the next result");
    await page.click("#sql-chart-btn");
    assert(await page.locator("#sql-grid").isVisible() && await page.locator("#sql-chart").isHidden(), "Table goes back");
  });

  await step("SQL view: open a .sql file, drop one, download with Ctrl+Shift+S", async () => {
    const text = () => page.locator("#sql-editor .cm-content").innerText();
    await page.setInputFiles("#sql-file", { name: "top-posts.sql", mimeType: "application/sql", buffer: Buffer.from("SELECT title\nFROM post\nWHERE views > 700;") });
    await page.waitForFunction(() => /views > 700/.test(document.querySelector("#sql-editor .cm-content").innerText));
    await page.click("#sql-history");
    assert((await page.locator("#menu .m-item", { hasText: "views > 500" }).count()) >= 1, "the replaced text is in the history");
    await page.keyboard.press("Escape");
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" -- edited");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("ControlOrMeta+Shift+s")]);
    assert(dl.suggestedFilename() === "top-posts.sql", dl.suggestedFilename());
    assert(/WHERE views > 700; -- edited$/.test(fs.readFileSync(await dl.path(), "utf8")), "downloaded the editor text");
    // drop a file on the editor
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["SELECT count(*) FROM post;"], "count.sql", { type: "application/sql" }));
      const target = document.querySelector("#sql-editor .cm-content");
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await page.waitForFunction(() => /^SELECT count\(\*\) FROM post;$/.test(document.querySelector("#sql-editor .cm-content").innerText.trim()));
    assert(!(await page.locator("#view-sql.dropping").count()), "drop outline cleared");
    const [dl2] = await Promise.all([page.waitForEvent("download"), page.click("#sql-save")]);
    assert(dl2.suggestedFilename() === "count.sql", dl2.suggestedFilename());
  });

  await step("Queries view shows grouped statements", async () => {
    await openView("queries");
    await settle(800);
    // the CLI runs no app queries: the count says that Studio's are there but hidden
    assert(/^0 app queries since .* · [\d,]+ by Studio, hidden$/.test(await page.textContent("#q-summary")), await page.textContent("#q-summary"));
    await page.check("#q-studio");
    await settle(800);
    assert(/^[\d,]+ queries since .* \([\d,]+ by Studio\)$/.test(await page.textContent("#q-summary")), await page.textContent("#q-summary"));
    assert((await page.locator("#q-grid tbody tr").count()) >= 3, "rows");
    const heads = await page.locator("#q-grid thead th").allInnerTexts();
    assert(heads.map((h) => h.trim()).join() === "query,tables,calls,total ms,avg ms,p50 ms,p95 ms,max ms,rows,last seen", heads.join());
    assert((await page.getAttribute("#q-grid th[aria-sort=descending] button", "data-sort")) === "total", "total time first by default");
    // sort by calls (on the server, largest first)
    await page.click("#q-grid th [data-sort=count]");
    await page.waitForSelector("#q-grid th[aria-sort=descending] [data-sort=count]");
    await settle(300);
    const calls = await page.$$eval("#q-grid tbody tr", (trs) => trs.map((tr) => Number(tr.children[2].textContent.replace(/\D/g, ""))));
    assert(calls.every((c, i) => i === 0 || calls[i - 1] >= c), calls.join());
    // the shown queries as CSV, with the percentiles
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#q-export")]);
    const csv = fs.readFileSync(await dl.path(), "utf8").trim().split("\n");
    assert(dl.suggestedFilename() === "queries.csv" && csv[0].startsWith("query,source,tables,calls,total_ms,avg_ms,p50_ms,p95_ms,"), csv[0]);
    assert(csv.length >= 4, `${csv.length} lines`);
    // errors only: every row left has an error line
    await page.check("#q-errors");
    await settle(400);
    const rows = await page.locator("#q-grid tbody tr").count();
    assert(rows === (await page.locator("#q-grid tbody tr td.q .err").count()), "only failing statements");
    await page.uncheck("#q-errors");
    await page.click("#q-grid th [data-sort=total]");
    await settle(300);
  });

  await step("back button restores the previous view", async () => {
    await page.goBack();
    await settle(500);
    assert(await page.locator("#view-sql").isVisible(), "sql view restored");
  });

  await step("export menu: the view as a TypeORM find() call", async () => {
    const filter = { kind: "FilterGroup", id: "root", after: "and", filters: [
      { kind: "ColumnFilter", id: "a", column: "published", operator: "=", value: "true", after: "and" },
      { kind: "ColumnFilter", id: "b", column: "views", operator: ">", value: "100", after: "and" },
      { kind: "ColumnFilter", id: "c", column: "views", operator: "<", value: "500", after: "or" },
      { kind: "ColumnFilter", id: "d", column: "authorId", operator: "in", value: "1,2", after: "and" },
    ] };
    await go(`#table=post&view=table&sort=views:desc&filter=${encodeURIComponent(JSON.stringify(filter))}&search=post`);
    await page.reload();
    await settle(900);
    await page.click("#export-btn");
    await page.click("#find-code-item");
    const code = await page.textContent("#find-code");
    for (const want of [
      'import { And, In, LessThan, MoreThan } from "typeorm";',
      "// Search \"post\" not included",
      "getRepository(Post).find({",
      "{ published: true, views: And(MoreThan(100), LessThan(500)) },",
      "{ author: { id: In([1, 2]) } },",
      'order: { views: "DESC" },',
      "take: 25,",
    ]) assert(code.includes(want), `missing ${want} in\n${code}`);
    await page.click("#find-code-copy");
    await settle(200);
    assert((await page.evaluate(() => navigator.clipboard.readText())) === code, "copied as shown");
  });

  await step("the find() call finds the rows the table shows: days, ranges, lists and empty values", async () => {
    const code = async (filters, more = "") => {
      const filter = { kind: "FilterGroup", id: "root", after: "and", filters: filters.map(([column, operator, value], i) => ({ kind: "ColumnFilter", id: `f${i}`, column, operator, value, after: "and" })) };
      await go(`#table=post&view=table&filter=${encodeURIComponent(JSON.stringify(filter))}${more}`);
      await page.click("#export-btn");
      await page.click("#find-code-item");
      const text = await page.textContent("#find-code");
      await page.keyboard.press("Escape");
      return text;
    };
    // a day starts at midnight where the browser is, wherever the application runs
    const off = await page.evaluate(() => { const m = -new Date(2026, 0, 5).getTimezoneOffset(); const two = (n) => String(Math.trunc(n)).padStart(2, "0"); return `${m < 0 ? "-" : "+"}${two(Math.abs(m) / 60)}:${two(Math.abs(m) % 60)}`; });
    const at = (d) => `new Date("${d}T00:00:00${off}")`;
    const day = `And(MoreThanOrEqual(${at("2026-01-05")}), LessThan(${at("2026-01-06")}))`;
    for (const [filters, want] of [
      [[["createdAt", "=", "2026-01-05"]], `createdAt: ${day}`],
      [[["createdAt", "in", "2026-01-05"]], `createdAt: ${day}`],
      [[["createdAt", ">", "2026-01-05"]], `createdAt: MoreThanOrEqual(${at("2026-01-06")})`],
      [[["createdAt", "!=", "2026-01-05"]], `createdAt: Or(LessThan(${at("2026-01-05")}), MoreThanOrEqual(${at("2026-01-06")}))`],
      [[["views", "between", "10..20"]], "views: And(MoreThanOrEqual(10), LessThanOrEqual(20))"],
      [[["views", "between", ["10", ""]]], "views: MoreThanOrEqual(10)"],
      [[["views", "not in", "1,2"]], "views: Not(In([1, 2]))"],
      [[["views", "=", "5"], ["views", "<", "9"]], "views: And(Equal(5), LessThan(9))"],
      [[["body", "not in", "a,b"]], 'body: Or(IsNull(), Not(In(["a", "b"])))'],
      [[["body", "not contains", "a"]], 'body: Or(IsNull(), Not(ILike("%a%")))'],
      [[["body", "is empty", null]], 'body: Or(IsNull(), Equal(""))'],
      [[["body", "is not empty", null]], 'body: Not("")'],
    ]) {
      const got = await code(filters);
      assert(got.includes(want) && !got.includes("not included"), `${JSON.stringify(filters)}: want ${want} in\n${got}`);
    }
    assert((await code([["createdAt", ">", "today-7d"]])).includes('// "today-7d" is written as the date it means now'), "says that a relative date is fixed");
    const comment = await code([["views", ">", "1"]], `&search=${encodeURIComponent("one\ntwo")}`);
    assert(comment.includes('// Search "one two" not included'), "a comment stays one line:\n" + comment);
    // arrays, and what a transformer gives, are written as the entity has them
    await page.route("**/api", async (route) => {
      if (JSON.parse(route.request().postData() || "{}").procedure !== "introspect") return route.fallback();
      const response = await route.fetch();
      const json = await response.json();
      json.result.driver = "postgres";
      for (const c of json.result.tables.find((t) => t.id === "Post").columns) {
        if (c.name === "title") Object.assign(c, { type: "text", isArray: true });
        if (c.name === "views") c.hasTransformer = true;
      }
      await route.fulfill({ response, json });
    });
    try {
      await page.reload();
      await settle(900);
      const none = ["id", "=", "-1"]; // no row on the page to go by
      for (const [filters, want] of [
        [[none, ["title", "=", '["a,b","c"]']], 'title: ["a,b","c"] }'],
        [[none, ["title", "in", ['["a"]', "[]"]]], 'title: In([["a"], []])'],
        [[none, ["views", "=", "true"]], "views: true }"],
        [[none, ["views", "=", "2026-01-05T10:00:00.000Z"]], 'views: new Date("2026-01-05T10:00:00.000Z")'],
      ]) {
        const got = await code(filters);
        assert(got.replace(/", "/g, '","').includes(want), `${JSON.stringify(filters)}: want ${want} in\n${got}`);
      }
    } finally {
      await page.unroute("**/api");
      await page.reload();
      await settle(900);
    }
  });

  await step("auto-refresh picks up rows added elsewhere, pauses while editing, then turns off", async () => {
    await go("#table=tag&view=table");
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()), body);
    const rows = async () => Number(/of (\d+) rows/.exec(await counter())[1]);
    const before = await rows();
    await page.click("#auto-refresh-btn");
    await page.locator("#menu .m-item", { hasText: "Every 5 seconds" }).click();
    assert((await page.textContent("#auto-refresh-btn")).includes("5 s"), "label");
    const added = await api({ procedure: "insert", table: "Tag", rows: [{ label: "added elsewhere" }] });
    assert(added.ok, JSON.stringify(added.error));
    await page.waitForFunction((n) => new RegExp(`of ${n} rows`).test(document.querySelector("#row-count").textContent), before + 1, { timeout: 8000 });
    // an open editor holds it back
    const second = await api({ procedure: "insert", table: "Tag", rows: [{ label: "while editing" }] });
    await cell(0, await colIndex("label")).dblclick();
    await settle(6000);
    assert((await rows()) === before + 1, "paused while editing: " + (await counter()));
    await page.keyboard.press("Escape");
    await page.waitForFunction((n) => new RegExp(`of ${n} rows`).test(document.querySelector("#row-count").textContent), before + 2, { timeout: 8000 });
    await page.click("#auto-refresh-btn");
    await page.locator("#menu .m-item", { hasText: "Off" }).click();
    assert((await page.textContent("#auto-refresh-btn")).includes("Auto"), "off");
    const ids = [...added.result.rows, ...second.result.rows].map((r) => ({ id: r.id }));
    assert((await api({ procedure: "delete", table: "Tag", rows: ids })).ok, "cleanup");
    await page.click("#refresh-btn");
    await settle(500);
    assert((await rows()) === before, await counter());
  });

  await step("Compact rows: 30px rows, kept after a reload, and the last row still scrolls into view", async () => {
    await go("#table=post&view=table&size=100");
    const h = () => page.evaluate(() => document.querySelector("#grid tbody tr:not(.vpad)").getBoundingClientRect().height);
    assert(Math.round(await h()) === 40, "normal");
    await page.click("#more-btn");
    await page.click("#dense-toggle");
    await settle(300);
    assert(Math.round(await h()) === 30, "compact: " + (await h()));
    await cell(0, 2).click();
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await settle(300);
    const inView = await page.evaluate(() => { const r = document.querySelector("#grid td.focus").getBoundingClientRect(), w = document.querySelector("#grid-wrap").getBoundingClientRect(); return r.top >= w.top && r.bottom <= w.bottom + 1; });
    assert(inView, "last row in view");
    await page.reload();
    await page.waitForSelector("#grid td[data-r]");
    assert(Math.round(await h()) === 30, "remembered");
    await page.click("#more-btn");
    assert((await page.getAttribute("#dense-toggle", "aria-checked")) === "true", "checked");
    await page.click("#dense-toggle");
    await settle(300);
    assert(Math.round(await h()) === 40, "back to normal");
    await page.keyboard.press("Escape");
  });

  await step("Show times in UTC: grid, tooltip and editor switch zone; a value typed in UTC saves as UTC", async () => {
    // its own page in a UTC+7 zone, so local time and UTC differ
    const zctx = await browser.newContext({ viewport: { width: 1440, height: 860 }, timezoneId: "Asia/Bangkok" });
    const zp = await zctx.newPage();
    try {
      const api = (body) => zp.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
      await zp.goto(BASE + "#table=post&view=table");
      await zp.waitForSelector("#grid td[data-r]");
      const ci = (await zp.$$eval("#grid thead th .name", (t) => t.map((x) => x.textContent))).indexOf("createdAt");
      const cellText = async () => (await zp.locator(`#grid td[data-r="0"][data-c="${ci}"]`).textContent()).trim();
      const iso = (await api({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 1 })).rows[0].createdAt;
      const utcText = iso.slice(0, 19).replace("T", " ");
      assert((await cellText()) !== utcText, "local time first: " + (await cellText()));
      await zp.click("#more-btn");
      await zp.click("#utc-toggle");
      await zp.waitForTimeout(300);
      assert((await cellText()) === utcText, `${await cellText()} vs ${utcText}`);
      const cell = zp.locator(`#grid td[data-r="0"][data-c="${ci}"]`);
      await cell.hover();
      assert(/\(UTC\)\n.*\(local, UTC\+07:00\)/.test(await cell.getAttribute("title")), await cell.getAttribute("title"));
      await cell.dblclick();
      await zp.waitForSelector('#popover input[type="datetime-local"]');
      assert(/Editing in UTC/.test(await zp.textContent("#popover .note")), "editor note");
      await zp.fill('#popover input[type="datetime-local"]', "2030-01-02T03:04:05");
      await zp.keyboard.press("Enter");
      await zp.click("#save-btn");
      await zp.waitForTimeout(700);
      const saved = (await api({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 1 })).rows[0];
      assert(saved.createdAt.startsWith("2030-01-02T03:04:05"), "typed in UTC, saved as UTC: " + saved.createdAt);
      // put it back, and the setting
      await api({ procedure: "update", table: "Post", updates: [{ row: { id: saved.id }, changes: { createdAt: iso } }] });
      await zp.evaluate(() => localStorage.removeItem("typeorm-studio:utc"));
    } finally {
      await zctx.close();
    }
  });

  await step("exported and copied text comes back as it was: NULL, empty, \"NULL\", formulas", async () => {
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
    const texts = [null, "", "NULL", "=1+1", "'=x", "'quoted", "a,\"b\"\n\tc", " x "];
    const all = async () => (await api({ procedure: "query", table: "Profile", pageIndex: 0, pageSize: 200, sortOrder: [{ column: "id", direction: "asc" }] })).rows;
    const max = Math.max(...(await all()).map((r) => r.id));
    const added = async () => (await all()).filter((r) => r.id > max);
    const clean = async () => { const rows = await added(); if (rows.length) await api({ procedure: "delete", table: "Profile", rows }); };
    const filter = { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "id", operator: ">", value: max, after: "and" }] };
    const open = async () => { await page.goto("about:blank"); await go(`#table=profile&view=table&sort=id:asc&filter=${encodeURIComponent(JSON.stringify(filter))}`); await settle(300); };
    try {
      await api({ procedure: "insert", table: "Profile", rows: texts.map((bio) => ({ bio, settings: { n: bio } })) });
      await open();
      const bio = await colIndex("bio");
      // copied and pasted over other values
      await cell(0, bio).click();
      for (let i = 1; i < texts.length; i++) await page.keyboard.press("Shift+ArrowDown");
      await page.keyboard.press("Control+c");
      await settle(200);
      const rows = await added();
      await api({ procedure: "update", table: "Profile", updates: rows.map((r) => ({ row: { id: r.id }, changes: { bio: "other" } })) });
      await open();
      await cell(0, bio).click();
      await page.keyboard.press("Control+v");
      await page.click("#save-btn");
      await settle(600);
      assert(JSON.stringify((await added()).map((r) => r.bio)) === JSON.stringify(texts), "pasted: " + JSON.stringify((await added()).map((r) => r.bio)));
      // exported and imported
      await page.click("#export-btn");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu button", { hasText: "CSV" }).first().click()]);
      const file = await dl.path();
      const csv = require("fs").readFileSync(file, "utf8");
      assert(csv.includes("'=1+1"), "still safe to open in a spreadsheet: " + csv);
      await clean();
      await page.setInputFiles("#import-file", { name: "p.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await page.click("#import-confirm");
      await page.click("#save-btn");
      await settle(700);
      const back = (await added()).map((r) => JSON.stringify([r.bio, r.settings])).sort();
      assert(JSON.stringify(back) === JSON.stringify(texts.map((t) => JSON.stringify([t, { n: t }])).sort()), "imported: " + back);
    } finally {
      await clean();
    }
  });

  await step("date editor: opening one changes nothing, milliseconds are kept, half a date isn't NULL", async () => {
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
    // 01:30 the second time that night: the clocks went back at 02:00
    const at = "2024-11-03T06:30:00.123Z";
    const row = (await api({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 1 })).rows[0];
    const now = async () => (await api({ procedure: "query", table: "Post", pageIndex: 0, pageSize: 1 })).rows[0].createdAt;
    const put = (createdAt) => api({ procedure: "update", table: "Post", updates: [{ row: { id: row.id }, changes: { createdAt } }] });
    await put(at);
    const zctx = await browser.newContext({ timezoneId: "America/New_York", viewport: { width: 1400, height: 800 } });
    try {
      const zp = await zctx.newPage();
      await zp.goto(BASE + "#table=post&view=table");
      await zp.waitForSelector("#grid tbody tr[data-r]");
      const heads = await zp.$$eval("#grid thead th", (ths) => ths.map((th) => th.textContent));
      const cellAt = zp.locator(`#grid td[data-r="0"][data-c="${heads.findIndex((h) => h.includes("createdAt")) - 1}"]`);
      const input = zp.locator('#popover input[type="datetime-local"]');
      const dirty = () => zp.locator("#save-btn").isVisible();
      await cellAt.dblclick();
      assert((await input.inputValue()) === "2024-11-03T01:30:00.123", await input.inputValue());
      await input.press("Enter");
      assert(!(await dirty()), "opened and confirmed");
      await cellAt.dblclick();
      await zp.click("#row-count");
      assert(!(await dirty()), "opened and left");

      await cellAt.dblclick();
      await input.press("Backspace"); // one part of the date
      await input.press("Enter");
      assert(/Enter the whole date and time/.test(await zp.textContent("#popover #field-err")), "says what is wrong");
      await input.press("Escape");
      assert(!(await dirty()), "nothing staged");

      await cellAt.dblclick();
      await input.fill("2024-11-04T01:31:00.123");
      await input.press("Enter");
      await zp.click("#save-btn");
      await zp.waitForSelector("#save-btn", { state: "hidden" });
      assert((await now()) === "2024-11-04T06:31:00.123Z", "with its milliseconds: " + (await now()));

      // a new row's default stays the default
      await zp.click("#insert-btn");
      const views = zp.locator(`#grid td[data-r="0"][data-c="${heads.findIndex((h) => h.includes("views")) - 1}"]`);
      const before = await views.textContent();
      await views.dblclick();
      await zp.locator("#popover input").press("Enter");
      assert((await views.textContent()) === before, `${before} → ${await views.textContent()}`);
    } finally {
      await zctx.close();
      await put(row.createdAt);
    }
  });

  await step("a link without a table reopens the last table", async () => {
    await go("#table=tag&view=table");
    await page.goto("about:blank");
    await go("");
    assert(/[#&]table=tag(&|$)/.test(page.url()), page.url());
    assert(/of \d+ rows?/.test(await counter()), "tag loaded: " + (await counter()));
    await go("#table=post&view=table");
  });

  await step("select: false columns are masked until shown", async () => {
    const cell = (r) => page.locator(`#grid td[data-r="${r}"][data-c="${ci}"]`);
    await go("#table=user&view=table");
    const ci = await page.evaluate(() => [...document.querySelectorAll("#grid thead th:not(.rowsel)")].findIndex((th) => th.querySelector(".name").textContent === "passwordHash"));
    assert(ci >= 0, "column is there");
    const leaks = () => page.evaluate(() => document.body.innerHTML.includes("example-hash"));
    await cell(0).hover();
    assert((await cell(0).innerText()).trim() === "••••••", await cell(0).innerText());
    assert((await cell(1).innerText()).trim() === "NULL", "NULL is not a secret");
    assert(!(await leaks()), "no value in the page, tooltip included");
    await cell(0).click();
    await page.waitForSelector('#rp-body .rp-field[data-col="passwordHash"]'); // opens once a double-click is ruled out
    assert(!(await leaks()), "nor in the row preview");
    await page.click('#row-panel [aria-label^="Close"]');
    await page.click('#grid thead [data-act="reveal"]');
    assert(/example-hash/.test(await cell(0).innerText()), "shown after the eye");
    await page.click('#grid thead [data-act="reveal"]');
    assert(!(await leaks()), "hidden again");
    // the views that show values elsewhere mask them too
    const popover = async () => { await page.waitForSelector("#popover:not(.hidden)"); await settle(300); return page.textContent("#popover"); };
    const th = page.locator("#grid thead th", { has: page.locator('.name:text-is("passwordHash")') });
    await th.hover();
    await th.locator("button.stats").click();
    await page.waitForSelector("#popover .cs-top");
    assert(/••••••/.test(await popover()) && !(await leaks()), "column values");
    await page.keyboard.press("Escape");
    await cell(0).click({ button: "right" });
    assert(/passwordHash = ••••••/.test(await page.textContent("#menu")) && !(await leaks()), "cell menu");
    await page.keyboard.press("Escape");
    for (const i of [0, 1]) await page.locator("#grid tbody td.rowsel").nth(i).click();
    await page.click("#compare-btn");
    assert(/••••••/.test(await popover()) && !(await leaks()), "comparing rows");
    await page.keyboard.press("Escape");
    for (const i of [0, 1]) await page.locator("#grid tbody td.rowsel").nth(i).click();
    await cell(0).click();
    await page.keyboard.press("Delete");
    await page.click("#review-btn");
    assert(/••••••→NULL/.test(await popover()) && !(await leaks()), "review: " + (await page.textContent("#popover")));
    await page.locator("#popover button", { hasText: "Discard all" }).click();
    await go("#table=post&view=table&join=author.passwordHash");
    assert(!(await leaks()) && (await page.locator('#grid thead th.joined [data-act="reveal"]').count()) === 1, "masked as a joined column too");
    await go("#table=post&view=table&join=");
  });

  await step("export downloads every matching row as CSV and JSON", async () => {
    await go("#table=post&view=table&search=hamilton&size=10");
    // earlier steps delete rows, so read the count rather than assuming the seed's
    const n = Number(/of (\d+) rows/.exec(await counter())[1]);
    assert(n > 10, "more matches than one page: " + (await counter()));
    const grab = async (label) => {
      await page.click("#export-btn");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu .m-item", { hasText: label }).click()]);
      return { name: dl.suggestedFilename(), text: fs.readFileSync(await dl.path(), "utf8") };
    };
    const csv = await grab("post.csv");
    assert(csv.name === "post.csv", csv.name);
    const lines = csv.text.trim().split("\n");
    assert(lines.length === n + 1 && lines[0].startsWith("id,authorId,"), `${lines.length} lines: ${lines[0]}`);
    const json = await grab("post.json");
    const rows = JSON.parse(json.text);
    assert(json.name === "post.json" && rows.length === n && "title" in rows[0], `${json.name} ${rows.length}`);
  });

  await step("export: CSV for Excel starts with a byte-order mark; visible columns only, when some are hidden", async () => {
    await go("#table=post&view=table");
    const grab = async (label) => {
      await page.click("#export-btn");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu .m-item", { hasText: label }).click()]);
      return fs.readFileSync(await dl.path());
    };
    await page.click("#export-btn");
    assert(!(await page.locator("#export-visible").count()), "no column choice while every column shows");
    await page.keyboard.press("Escape");
    const excel = await grab("CSV for Excel");
    assert(excel.subarray(0, 3).toString("hex") === "efbbbf", "BOM");
    assert(excel.toString("utf8").slice(1).startsWith("id,authorId,body,"), excel.toString("utf8").slice(0, 40));
    // hide two columns
    await page.evaluate(() => localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:hidden:better-sqlite3:")), JSON.stringify({ Post: ["body", "createdAt"] })));
    await page.reload();
    await page.waitForSelector("#grid td[data-r]");
    await page.click("#export-btn");
    assert(/Only the \d+ visible columns/.test(await page.textContent('label:has(#export-visible)')), "offered");
    await page.check("#export-visible");
    await page.keyboard.press("Escape");
    const json = JSON.parse((await grab("post.json")).toString());
    assert(!("body" in json[0]) && !("createdAt" in json[0]) && "title" in json[0], Object.keys(json[0]).join(","));
    const csv = (await grab("post.csv")).toString();
    assert(!csv.split("\n")[0].includes("body"), csv.split("\n")[0]);
    // put things back
    await page.evaluate(() => { localStorage.removeItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:hidden:better-sqlite3:"))); localStorage.removeItem("typeorm-studio:export-visible"); });
    await page.reload();
    await page.waitForSelector("#grid td[data-r]");
  });

  await step("Export menu: open this page's query in SQL; running it gives the same rows", async () => {
    await go("#table=post&view=table&search=hamilton&size=10&page=2");
    const idc = await colIndex("id");
    const ids = [];
    const n = await rowCount();
    assert(n > 0, "rows on page 2: " + (await counter()));
    for (let r = 0; r < n; r++) ids.push((await cell(r, idc).textContent()).trim());
    await page.click("#export-btn");
    await page.click("#open-view-sql");
    await page.waitForFunction(() => /LIMIT/i.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
    const sql = await page.locator("#sql-editor .cm-content").innerText();
    assert(/hamilton/i.test(sql) && !/\?/.test(sql.replace(/'(?:[^']|'')*'/g, "")), sql);
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForFunction(() => /rows? ·/.test(document.querySelector("#sql-status").textContent));
    assert(new RegExp(`^${n} rows?`).test(await page.textContent("#sql-status")), await page.textContent("#sql-status"));
    const heads = await page.$$eval("#sql-grid thead th", (t) => t.map((x) => x.textContent.trim()));
    const at = heads.indexOf("id");
    const got = await page.$$eval("#sql-grid tbody tr", (trs, at) => trs.map((tr) => tr.children[at]?.textContent.trim()), at);
    assert(JSON.stringify(got) === JSON.stringify(ids), `${heads} | ${got} vs ${ids}`);
  });

  await step("exported CSV files neutralise spreadsheet formulas; JSON keeps values exact", async () => {
    await go("#table=tag&view=table");
    const lc = await colIndex("label");
    const original = (await cell(0, lc).textContent()).trim();
    const setLabel = async (v) => {
      await cell(0, lc).dblclick();
      await page.fill("#popover textarea", v);
      await page.keyboard.press("Enter");
      await page.click("#save-btn");
      await settle(600);
    };
    await setLabel('=HYPERLINK("http://evil.test","x")');
    const grab = async (ext) => {
      await page.click("#export-btn");
      const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu .m-item", { hasText: `tag.${ext}` }).click()]);
      return fs.readFileSync(await dl.path(), "utf8");
    };
    const csv = await grab("csv");
    assert(csv.includes(`"'=HYPERLINK(""http://evil.test"",""x"")"`), "formula neutralised: " + csv.split("\n").slice(0, 3).join(" | "));
    const json = JSON.parse(await grab("json"));
    assert(json.some((r) => r.label === '=HYPERLINK("http://evil.test","x")'), "JSON unchanged");
    await setLabel(original);
  });

  await step("columns menu hides columns, persists, and shows them again", async () => {
    await go("#table=post&view=table");
    const heads = () => page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent));
    assert((await heads()).includes("title"), "title shown");
    await page.click("#columns-btn");
    await page.locator("#menu label", { hasText: "title" }).locator("input").uncheck();
    assert(!(await heads()).includes("title"), "title hidden");
    assert(await page.locator("#columns-btn.active").count() === 1, "button shows that columns are hidden");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    assert(!(await heads()).includes("title"), "still hidden after reload");
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "Show all columns" }).click();
    assert((await heads()).includes("title"), "title back");
    await page.keyboard.press("Escape");
  });

  await step("columns: drag a header to reorder, entity order, back to A–Z", async () => {
    await go("#table=post&view=table");
    const heads = () => page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent));
    const box = (n) => page.evaluate((n) => { const t = [...document.querySelectorAll("#grid thead th")].find((t) => t.querySelector(".name")?.textContent === n); const r = t.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; }, n);
    const s = await box("createdAt"), d = await box("authorId");
    await page.mouse.move(s.x + 20, s.y + s.h / 2);
    await page.mouse.down();
    await page.mouse.move(s.x + 10, s.y + s.h / 2, { steps: 3 });
    await page.mouse.move(d.x + 8, d.y + d.h / 2, { steps: 10 });
    await page.mouse.up();
    await settle(200);
    assert((await heads()).slice(0, 3).join() === "id,createdAt,authorId", (await heads()).join());
    await page.reload();
    await settle(900);
    assert((await heads()).slice(0, 3).join() === "id,createdAt,authorId", "custom order survives a reload");
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "As declared in the entity" }).click();
    await page.keyboard.press("Escape");
    assert((await heads()).slice(0, 2).join() === "id,title", (await heads()).join());
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "Key first, then A–Z" }).click();
    await page.keyboard.press("Escape");
    assert((await heads()).slice(0, 3).join() === "id,authorId,body", (await heads()).join());
  });

  await step("columns menu: find a column, show only the matches", async () => {
    await go("#table=post&view=table");
    const heads = () => page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent));
    const total = (await heads()).length;
    await page.click("#columns-btn");
    assert((await page.locator("#columns-find").count()) === 1, "post has more than 8 columns, so the menu has a find box");
    assert(await page.evaluate(() => document.activeElement.id === "columns-find"), "the box has focus");
    await page.keyboard.type("ti");
    const listed = await page.$$eval("#menu .m-check", (ls) => ls.map((l) => l.textContent));
    assert(listed.length >= 1 && listed.length < total && listed.every((t) => /ti/i.test(t)), listed.join("|"));
    await page.click("#columns-only");
    assert((await heads()).length === listed.length, `${(await heads()).length} vs ${listed.length}`);
    assert(await page.evaluate(() => document.activeElement.id === "columns-find"), "focus goes back to the box");
    await page.keyboard.type("zzz");
    assert((await page.locator("#menu .m-empty").count()) === 1, "no match note");
    await page.keyboard.press("Escape");
    assert((await page.inputValue("#columns-find")) === "", "Escape clears first");
    assert((await page.locator("#menu .m-check").count()) === total, "every column listed again");
    await page.locator("#menu .m-item", { hasText: "Show all columns" }).click();
    assert((await heads()).length === total, "all back");
    await page.keyboard.press("Escape");
  });

  await step("header menu (right-click): sort, add to sort, filter, hide, copy name", async () => {
    await go("#table=post&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const head = (name) => page.locator("#grid thead th", { has: page.locator(`.name:text-is("${name}")`) });
    const act = async (name, a) => {
      await head(name).click({ button: "right" });
      await page.waitForSelector(`#menu [data-act="${a}"]`);
      await page.click(`#menu [data-act="${a}"]`);
      await settle(400);
    };
    await act("views", "sort-desc");
    assert(/sort=views(%3A|:)desc/.test(page.url()), page.url());
    const vc = await colIndex("views");
    const vals = [];
    for (let r = 0; r < 5; r++) vals.push(Number((await cell(r, vc).textContent()).trim()));
    assert(vals.every((v, i) => i === 0 || vals[i - 1] >= v), "desc sort: " + vals);
    await act("title", "sort-add");
    assert(/sort=views(%3A|:)desc(%2C|,)title(%3A|:)asc/.test(page.url()), "added second: " + page.url());
    await act("views", "sort-clear");
    assert(/sort=title(%3A|:)asc/.test(page.url()) && !/views/.test(decodeURIComponent(page.url())), "removed first: " + page.url());
    // keyboard: arrows move, Escape closes and gives focus back to the grid
    await head("title").click({ button: "right" });
    assert(await page.evaluate(() => document.activeElement?.dataset.act === "sort-asc"), "first item focused");
    await page.keyboard.press("ArrowDown");
    assert(await page.evaluate(() => document.activeElement?.dataset.act === "sort-desc"), "arrow moves");
    await page.keyboard.press("Escape");
    assert(await page.locator("#menu").isHidden() && await page.evaluate(() => document.activeElement?.id === "grid-wrap"), "Escape closes");
    await act("views", "filter");
    await page.waitForSelector('.pill .op');
    assert(/views/.test(await page.textContent("#filter-bar")), "pill for views");
    await page.keyboard.press("Escape");
    await act("title", "copy-name");
    assert((await page.evaluate(() => navigator.clipboard.readText())) === "title", "copied name");
    await act("title", "hide");
    assert(!(await page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent))).includes("title"), "title hidden");
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "Show all columns" }).click();
    await page.keyboard.press("Escape");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]"); // drops the draft pill
  });

  await step("saved views: save, reapply from the menu, delete", async () => {
    await go("#table=post&view=table&search=hamilton&sort=title:desc");
    const matching = await counter();
    await page.click("#views-btn");
    await page.locator("#menu .m-item", { hasText: "Save current view" }).click();
    assert(/Keeps: sorted · search/.test(await page.textContent("#popover")), await page.textContent("#popover"));
    await page.fill("#popover input", "Hamilton posts");
    await page.click("#view-save");
    assert((await page.textContent("#views-label")) === "Hamilton posts", await page.textContent("#views-label"));
    await go("#table=post&view=table");
    assert((await page.textContent("#views-label")) === "Views", "no view active");
    await page.click("#views-btn");
    await page.locator("#menu .m-item", { hasText: "Hamilton posts" }).click();
    await settle(600);
    assert((await counter()) === matching, `${await counter()} (expected ${matching})`);
    assert(/search=hamilton/.test(page.url()) && /sort=title%3Adesc/.test(page.url()), page.url());
    assert((await page.textContent("#views-label")) === "Hamilton posts", "view active again");
    await page.click("#views-btn");
    await page.locator('#menu button[aria-label="Delete view Hamilton posts"]').click();
    assert((await page.locator("#menu .m-row").count()) === 0, "deleted");
    await page.keyboard.press("Escape");
    assert((await page.textContent("#views-label")) === "Views", "label reset");
  });

  await step("joined columns: post LEFT JOIN author → pick columns, sort, filter, export, remove", async () => {
    await go("#table=post&view=table");
    const heads = () => page.$$eval("#grid thead th .name", (n) => n.map((x) => x.textContent));
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "Join related columns" }).click();
    await page.locator("#menu .jn-rel", { hasText: /^author/ }).first().click();
    await page.check("#menu input[aria-label='Show author.name']");
    await page.waitForSelector("#grid th.joined");
    await page.check("#menu input[aria-label='Show author.email']");
    await page.waitForFunction(() => document.querySelectorAll("#grid th.joined").length === 2);
    await page.keyboard.press("Escape");
    assert(await page.locator("#menu:not(.hidden)").count() === 0, "Escape closes the menu");
    const h = await heads();
    assert(h.indexOf("author.name") === h.indexOf("authorId") + 1, "joined columns follow their foreign key: " + h.join(","));
    assert(decodeURIComponent(await page.evaluate(() => location.hash)).includes("join=author.name,author.email"), "joins are in the URL");
    const nc = await colIndex("author.name");
    assert(/\w/.test(await cell(0, nc).textContent()), "joined value shown");
    // read-only: double-click opens no editor
    await cell(0, nc).dblclick();
    assert(await page.locator("#popover:not(.hidden)").count() === 0, "joined cells are read-only");
    // sort by the joined column from its header
    await page.locator("#grid th.joined").first().hover();
    await page.locator("#grid th.joined").first().locator("button[title^='Sort']").click();
    await settle(500);
    const names = await page.$$eval(`#grid tbody td[data-c="${nc}"]`, (t) => t.map((x) => x.textContent));
    assert(names.join("|") === [...names].sort().join("|"), "sorted by author.name: " + names.slice(0, 4).join(","));
    // filter on a joined column
    await page.click("#filter-btn");
    await page.locator("#menu [role=option]", { hasText: "author.email" }).first().click();
    await page.locator("#menu [role=option]", { hasText: /^Equal/ }).first().click();
    await page.locator(".pill input.val").last().fill("grace@example.com");
    await page.keyboard.press("Enter");
    await settle(600);
    const emails = await page.$$eval(`#grid tbody td[data-c="${await colIndex("author.email")}"]`, (t) => [...new Set(t.map((x) => x.textContent))]);
    assert(emails.length === 1 && emails[0] === "grace@example.com", "filtered by joined column: " + emails.join(","));
    // export includes the joined columns
    await page.click("#export-btn");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu .m-item", { hasText: "post.csv" }).click()]);
    const csv = fs.readFileSync(await dl.path(), "utf8");
    assert(/author\.name,author\.email/.test(csv.split("\n")[0]) && csv.includes("grace@example.com"), "CSV has joined columns: " + csv.split("\n")[0]);
    await page.locator(".pill .remove").first().click();
    await settle(400);
    // remove a joined column from its header; the joins survive a reload
    await page.reload(); await page.waitForSelector("#grid th.joined");
    await page.locator("#grid th.joined", { hasText: "email" }).hover();
    await page.locator("#grid th.joined", { hasText: "email" }).locator("button[aria-label^='Remove joined column']").click();
    await settle(500);
    assert(JSON.stringify(await page.$$eval("#grid th.joined .name", (n) => n.map((x) => x.textContent))) === '["author.name"]', "email removed, name kept");
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "Join related columns" }).click();
    await page.locator("#menu .m-item", { hasText: "Remove all joined columns" }).click();
    await settle(400);
    await page.keyboard.press("Escape");
    assert(await page.locator("#grid th.joined").count() === 0, "all joins removed");
  });

  await step("duplicate rows become drafts and save as new rows", async () => {
    await go("#table=tag&view=table");
    const before = await counter();
    const label = (await cell(0, await colIndex("label")).textContent()).trim();
    await page.locator("#grid tbody td.rowsel").nth(0).click();
    assert(/Duplicate 1 row/.test(await page.textContent("#duplicate-btn")), await page.textContent("#duplicate-btn"));
    await page.click("#duplicate-btn");
    assert(await page.locator("#grid tbody tr.new").count() === 1, "one draft");
    assert((await cell(0, await colIndex("id")).textContent()).trim() === "(default value)", "key left to the database");
    assert((await cell(0, await colIndex("label")).textContent()).trim() === label, "values copied");
    await page.click("#save-btn");
    await settle(700);
    const n = (s) => Number(/of (\d+) rows/.exec(s)[1]);
    assert(n(await counter()) === n(before) + 1, `${before} → ${await counter()}`);
  });

  await step("pasting copied rows (with a header) into a draft adds draft rows, not overwrites", async () => {
    await go("#table=tag&view=table");
    const n = (s) => Number(/of (\d+) rows/.exec(s)[1]);
    const before = n(await counter());
    const secondLabel = (await cell(1, await colIndex("label")).textContent()).trim();
    await page.locator("#grid tbody td.rowsel").nth(0).click();
    await page.locator("#grid tbody td.rowsel").nth(1).click();
    await page.click("#copy-btn");
    await page.locator("#menu .m-item", { hasText: "TSV" }).click();
    await settle(200);
    const tsv = await page.evaluate(() => navigator.clipboard.readText());
    assert(tsv.split("\n").length === 3, JSON.stringify(tsv));
    await page.locator("#grid tbody td.rowsel").nth(0).click();
    await page.locator("#grid tbody td.rowsel").nth(1).click();
    await page.click("#insert-btn");
    await page.keyboard.press("ControlOrMeta+v");
    assert(await page.locator("#grid tbody tr.new").count() === 2, "two drafts");
    assert((await cell(0, await colIndex("id")).textContent()).trim() === "(default value)", "generated key skipped");
    assert((await cell(1, await colIndex("label")).textContent()).trim() === secondLabel, "values by column name");
    assert((await cell(2, await colIndex("label")).textContent()).trim() !== "label", "saved rows untouched");
    await page.click("#save-btn");
    await settle(700);
    assert(n(await counter()) === before + 2, `${before} → ${await counter()}`);
  });

  await step("import CSV and JSON files as draft rows", async () => {
    await go("#table=tag&view=table");
    const before = Number(/of (\d+) rows/.exec(await counter())[1]);
    assert(await page.locator("#import-btn").isVisible() && /Import/.test(await page.textContent("#import-btn")), "labelled Import button");
    await page.setInputFiles("#import-file", { name: "tags.csv", mimeType: "text/csv", buffer: Buffer.from('id,label,bogus\n1,imported-a,x\n,"imported, b",y\n') });
    await page.waitForSelector("#popover.import:not(.hidden)");
    const text = await page.textContent("#popover");
    assert(/Import 2 rows into tag/.test(text) && /Ignored \(no such column\): bogus/.test(text), text);
    assert(!(await page.locator("#popover input[type=checkbox]").isChecked()), "generated id is not kept by default");
    await page.click("#import-confirm");
    assert(await page.locator("#grid tbody tr.new").count() === 2, "two drafts");
    assert(/Save 2 rows/.test(await page.textContent("#save-btn")), await page.textContent("#save-btn"));
    await page.click("#save-btn");
    await settle(700);
    assert(new RegExp(`of ${before + 2} rows`).test(await counter()), await counter());
    const labels = await page.$$eval("#grid tbody tr[data-r]", (trs) => trs.map((tr) => tr.textContent));
    assert(labels.some((t) => t.includes("imported, b")), "quoted comma kept");
    await page.setInputFiles("#import-file", { name: "tags.json", mimeType: "application/json", buffer: Buffer.from('[{"label":"from json"}]') });
    await page.click("#import-confirm");
    assert(await page.locator("#grid tbody tr.new").count() === 1, "json draft");
    await page.click("#discard-btn");
    assert(await page.locator("#grid tbody tr.new").count() === 0, "discarded");
  });

  await step("an import counts the rows it adds, and keeps one that has only its id", async () => {
    await go("#table=tag&view=table");
    const load = async (name, body) => {
      await page.setInputFiles("#import-file", { name, mimeType: "text/plain", buffer: Buffer.from(body) });
      await page.waitForSelector("#popover.import:not(.hidden)");
      return page.textContent("#popover");
    };
    const text = await load("tags.csv", "id,label,note\n1,one,\n2,,\n,,only a remark\n");
    assert(/Import 2 rows into tag/.test(text) && /1 empty row in the file is left out/.test(text) && /Add 2 draft rows/.test(text), text);
    await page.click("#import-confirm");
    assert(await page.locator("#grid tbody tr.new").count() === 2, "two drafts");
    await page.click("#discard-btn");
    const json = await load("tags.json", '[{"id":7},{"label":null},{}]');
    assert(/Import 2 rows into tag/.test(json) && /1 empty row/.test(json), json);
    await page.keyboard.press("Escape");
    await page.setInputFiles("#import-file", { name: "none.csv", mimeType: "text/csv", buffer: Buffer.from("label,note\n,x\n,y\n") });
    await page.waitForSelector(".toast:has-text('Every row in none.csv is empty')");
    await page.evaluate(() => document.querySelectorAll("#toast .toast").forEach((t) => t.remove()));
  });

  await step("a save that fails names the row and goes to the cell", async () => {
    await go("#table=post&view=table");
    const views = await colIndex("views");
    const rows = Array.from({ length: 60 }, (_, i) => `t${i},${i === 44 ? '"1,234"' : i}`);
    await page.setInputFiles("#import-file", { name: "p.csv", mimeType: "text/csv", buffer: Buffer.from(`title,views\n${rows.join("\n")}\n`) });
    await page.waitForSelector("#popover.import:not(.hidden)");
    await page.click("#import-confirm");
    await page.click("#save-btn");
    await page.waitForSelector(".toast.error");
    const said = await page.textContent(".toast.error span");
    assert(said === 'New row 45 of 60: "1,234" is not a number (views)\nNothing was saved.', said);
    await page.waitForSelector("#grid td.focus");
    const at = await page.$eval("#grid td.focus", (td) => [td.dataset.r, td.dataset.c, td.textContent.trim()].join("|"));
    assert(at === `44|${views}|1,234`, `${at} (views is ${views})`);
    assert(/Save 60 rows/.test(await page.textContent("#save-btn")), "all stay staged");
    await page.click(".toast.error .toast-x");
    await page.click("#discard-btn");
  });

  await step("a new row whose key is in the table asks before changing the row there", async () => {
    await go("#table=tag&view=table&sort=id:asc");
    const label = await colIndex("label"), id = await colIndex("id");
    const key = (await cell(0, id).textContent()).trim(), was = (await cell(0, label).textContent()).trim();
    await page.setInputFiles("#import-file", { name: "tags.csv", mimeType: "text/csv", buffer: Buffer.from(`id,label\n${key},taken\n`) });
    await page.waitForSelector("#popover.import:not(.hidden)");
    await page.locator("#popover input[type=checkbox]").check();
    await page.click("#import-confirm");
    await page.evaluate(() => { window.asked = []; window.ownConfirm = window.confirm; window.confirm = (m) => { window.asked.push(m); return false; }; });
    await page.click("#save-btn");
    await settle(500);
    const asked = await page.evaluate(() => { window.confirm = window.ownConfirm; return window.asked; });
    assert(asked.length === 1 && asked[0].includes(`with this key exists already: id ${key}`), asked.join(" | "));
    assert(await page.locator("#grid tbody tr.new").count() === 1, "Cancel keeps the draft");
    await page.click("#save-btn");
    await settle(700);
    assert((await cell(0, label).textContent()).trim() === "taken", "changed once confirmed");
    assert((await page.locator(".toast.with-action").count()) === 0, "no Undo, which would delete the row");
    await page.evaluate(([k, l]) => fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure: "update", table: "Tag", updates: [{ row: { id: k }, changes: { label: l } }] }) }), [key, was]);
  });

  await step("a failing query shows the error in the grid and flags the filter", async () => {
    await go("#table=post&view=table");
    await page.click("#filter-btn");
    await page.keyboard.type("sql where");
    await page.keyboard.press("Enter");
    await page.keyboard.type("nope_col > 1");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#empty.error:not(.hidden)");
    const text = await page.textContent("#empty");
    assert(/Couldn't load rows/.test(text) && /nope_col/.test(text) && !/No rows match/.test(text), text);
    assert(await page.locator(".pill.error").count() === 1, "pill flagged");
    await page.locator("#empty button", { hasText: "Remove SQL filters" }).click();
    await settle(600);
    assert(await page.locator("#empty").isHidden() && await page.locator(".pill").count() === 0, "recovered");
  });

  await step("Tab leaves the grid; number editor validates as you type; errors can be dismissed", async () => {
    await go("#table=post&view=table");
    await cell(0, await colIndex("views")).click();
    await page.keyboard.press("Tab");
    assert(await page.evaluate(() => document.activeElement.id !== "grid-wrap"), "Tab moved out of the grid");
    await cell(1, await colIndex("views")).dblclick();
    await page.waitForSelector("#popover input[inputmode=decimal]");
    assert(await page.locator("#popover textarea").count() === 0, "single-line number field");
    await page.fill("#popover input", "12a");
    assert(/not a number/.test(await page.textContent("#field-err")), "inline message");
    assert(await page.locator("#popover button", { hasText: "Save" }).isDisabled(), "Save disabled");
    await page.fill("#popover input", "1.5");
    assert(/whole number/.test(await page.textContent("#field-err")), "integer column");
    await page.fill("#popover input", "12a");
    await page.mouse.click(5, 700); // leaving an invalid edit explains why nothing changed
    const err = page.locator(".toast.error", { hasText: "was not changed" });
    await err.waitFor();
    await settle(3000);
    assert(await err.isVisible(), "errors stay until dismissed");
    await err.locator("button[aria-label=Dismiss]").click();
    assert(await page.locator(".toast.error").count() === 0, "dismissed");
    assert(!(await page.locator("#save-btn").isVisible()), "nothing staged");
  });

  await step("SQL view shows an empty state and errors in place", async () => {
    await go("#view=sql");
    await page.waitForSelector("#sql-editor .cm-editor");
    // screen readers: the editor's text box is named, and the page has one top-level heading
    assert((await page.getAttribute("#sql-editor .cm-content", "aria-label")) === "SQL query", "editor has a name");
    assert((await page.locator("h1").count()) === 1, "one h1");
    await page.locator("#sql-editor .cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("select * from no_such_table");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForSelector("#sql-empty.error:not(.hidden)");
    assert(/no_such_table/.test(await page.textContent("#sql-empty")), await page.textContent("#sql-empty"));
  });

  await step("row preview: pushes the page, follows the focused row, shows hidden columns and unsaved edits", async () => {
    await go("#table=post&view=table&sort=views:desc");
    const box = (sel) => page.locator(sel).boundingBox();
    const field = (name) => page.locator(`#rp-body .rp-field[data-col="${name}"]`);
    const isOpen = () => page.locator("#row-panel").isVisible();
    const at = (k) => k === "row" ? page.locator("#grid td.rowsel").first() : cell(0, k);
    if (await isOpen()) { await page.click("#preview-btn"); await settle(500); }
    const before = await box("#main");
    // double-click edits, the gutter selects: neither opens the preview
    await at(await colIndex("title")).dblclick(); await settle(600);
    assert(await page.locator("#popover textarea").isVisible() && !(await isOpen()), "double-click only edits");
    await page.keyboard.press("Escape");
    await at("row").click(); await settle(600);
    assert(!(await isOpen()), "selecting a row does not open it");
    await at("row").click();
    // a slow double-click: the preview is already sliding open when the editor appears, and the edit still lands
    const t0 = await cell(0, await colIndex("title")).boundingBox();
    await page.mouse.click(t0.x + 20, t0.y + 10); await settle(330);
    await page.mouse.click(t0.x + 20, t0.y + 10, { clickCount: 2 }); await settle(700);
    if (await page.locator("#popover textarea").isVisible()) { await page.fill("#popover textarea", "slow edit"); await page.keyboard.press("Enter"); assert(/slow edit/.test(await cell(0, await colIndex("title")).textContent()), "slow double-click edit"); await page.click("#discard-btn"); }
    if (await isOpen()) { await page.click("#preview-btn"); await settle(500); }
    await cell(0, await colIndex("title")).click();
    await settle(800);
    const main = await box("#main"), side = await box("#row-panel");
    assert(side.width >= 260 && Math.abs(before.width - main.width - side.width) < 2, `page gives up the panel's width: ${before.width} -> ${main.width} + ${side.width}`);
    assert(main.x + main.width <= side.x + 1, "panel does not cover the page");
    assert(/Row 1 of/.test(await page.textContent("#rp-head")), await page.textContent("#rp-head"));
    const title = await colIndex("title");
    await cell(2, title).click();
    assert((await field("title").locator(".v").textContent()) === (await cell(2, title).textContent()), "follows a click");
    await page.keyboard.press("ArrowDown");
    assert(/Row 4 of/.test(await page.textContent("#rp-head")), "follows the arrow keys");
    await page.click('#rp-head [aria-label="Previous row"]');
    assert(/Row 3 of/.test(await page.textContent("#rp-head")), "previous button");
    assert(await page.locator("#grid tr.previewed").count() === 1, "row marked in the grid");
    // a hidden column is still listed
    await page.click("#columns-btn");
    await page.locator("#menu .m-item", { hasText: "body" }).first().click();
    await page.keyboard.press("Escape");
    assert((await colIndex("body")) < 0 && await field("body").count() === 1, "hidden column in the preview");
    // unsaved edit
    await cell(2, await colIndex("title")).dblclick();
    await page.fill("#popover textarea", "Previewed edit");
    await page.keyboard.press("Enter");
    assert(/Previewed edit/.test(await field("title").textContent()) && /unsaved/.test(await field("title").textContent()), await field("title").textContent());
    await page.click("#discard-btn");
    await page.evaluate(() => localStorage.removeItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:hidden:better-sqlite3:"))));
    // stays open after a reload, only beside tables, and closes with Esc
    await page.reload(); await page.waitForSelector("#rp-body .rp-field");
    await openView("console");
    assert(!(await page.locator("#row-panel").isVisible()), "only beside the table");
    await go("#table=post&view=table");
    await page.click("#rp-body");
    await page.keyboard.press("Escape");
    await settle(400);
    assert(Math.abs((await box("#main")).width - before.width) < 2 && !(await page.locator("#row-panel").isVisible()), "page takes the space back");
  });

  await step("row preview: edit values in the panel, field to field, hidden columns, validation, save", async () => {
    await page.evaluate(() => localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:hidden:better-sqlite3:")), JSON.stringify({ Post: ["body"] })));
    await go("#table=post&view=table&sort=views:desc"); await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const field = (name) => page.locator(`#rp-body .rp-field[data-col="${name}"]`);
    await cell(1, await colIndex("title")).click();
    await settle(900);
    assert(await field("id").locator(".rp-edit").count() === 0, "a generated key is not editable");
    await field("title").locator(".rp-edit").click();
    await page.fill("#popover textarea", "Edited in the panel");
    // clicking another field keeps this edit and opens that one
    await field("body").locator(".rp-edit").click();
    await page.waitForSelector("#popover textarea");
    assert(/Edited in the panel/.test(await field("title").textContent()), "kept when moving on by click");
    await page.fill("#popover textarea", "hidden column");
    await page.keyboard.press("Enter");
    assert(/hidden column.*/.test(await field("body").textContent()) && /unsaved/.test(await field("body").textContent()), "hidden column edited");
    assert((await cell(1, await colIndex("title")).textContent()) === "Edited in the panel", "shown in the grid");
    // invalid number stays open; Tab from a valid one goes to the next field
    await field("views").locator(".rp-edit").click();
    await page.fill("#popover input", "abc"); await page.keyboard.press("Tab");
    assert(/not a number/.test(await page.textContent("#field-err")), "validated");
    await page.keyboard.press("Escape");
    assert(!(await page.locator("#popover").isVisible()) && await page.locator("#row-panel").isVisible(), "Esc closes the editor, not the panel");
    await field("title").locator(".rp-edit").focus(); await page.keyboard.press("Enter");
    await page.waitForSelector("#popover textarea"); await page.keyboard.press("Tab");
    assert(await page.getAttribute("#popover input", "aria-label") === "updatedAt", "Tab opens the next field");
    await page.keyboard.press("Escape");
    await page.click("#save-btn"); await settle(900);
    assert(/Edited in the panel/.test(await field("title").textContent()) && !/unsaved/.test(await page.textContent("#rp-body")), "saved, same row still shown: " + await field("title").textContent());
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    assert(await page.locator("#grid td", { hasText: "Edited in the panel" }).count() === 1, "in the database");
    await page.evaluate(() => localStorage.removeItem(Object.keys(localStorage).find((k) => k.startsWith("typeorm-studio:hidden:better-sqlite3:"))));
    await page.click("#preview-btn"); await settle(400);
  });

  await step("footer stays on one line with the row preview open at 1280px", async () => {
    await page.setViewportSize({ width: 1280, height: 760 });
    await go("#table=user&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    if ((await page.getAttribute("#preview-btn", "aria-expanded")) !== "true") await page.click("#preview-btn");
    await settle(400);
    const y = async (sel) => Math.round((await page.locator(sel).boundingBox()).y);
    assert(Math.abs((await y("#info-btn")) - (await y("#pager"))) <= 2, `info ${await y("#info-btn")} vs pager ${await y("#pager")}`);
    assert((await page.getAttribute("#info-btn", "aria-label")) === "Table info", "named without its label");
    await page.click("#preview-btn");
    assert((await page.getAttribute("#preview-btn", "aria-expanded")) === "false", "preview closed again");
    await page.setViewportSize({ width: 1440, height: 860 });
    await settle(300);
  });

  await step("row preview: Copy link opens the table filtered to that row, previewed", async () => {
    await go("#table=post&view=table");
    await cell(2, 1).click();
    await page.keyboard.press("Shift+Space");
    await settle(200);
    const id = (await page.textContent('.rp-field[data-col="id"] .rp-val')).trim();
    await page.click('[aria-label="Copy link to this row"]');
    await settle(200);
    const link = await page.evaluate(() => navigator.clipboard.readText());
    assert(/[#&]row=1/.test(link) && link.includes(encodeURIComponent(id)), link);
    await page.click('[aria-label="Close preview"]');
    await page.goto(link);
    await settle(900);
    assert(/of 1 row/.test(await counter()), await counter());
    assert((await page.textContent('.rp-field[data-col="id"] .rp-val')).trim() === id, "the linked row is previewed");
    await page.click('[aria-label="Close preview"]');
    await go("#table=post&view=table");
  });

  await step("row preview: wide rows get a field filter that stays while stepping rows", async () => {
    await go("#table=post&view=table&join=author.name,author.email,author.id");
    await cell(0, await colIndex("title")).click();
    await page.click("#preview-btn"); await settle(400);
    await page.waitForSelector("#rp-find");
    const shown = () => page.$$eval("#rp-body .rp-field:not([hidden])", (fs) => fs.map((f) => f.dataset.col));
    const all = (await shown()).length;
    assert(all > 10, "fields: " + all);
    await page.fill("#rp-find", "author.");
    assert((await shown()).every((c) => c.startsWith("author.")) && (await shown()).length === 3, (await shown()).join(","));
    await page.click('#rp-head [aria-label="Next row"]');
    assert((await page.inputValue("#rp-find")) === "author." && (await shown()).length === 3, "kept on the next row");
    await page.fill("#rp-find", "zzzz");
    assert(await page.locator("#rp-body .rp-none").isVisible(), "no match note");
    await page.focus("#rp-find");
    await page.keyboard.press("Escape");
    assert((await page.inputValue("#rp-find")) === "" && (await shown()).length === all, "Escape clears");
    assert(await page.locator("#row-panel").isVisible(), "and keeps the panel open");
    await page.click("#preview-btn"); await settle(400);
    await go("#table=post&view=table");
  });

  await step("row preview: binary values show their size, a picture when they are an image, and a download", async () => {
    // the example has no binary column: the API reply is rewritten so `body` holds a PNG and raw bytes
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEUlEQVR4nGP4z8DwH4QZMBgAoXkL9U3EmgcAAAAASUVORK5CYII="; // 2×3 red
    await page.route("**/api", async (route) => {
      const req = JSON.parse(route.request().postData() || "{}");
      if (req.procedure !== "query") return route.continue();
      const res = await route.fetch();
      const json = await res.json();
      if (json.ok && json.result.rows.length > 1) {
        json.result.rows[0].body = { $binary: png };
        json.result.rows[1].body = { $binary: "AAECAwQ=" };
      }
      await route.fulfill({ response: res, json });
    });
    try {
      await go("#table=post&view=table");
      await cell(0, await colIndex("title")).click();
      if (!(await page.locator("#row-panel").isVisible())) { await page.click("#preview-btn"); await settle(400); }
      const body = page.locator('#rp-body .rp-field[data-col="body"]');
      await body.locator("img.rp-img").waitFor();
      assert(await body.locator("img.rp-img").evaluate((i) => i.complete && i.naturalWidth === 2 && i.naturalHeight === 3), "image decoded");
      assert(/PNG 2×3/.test(await body.textContent()), await body.textContent());
      const [dl] = await Promise.all([page.waitForEvent("download"), body.locator(".rp-download").click()]);
      assert(dl.suggestedFilename() === "post-body.png", dl.suggestedFilename());
      assert(!(await page.locator("#popover").isVisible()), "Download does not open the editor");
      await page.click('#rp-head [aria-label="Next row"]');
      await settle(300);
      assert(/0x0001020304/.test(await body.textContent()), "short values as hex: " + (await body.textContent()));
      assert(/<binary 5 bytes>/.test(await body.textContent()) && (await body.locator("img").count()) === 0, "not an image: " + (await page.textContent("#rp-head")) + " " + (await body.textContent()));
      const [dl2] = await Promise.all([page.waitForEvent("download"), body.locator(".rp-download").click()]);
      assert(dl2.suggestedFilename() === "post-body.bin", dl2.suggestedFilename());
      await page.click("#preview-btn"); await settle(300);
    } finally {
      await page.unroute("**/api");
    }
  });

  await step("foreign keys: the tooltip and the row preview name the referenced row", async () => {
    await go("#table=post&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]"); // an empty Console
    const a = await colIndex("authorId");
    const td = cell(0, a);
    const id = (await td.textContent()).trim();
    const name = await page.evaluate(async (id) => {
      const res = await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure: "query", table: "User", pageIndex: 0, pageSize: 1, filter: { kind: "FilterGroup", id: "r", after: "and", filters: [{ kind: "ColumnFilter", id: "f", column: "id", operator: "=", value: id, after: "and" }] } }) });
      return (await res.json()).result.rows[0].name;
    }, id);
    await td.hover();
    await page.waitForFunction(([r, c]) => (document.querySelector(`#grid td[data-r="${r}"][data-c="${c}"]`).title || "").includes("→ user:"), [0, a], { timeout: 5000 });
    assert((await td.getAttribute("title")) === `${id} → user: ${name}`, await td.getAttribute("title"));
    await td.click();
    if (!(await page.locator("#row-panel").isVisible())) { await page.click("#preview-btn"); await settle(400); }
    const fk = page.locator('#rp-body .rp-field[data-col="authorId"] .rp-fk');
    await page.waitForFunction(() => /→ user:/.test(document.querySelector('#rp-body .rp-field[data-col="authorId"] .rp-fk')?.textContent || ""), null, { timeout: 5000 });
    assert((await fk.textContent()) === `→ user: ${name}`, await fk.textContent());
    await page.click("#preview-btn"); await settle(300);
    await openView("console"); await settle(400);
    const sqls = await page.$$eval(".op-q .box", (bs) => bs.map((b) => b.textContent));
    assert(sqls.length > 0 && !sqls.some((q) => /FROM "user"/i.test(q)), "lookups stay out of the Console: " + sqls.join(" | "));
    await go("#table=post&view=table");
  });

  await step("Lock edits: the tables turn read-only in this browser until unlocked", async () => {
    await go("#table=post&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]"); // columns as stored, before reading their order
    const t = await colIndex("title");
    await page.click("#more-btn");
    await page.click("#lock-toggle");
    await settle(300);
    assert(await page.locator("#insert-btn").isHidden() && /edits locked/.test(await page.textContent("#conn")), "insert hidden, footer says locked");
    await cell(2, t).dblclick();
    assert(!(await page.locator("#popover").isVisible()), "no editor");
    await cell(2, t).click();
    await page.keyboard.press("Delete");
    assert(await page.locator("#save-btn").isHidden(), "Delete stages nothing");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    assert(await page.locator("#insert-btn").isHidden(), "still locked after a reload");
    await page.keyboard.press("Escape");
    await page.click("#more-btn");
    assert((await page.getAttribute("#lock-toggle", "aria-checked")) === "true", "ticked in the menu");
    await page.click("#lock-toggle");
    await settle(300);
    assert(await page.locator("#insert-btn").isVisible() && !/locked/.test(await page.textContent("#conn")), "unlocked");
    // with unsaved changes, locking is refused
    await cell(2, t).dblclick();
    await page.fill("#popover textarea", "staged");
    await page.keyboard.press("Enter");
    assert(await page.locator("#save-btn").isVisible(), "a change is staged");
    await page.click("#more-btn");
    await page.click("#lock-toggle");
    assert(await page.locator("#insert-btn").isVisible() && /Save or discard/.test(await page.textContent("#toast")), "refused while changes are staged");
    await page.click("#discard-btn");
  });

  await step("the row under the pointer is highlighted, also when selected", async () => {
    await go("#table=post&view=table");
    const bg = (row) => page.locator(`#grid tbody tr[data-r="${row - 1}"] td`).evaluateAll((tds) => [...new Set(tds.map((td) => getComputedStyle(td).backgroundColor))]);
    for (const row of [1, 2]) {
      await page.mouse.move(5, 5);
      const rest = await bg(row);
      await page.locator(`#grid tbody tr[data-r="${row - 1}"] td`).nth(2).hover();
      const over = await bg(row);
      assert(over.length === 1 && !rest.includes(over[0]), `row ${row}: ${rest} → ${over}`);
    }
    await page.locator("#grid tbody td.rowsel").first().click();
    await page.locator('#grid tbody tr[data-r="0"] td').nth(2).hover(); // the click redrew the row
    const over = await bg(1);
    await page.mouse.move(5, 5);
    assert(!(await bg(1)).includes(over[0]), "selected row: " + over);
    await page.locator("#grid tbody td.rowsel").first().click();
  });

  await step("entity and column comments: header tooltip, row panel, Table info", async () => {
    await go("#table=post&view=table");
    const th = page.locator("#grid thead th", { has: page.locator(".name.noted") });
    assert(await th.count() === 1, "one commented column");
    assert(/Times the post was opened/.test(await th.getAttribute("title")), await th.getAttribute("title"));
    await page.click("#info-btn");
    await settle(300);
    assert(/Blog posts/.test(await page.textContent(".ep-desc")), "table comment in Table info");
    assert(/Times the post was opened/.test(await page.locator(".ep-note").first().textContent()), "column comment in Table info");
    await page.click("#info-btn");
    await settle(200);
  });

  await step("table info: CREATE TABLE from the entity, then Open in SQL", async () => {
    await go("#table=post&view=table");
    await page.click("#info-btn");
    await page.waitForSelector("#rp-body .ep-ddl-sec");
    await page.click("#rp-body .ep-ddl-sec summary");
    await page.waitForSelector("#rp-body .ep-ddl pre");
    const sql = await page.textContent("#rp-body .ep-ddl pre");
    assert(/^CREATE TABLE "post" \(\n  "id" /.test(sql), sql.slice(0, 60));
    assert(/FOREIGN KEY \("authorId"\) REFERENCES "user"/.test(sql), "the foreign key is part of it");
    await page.click('#rp-body .ep-ddl-actions button:has-text("Open in SQL")');
    await page.waitForFunction(() => /CREATE TABLE "post"/.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
    await go("#table=post&view=table&sort=views:desc");
    // the panel stays open across views: close it for the steps after this one
    if (await page.isVisible("#row-panel .ep-ddl-sec")) await page.click("#info-btn");
    await page.waitForSelector("#row-panel .ep-ddl-sec", { state: "hidden" });
  });

  await step("theme button: switches, survives a reload, then follows the system again", async () => {
    await page.emulateMedia({ colorScheme: "light" });
    await go("#table=post&view=table");
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await bg();
    await page.click("#theme-btn");
    const dark = await bg();
    assert(dark !== light, "colours change: " + dark);
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    assert((await bg()) === dark, "dark after a reload");
    await page.click("#theme-btn");
    assert((await bg()) === light, "light again");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction((d) => getComputedStyle(document.body).backgroundColor === d, dark, { timeout: 3000 }); // follows the system
    await page.emulateMedia({ colorScheme: "light" });
  });

  await step("sidebar collapses; dark mode; phone width has no horizontal scroll", async () => {
    await go("#table=post&view=table");
    await page.locator("#view-table .sidebar-toggle").click();
    assert(await page.locator("#app.collapsed").count() === 1, "collapsed");
    await page.locator("#view-table .sidebar-toggle").click();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    await page.setViewportSize({ width: 390, height: 800 });
    for (const v of ["#view=table", "#view=visualizer", "#view=console", "#view=sql", "#view=queries"]) {
      await go(v);
      const w = await page.evaluate(() => document.documentElement.scrollWidth);
      assert(w <= 390, `${v} scrollWidth ${w}`);
    }
  });

  await step("phone: navigation is a drawer that closes after picking a table", async () => {
    await go("#table=post&view=table");
    assert((await page.textContent("#table-title")) === "post", "current table named in the toolbar");
    await page.locator("#view-table .sidebar-toggle").click();
    assert(await page.locator("#app.drawer-open").count() === 1, "drawer open");
    await settle(300); // slide-in transition
    const tagLink = page.locator("#tables a", { has: page.locator(".t-name", { hasText: /^tag$/ }) });
    const box = await tagLink.boundingBox();
    assert(box && box.y + box.height < 800 && box.x >= 0, "table list visible: " + JSON.stringify(box));
    await tagLink.click();
    await settle(500);
    assert(await page.locator("#app.drawer-open").count() === 0 && (await page.textContent("#table-title")) === "tag", "closed on navigation");
  });

  const objectCode = () => page.evaluate(() => document.querySelector("#ob-code .cm-content")?.innerText || "");
  const typeSql = async (sql) => { await page.click("#ob-code .cm-content"); await page.keyboard.press("Control+A"); await page.evaluate((t) => navigator.clipboard.writeText(t), sql); await page.keyboard.press("Control+V"); };

  await step("objects: list, filters, search, definition and links", async () => {
    await page.setViewportSize({ width: 1440, height: 860 });
    await go("#table=post&view=table");
    await openView("objects");
    await page.waitForSelector(".ob-item");
    assert((await page.locator(".ob-item").count()) === 2, "a view and a trigger");
    await page.click('.ob-chip[data-type="trigger"]');
    assert((await page.locator(".ob-item").count()) === 1, "type filter");
    await page.click('.ob-chip[data-type="all"]');
    await page.fill("#ob-search", "popular");
    await page.waitForFunction(() => document.querySelectorAll(".ob-item").length === 1);
    await page.fill("#ob-search", "nothing like this");
    await page.waitForSelector("#ob-list :text('No objects match')");
    await page.click("#ob-list >> text=Clear filters");
    await page.click('.ob-item:has-text("post_views_positive")');
    await page.waitForSelector("#ob-code .cm-content");
    assert(/BEFORE UPDATE ON post/.test(await objectCode()), await objectCode());
    assert(/object=trigger/.test(page.url()), page.url());
    await page.click("#ob-code .cm-content");
    await page.keyboard.type("x");
    assert(!/xCREATE|CREATEx/.test(await objectCode()), "the definition is read-only");
    await page.reload();
    await page.waitForSelector('.ob-item.on:has-text("post_views_positive")');
    await page.click(".ob-link");
    await page.waitForSelector("#grid tbody tr[data-r]");
    assert(/table=post/.test(page.url()), "opens the trigger's table: " + page.url());
    await page.goBack();
    await page.waitForSelector("#ob-code .cm-content");
  });

  await step("objects: create with the form, edit, failed save, drop", async () => {
    await go("#view=objects");
    await page.waitForSelector(".ob-item");
    await page.click("#ob-new");
    await page.click('#menu [data-type="view"]');
    await page.waitForSelector("#ob-save:not([disabled])");
    await page.fill("#ob-f-name", "odd name");
    assert(/CREATE VIEW "odd name" AS/.test(await objectCode()), "name field edits the statement: " + (await objectCode()));
    await typeSql("CREATE VIEW e2e_view AS SELECT id FROM no_such");
    assert((await page.inputValue("#ob-f-name")) === "e2e_view", "statement edits the name field");
    await typeSql("DROP TABLE post");
    await page.click("#ob-save");
    await page.waitForSelector("#ob-error:not(.hidden)");
    assert(/Expected a CREATE VIEW/.test(await page.textContent("#ob-error")), await page.textContent("#ob-error"));
    await typeSql("CREATE VIEW e2e_view AS SELECT id FROM post");
    await page.click("#ob-save");
    await page.waitForSelector('.ob-item.on:has-text("e2e_view")');

    await page.click("#ob-edit");
    await page.waitForSelector("#ob-save:not([disabled])");
    await typeSql("CREATE VIEW e2e_view AS SELEC id FROM post");
    await page.keyboard.press("Control+Enter");
    await page.waitForSelector("#ob-error:not(.hidden)");
    assert(/SELEC id/.test(await objectCode()), "the statement stays after an error");
    await typeSql("CREATE VIEW e2e_view AS SELECT id, title FROM post");
    await page.click("#ob-save");
    await page.waitForSelector("#ob-edit");
    await page.waitForFunction(() => /id, title/.test(document.querySelector("#ob-code .cm-content")?.innerText || ""));

    // what is typed while the server saves stays in the editor
    const wait = async (route) => {
      if (route.request().postDataJSON().procedure === "db-object-save") await new Promise((r) => setTimeout(r, 700));
      await route.continue();
    };
    await page.route("**/api", wait);
    await page.click("#ob-edit");
    await page.waitForSelector("#ob-save:not([disabled])");
    await typeSql("CREATE VIEW e2e_view AS SELECT id, 1 AS one FROM post");
    await page.click("#ob-save");
    await typeSql("CREATE VIEW e2e_view AS SELECT id, 2 AS two FROM post");
    await settle(1200);
    await page.waitForSelector("#ob-save:not([disabled])");
    assert(/2 AS two/.test(await objectCode()), "typed during the save: " + (await objectCode()));
    await page.unroute("**/api", wait);
    await page.click("#ob-save");
    await page.waitForSelector("#ob-edit");
    await page.waitForFunction(() => /2 AS two/.test(document.querySelector("#ob-code .cm-content")?.innerText || ""));

    await page.click("#ob-drop");
    assert(/DROP VIEW "e2e_view";/.test(await page.textContent("#popover .ddl")), await page.textContent("#popover .ddl"));
    await page.click("#ob-drop-ok");
    await page.waitForFunction(() => ![...document.querySelectorAll(".ob-item")].some((n) => /e2e_view/.test(n.textContent)));
    assert((await page.locator(".ob-item").count()) === 2, "only the seeded objects are left");
  });

  await step("objects: the trigger form picks a table, and Open in SQL keeps the draft in the history", async () => {
    await page.click("#ob-new");
    await page.click('#menu [data-type="trigger"]');
    await page.waitForSelector("#ob-save:not([disabled])");
    await page.selectOption("#ob-f-table", "Post");
    assert(/ON "post"/.test(await objectCode()), await objectCode());
    await page.click("#ob-cancel");
    await page.evaluate(() => localStorage.setItem("typeorm-studio:sql-draft", JSON.stringify("SELECT 'my draft'")));
    await page.click('.ob-item:has-text("post_views_positive")');
    await page.click("#ob-sql");
    await page.waitForFunction(() => /post_views_positive/.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
    await settle(1200); // the linter waits for a pause
    assert((await page.locator("#sql-editor .cm-lintRange-error").count()) === 0, "a trigger body isn't marked as wrong");
    await page.click("#sql-editor .cm-content");
    await page.keyboard.press("Control+A");
    await page.keyboard.type("SELECT * FROM popul");
    await page.click('.cm-tooltip-autocomplete li:has-text("popular_post")');
    await page.waitForFunction(() => document.querySelector("#sql-editor .cm-content").innerText === "SELECT * FROM popular_post");
    await page.click("#sql-history");
    assert((await page.locator('#menu .m-item:has-text("my draft")').count()) === 1, "draft kept");
    await page.keyboard.press("Escape");
  });

  await step("sql: saved queries and history search", async () => {
    await go("#view=sql");
    await page.waitForSelector("#sql-editor .cm-content");
    await page.click("#sql-editor .cm-content");
    await page.keyboard.press("Control+A");
    await page.keyboard.type("SELECT 42 AS answer");
    await page.keyboard.press("Control+s");
    await page.waitForSelector("#sql-save-name");
    await page.fill("#sql-save-name", "The answer");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#popover.hidden", { state: "attached" });
    await page.click("#sql-history");
    await page.waitForSelector("#sql-history-search");
    assert((await page.locator('#menu .m-item:has-text("The answer")').count()) === 1, "saved query listed");
    await page.fill("#sql-history-search", "my draft");
    assert((await page.locator('#menu .m-item:has-text("The answer")').count()) === 0, "search hides what doesn't match");
    assert((await page.locator('#menu .m-item:has-text("my draft")').count()) === 1, "search finds the draft");
    await page.click('#menu .m-row:has-text("my draft") .icon-btn');
    assert((await page.locator('#menu .m-item:has-text("my draft")').count()) === 0, "removed from history");
    await page.fill("#sql-history-search", "answer");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /SELECT 42 AS answer/.test(document.querySelector("#sql-editor .cm-content")?.innerText || ""));
    await page.click("#sql-history");
    await page.click('#menu .m-item:has-text("Clear history")');
    await page.click("#sql-history");
    assert((await page.locator('#menu .m-item:has-text("The answer")').count()) === 1, "clearing the history keeps saved queries");
    await page.click('#menu .m-row:has-text("The answer") .icon-btn');
    assert((await page.locator('#menu .m-item:has-text("The answer")').count()) === 0, "saved query deleted");
    await page.keyboard.press("Escape");
  });

  await step("JSON strings survive editing, undo, duplicating and export; a wrapped value can be unwrapped", async () => {
    await go("#table=profile&view=table");
    await page.reload(); await page.waitForSelector("#grid tbody tr[data-r]");
    const c = await colIndex("settings");
    const stored = async (r) => {
      const id = Number((await cell(r, 0).textContent()).trim());
      return page.evaluate(async (id) => {
        const post = (b) => fetch("/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((x) => x.json());
        const res = await post({ procedure: "query", table: "Profile", pageIndex: 0, pageSize: 100 });
        return JSON.stringify(res.result.rows.find((x) => x.id === id).settings);
      }, id);
    };
    const edit = async (text) => {
      await cell(0, c).dblclick();
      await page.locator("#popover textarea").waitFor();
      if (text !== undefined) await page.fill("#popover textarea", text);
      await page.keyboard.press("ControlOrMeta+Enter");
    };
    const save = async () => { await page.click("#save-btn"); await page.waitForSelector("#save-btn", { state: "hidden" }); await settle(400); };
    const before = await stored(0);
    await edit(); // saved as it is: indented, but the same JSON
    assert(await page.locator("#save-btn").isHidden(), "unchanged JSON stages nothing");
    await edit('"just text"');
    await save();
    assert((await stored(0)) === '"just text"', "stored " + (await stored(0)));
    assert((await cell(0, c).textContent()).trim() === '"just text"', "shown as JSON: " + (await cell(0, c).textContent()));
    await edit();
    assert(await page.locator("#save-btn").isHidden(), "a JSON string can be opened and closed unchanged");
    // one string with JSON inside, as earlier versions stored json columns
    await edit(JSON.stringify('{"theme":"dark"}'));
    await save();
    assert((await stored(0)) === JSON.stringify('{"theme":"dark"}'), "wrapped: " + (await stored(0)));
    await cell(0, c).dblclick();
    await page.locator("#popover button", { hasText: "Unwrap" }).click();
    assert((await page.inputValue("#popover textarea")) === '{\n  "theme": "dark"\n}', await page.inputValue("#popover textarea"));
    await page.keyboard.press("ControlOrMeta+Enter");
    await save();
    assert((await stored(0)) === '{"theme":"dark"}', "unwrapped: " + (await stored(0)));
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await settle(600);
    assert((await stored(0)) === JSON.stringify('{"theme":"dark"}'), "undo restores the string: " + (await stored(0)));
    await edit(before);
    await save();
    assert((await stored(0)) === before, "back to the start");
  });

  await step("JSON with 64-bit ids: every digit is shown, edited, undone, copied, exported and imported", async () => {
    const api = (body) => page.evaluate(async (b) => (await (await fetch("api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) })).json()).result, body);
    await go("#table=profile&view=table&sort=id:asc");
    const c = await colIndex("settings"), id = Number((await cell(0, await colIndex("id")).textContent()).trim());
    const stored = async (at = id) => (await api({ procedure: "raw", sql: `SELECT settings FROM profile WHERE id = ${at}` })).rows[0].settings.replace(/\s/g, "");
    const before = await stored(), doc = '{"ref":1234567890123456789,"n":1}';
    await api({ procedure: "raw", sql: `UPDATE profile SET settings = '${doc}' WHERE id = ${id}` });
    await go("#table=post"); await go("#table=profile&view=table&sort=id:asc");
    assert((await cell(0, c).textContent()).includes("1234567890123456789"), await cell(0, c).textContent());
    const edit = async (from, to) => {
      await cell(0, c).dblclick();
      await page.waitForSelector("#popover textarea");
      const now = await page.inputValue("#popover textarea");
      assert(now.includes(from), now);
      await page.fill("#popover textarea", now.replace(from, to));
      await page.keyboard.press("ControlOrMeta+Enter");
      await page.click("#save-btn");
      await settle(600);
    };
    await edit('"n": 1', '"n": 2');
    assert((await stored()) === doc.replace('"n":1', '"n":2'), await stored());
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await settle(600);
    assert((await stored()) === doc, "undone: " + (await stored()));
    // a change of the last digits alone is a change
    await edit("6789,", "6788,");
    assert((await stored()) === doc.replace("6789,", "6788,"), await stored());
    await page.click("#export-btn");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.locator("#menu .m-item", { hasText: "profile.json" }).click()]);
    const json = fs.readFileSync(await dl.path(), "utf8");
    assert(/"ref": 1234567890123456788\b/.test(json) && !json.includes("$json"), json.slice(0, 300));
    await page.setInputFiles("#import-file", { name: "profile.json", mimeType: "application/json", buffer: Buffer.from('[{"bio":"big id","settings":{"ref":9007199254740993}}]') });
    await page.click("#import-confirm");
    await page.click("#save-btn");
    await settle(600);
    const made = (await api({ procedure: "raw", sql: "SELECT id FROM profile WHERE bio = 'big id'" })).rows[0]?.id;
    assert(made && (await stored(made)) === '{"ref":9007199254740993}', String(made && (await stored(made))));
    await api({ procedure: "delete", table: "Profile", rows: [{ id: made }] });
    await api({ procedure: "raw", sql: `UPDATE profile SET settings = '${before.replace(/'/g, "''")}' WHERE id = ${id}` });
    await go("#table=post");
  });

  await step("damaged links: a filter that can't be read is left out and said so; an unknown sort can be cleared", async () => {
    for (const bad of ["{}", "null", '{"kind":"FilterGroup","filters":[null]}', '{"kind":"Filter']) {
      await page.goto("about:blank");
      await go("#table=user&view=table&filter=" + encodeURIComponent(bad));
      await page.waitForSelector("#grid tbody tr[data-r]");
      assert(/filter in this link is damaged/.test(await page.textContent("#toast")), `${bad}: ${await page.textContent("#toast")}`);
    }
    await go("#table=user&view=table&sort=renamed:desc");
    await page.locator(".err-card button", { hasText: "Clear sorting" }).click();
    await page.waitForSelector("#grid tbody tr[data-r]");
    assert(!/sort=/.test(page.url()), page.url());
  });

  await step("soft-deleted rows: said to be hidden, shown on request, restored and hidden again", async () => {
    await go("#table=tag&view=table");
    const label = await colIndex("label");
    const labels = () => page.$$eval("#grid tbody tr[data-r]", (trs, i) => trs.map((tr) => tr.querySelector(`td[data-c="${i}"]`).textContent.trim()), label);
    assert(!(await labels()).includes("obsolete"), "left out, as before");
    assert((await page.textContent("#deleted-btn")) === "soft-deleted hidden", "and the table says so");
    await page.click("#deleted-btn");
    await settle(500);
    const r = (await labels()).indexOf("obsolete");
    assert(r >= 0 && (await page.locator("#grid tbody tr.gone").count()) === 1, "shown, marked: " + (await labels()));
    assert(/deleted=1/.test(page.url()), "a link brings it along: " + page.url());
    await cell(r, label).click({ button: "right" });
    await page.click('#menu [data-act="restore"]');
    assert((await page.locator("#grid tbody tr.gone").count()) === 0, "staged");
    await page.click("#save-btn");
    await page.waitForSelector("#save-btn", { state: "hidden" });
    await page.click("#deleted-btn");
    await settle(500);
    assert((await labels()).includes("obsolete"), "restored: in the normal view");
    await page.locator("#toast button", { hasText: "Undo" }).click();
    await settle(700);
    assert(!(await labels()).includes("obsolete"), "undo soft-deletes it again");
    await go("#table=post&view=table");
    assert(await page.locator("#deleted-btn").isHidden(), "nothing to say for a table without a deleted date");
  });

  await step("menus, field lists and scroll areas have valid roles", async () => {
    await go("#table=post&view=table");
    if (!(await page.isVisible("#row-panel"))) await page.click("#preview-btn");
    await cell(0, 1).click();
    await page.waitForSelector("#rp-body .rp-field");
    assert(await page.$$eval("#rp-body dl > div > *", (x) => x.every((e) => /^(DT|DD)$/.test(e.tagName))), "only dt and dd inside a field");
    const menuOk = () => page.$$eval("#menu [role=menu]", (ms) => ms.every((m) => !m.querySelector("input")));
    await page.click("#more-btn");
    assert(await menuOk(), "the ⋯ menu holds menu items only");
    await page.keyboard.press("Escape");
    await page.click("#columns-btn");
    assert((await page.locator('#menu [role="radiogroup"] [role="radio"]').count()) === 2 && !(await page.locator('#menu [role="menuitemradio"]').count()), "column order is a radio group");
    await page.keyboard.press("Escape");
    assert(await page.$eval(".sql-grid-wrap", (e) => e.tabIndex === 0 && !!e.getAttribute("aria-label")), "SQL results can be scrolled with the keyboard");
  });

  await step("another table can be opened as soon as a save is done, while the rows are still being read again", async () => {
    let held = 0, release = () => undefined;
    const hold = async (route) => {
      const { procedure, table } = route.request().postDataJSON();
      if (procedure === "query" && table === "Tag") { held++; await new Promise((resolve) => { release = resolve; }); }
      await route.continue().catch(() => undefined);
    };
    for (const act of ["save", "delete"]) {
      await go("#table=post");
      await go("#table=tag&view=table&sort=id:desc"); // a new row is the first one
      if (act === "save") {
        await page.click("#insert-btn");
        await page.keyboard.press("Escape");
      } else await page.locator("#grid tbody td.rowsel").first().click();
      await page.route("**/api", hold);
      try {
        held = 0;
        if (act === "save") await page.keyboard.press("ControlOrMeta+s"); else await page.click("#delete-btn");
        for (let i = 0; i < 60 && !held; i++) await settle(50);
        assert(held, `the rows are read again after the ${act}`);
        await go("#table=post");
        assert(/table=post/.test(page.url()) && (await colIndex("published")) > 0, `opened after the ${act}: ${page.url()}`);
      } finally {
        release();
        await page.unroute("**/api", hold);
      }
    }
  });

  await step("panels never print a missing part as the text null", async () => {
    await go("#table=post");
    await page.click("#insert-btn");
    await page.click("#grid tbody tr.new td[data-c='3']");
    await settle(600);
    if (!(await page.isVisible("#row-panel"))) await page.click("#preview-btn");
    await page.waitForSelector("#rp-head .rp-title");
    assert(!/null|\[object/.test(await page.textContent("#rp-head")), await page.textContent("#rp-head"));
    await page.keyboard.press("Escape");
    await page.click("#columns-btn");
    assert(!/null|\[object/.test(await page.textContent("#menu")), await page.textContent("#menu"));
    await page.keyboard.press("Escape");
    await page.click("#discard-btn");
  });

  await step("keyboard shortcuts: ? opens the list, but not while typing", async () => {
    await go("#table=post");
    await page.waitForSelector("#grid-wrap");
    await page.click("#search-btn");
    await page.keyboard.type("?");
    assert(!(await page.evaluate(() => document.querySelector("#shortcuts").open)), "typing ? into a field doesn't open it");
    await page.fill("#search", "");
    await page.locator("#search").blur();
    await page.click("body", { position: { x: 5, y: 790 } });
    await page.keyboard.press("Shift+Slash");
    await page.waitForSelector("#shortcuts[open]");
    assert((await page.locator('#shortcuts h3:has-text("Editing a cell")').count()) === 1, "lists the cell editor's keys");
    await page.keyboard.press("Escape");
    assert(!(await page.evaluate(() => document.querySelector("#shortcuts").open)), "Esc closes it");
    await page.click("#more-btn");
    await page.click("#shortcuts-item");
    await page.waitForSelector("#shortcuts[open]");
    await page.click("#shortcuts .sc-head .icon-btn");
    assert(!(await page.evaluate(() => document.querySelector("#shortcuts").open)), "the close button closes it");
  });

  await step("Format takes :name placeholders in every dialect, PL/SQL, and a script's own lines", async () => {
    await go("#view=sql");
    await page.waitForFunction(() => window.StudioCM);
    const out = await page.evaluate(() => {
      const { formatSql } = window.StudioCM;
      const placeholders = ["postgresql", "mysql", "mariadb", "sqlite", "mssql", "oracle", "standard"].map((d) => formatSql("select a from b where c = :name", d));
      const sections = () => [{ text: "select 1" }, { text: "GO", keep: true }, { text: " " }, { text: "exec p" }];
      return { placeholders, block: formatSql("begin a := q'[it's]'; end;", "oracle"), script: formatSql("", "mssql", sections) };
    });
    assert(out.placeholders.every((x) => /c = ?:name$/.test(x)), JSON.stringify(out.placeholders));
    assert(/a := q'\[it's\]';/.test(out.block), out.block);
    assert(/^select\s+1\nGO\nexec p$/.test(out.script), JSON.stringify(out.script));
  });

  await step("the diagram places tables that refer to each other side by side, and many tables in several rows", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    // every table is in a circle; five tables that all the others refer to
    for (const [name, count, refers] of [["pairs", 12, (i) => i ^ 1], ["hubs", 45, (i) => (i > 4 ? i % 5 : null)]]) {
      const entities = Array.from({ length: count }, (_, i) => new EntitySchema({
        name: `N${i}`,
        columns: { id: { type: Number, primary: true } },
        relations: refers(i) === null ? {} : { to: { type: "many-to-one", target: `N${refers(i)}`, nullable: true } },
      }));
      const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities, synchronize: true }).initialize();
      const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
      try {
        await tab.goto(`http://127.0.0.1:${studio.address().port}/#view=visualizer`);
        await tab.waitForSelector("#viz-lines path", { state: "attached" });
        const cards = await tab.evaluate(() => [...document.querySelectorAll("#viz-stage .erd")].map((n) => ({ l: n.offsetLeft, r: n.offsetLeft + n.offsetWidth, t: n.offsetTop, b: n.offsetTop + n.offsetHeight })));
        assert(cards.length === count, `${name}: ${cards.length} cards`);
        const covered = cards.filter((a, i) => cards.some((b, j) => j < i && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b)).length;
        assert(!covered, `${name}: ${covered} cards lie on another one`);
        const wide = Math.max(...cards.map((c) => c.r)) - Math.min(...cards.map((c) => c.l));
        assert(wide > 1000 && wide < 3500, `${name}: ${wide} pixels wide`);
      } finally {
        studio.close();
        await ds.destroy();
      }
    }
    await tab.close();
  });

  await step("the diagram keeps long names of tables, columns and enum types inside their card", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const kind = { type: "simple-enum", enum: ["a", "b"] };
    const Long = new EntitySchema({ name: "Long", tableName: "publishable_api_key_sales_channel_of_a_shop", columns: { id: { type: Number, primary: true }, status: kind, fulfillment_status_of_order: kind, no_notification_for_order: { type: "datetime" }, ok: { type: Boolean } }, relations: { the_channel_before_this_one: { type: "many-to-one", target: "Long", nullable: true } } });
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Long], synchronize: true }).initialize();
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    try {
      await tab.goto(`http://127.0.0.1:${studio.address().port}/#view=visualizer`);
      await tab.waitForSelector("#viz-stage .erd .row");
      const seen = await tab.evaluate(() => {
        const card = document.querySelector("#viz-stage .erd"), box = card.getBoundingClientRect(), k = box.width / card.offsetWidth;
        const inside = (n) => { const r = n.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right + 0.5; };
        return {
          open: inside(card.querySelector(".open")), head: card.querySelector("header").scrollHeight <= 36,
          rows: Object.fromEntries([...card.querySelectorAll(".row")].map((r) => { const n = r.querySelector(".n"), t = r.querySelector(".t"); return [r.dataset.col, { cut: n.scrollWidth > n.clientWidth, n: n.getBoundingClientRect().width / k, t: t.getBoundingClientRect().width / k, inside: inside(t) }]; })),
        };
      });
      assert(seen.open && seen.head, "the header: " + JSON.stringify(seen));
      for (const [c, r] of Object.entries(seen.rows)) assert(r.inside && (!r.cut || r.n > 60) && r.t > 15, `${c}: ${JSON.stringify(r)}`);
      assert(!seen.rows.status.cut, "a short name is whole beside a long type");
      await tab.click("#viz-stage .erd .row");
      await tab.waitForSelector("#erd-panel .ep-list .ep-link");
      const out = await tab.evaluate(() => {
        const edge = document.querySelector("#erd-panel").getBoundingClientRect().right;
        return [...document.querySelectorAll("#erd-panel .ep-link, #erd-panel .ep-link *, #erd-panel .ep-type")].filter((n) => { const r = n.getBoundingClientRect(); return r.right > edge || n.scrollWidth > n.clientWidth + 1; }).map((n) => n.textContent);
      });
      assert(!out.length, "the table's details run out of the panel: " + out.join(" | "));
      await tab.click("#viz-export");
      const [dl] = await Promise.all([tab.waitForEvent("download"), tab.click('#menu [data-format="svg"]')]);
      const over = await tab.evaluate((svg) => {
        const host = document.createElement("div");
        host.innerHTML = svg;
        document.body.append(host);
        // the name and the type of a row are written on one line: none may run into the next
        const rows = new Map();
        for (const t of host.querySelectorAll("text:not([text-anchor=middle])")) { const y = Math.round(t.getBBox().y); rows.set(y, [...(rows.get(y) || []), t.getBBox()]); }
        host.remove();
        return [...rows.values()].filter((r) => r.length > 1 && r[0].x + r[0].width > r[1].x + 1).length;
      }, fs.readFileSync(await dl.path(), "utf8"));
      assert(over === 0, `${over} names run into the type in the exported diagram`);
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("long names fit in the menus, the import dialog and the filters, also on a phone", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const name = "publishable_api_key_sales_channel_of_a_shop";
    const Long = new EntitySchema({ name: "Long", tableName: name, columns: { id: { type: Number, primary: true }, [name + "_status"]: { type: String }, at: { type: "datetime", nullable: true } } });
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Long], synchronize: true }).initialize();
    await ds.getRepository("Long").save([{ id: 1, [name + "_status"]: "a" }]);
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    // what is wider than its box, or lies outside the window
    const out = (sel) => tab.evaluate((q) => [...document.querySelectorAll(q)].filter((n) => { const r = n.getBoundingClientRect(); return r.right > innerWidth + 0.5 || r.left < 0 || (getComputedStyle(n).textOverflow !== "ellipsis" && n.tagName !== "INPUT" && n.scrollWidth > n.clientWidth + 1); }).map((n) => (n.id || n.className) + ": " + n.textContent.slice(0, 60)), sel);
    try {
      for (const width of [1200, 390]) {
        await tab.setViewportSize({ width, height: 800 });
        await tab.goto("about:blank");
        await tab.goto(`http://127.0.0.1:${studio.address().port}/#table=Long&view=table`);
        await tab.waitForSelector("#grid td[data-r]");
        await tab.click("#export-btn");
        const labels = await tab.evaluate(() => [...document.querySelectorAll("#menu .m-item > span:not(.ico):not(.hint)")].map((n) => [n.textContent, n.clientWidth >= n.scrollWidth && n.clientWidth > 0]));
        assert(labels.some(([t]) => t === "CSV") && labels.every(([, whole]) => whole), `${width}: the export menu reads ${JSON.stringify(labels)}`);
        await tab.keyboard.press("Escape");
        await tab.click("#views-btn");
        await tab.waitForSelector("#menu .m-group");
        let bad = await out("#menu .m-group");
        assert(!bad.length, `${width}: the views menu: ${bad}`);
        await tab.keyboard.press("Escape");
        await tab.setInputFiles("#import-file", { name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(`id,${"heading_".repeat(10)}\n5,x\n`) });
        await tab.waitForSelector("#import-confirm");
        bad = await out(".popover.import, .popover.import *");
        assert(!bad.length, `${width}: the import dialog: ${bad}`);
        await tab.keyboard.press("Escape");
        for (const pick of [name + "_status", "at", "SQL WHERE clause"]) {
          await tab.click("#filter-btn");
          await tab.locator("#menu .m-item", { hasText: pick }).first().click();
          await tab.waitForTimeout(100);
          await tab.keyboard.press("Escape");
        }
        assert((await tab.locator(".pill .remove").count()) === 3, "three filters");
        bad = await out(".pill .col, .pill .op, .pill input, .pill .apply, .pill .remove");
        assert(!bad.length, `${width}: the filters: ${bad}`);
        while (await tab.locator(".pill .remove").count()) await tab.locator(".pill .remove").first().click();
      }
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("the pager's buttons stay in view beside the row panel, whatever the window's width", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [new EntitySchema({ name: "Many", columns: { id: { type: Number, primary: true } } })], synchronize: true }).initialize();
    await ds.getRepository("Many").save(Array.from({ length: 60 }, (_, i) => ({ id: i + 1 })));
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    try {
      await tab.goto(`http://127.0.0.1:${studio.address().port}/#table=Many&view=table`);
      await tab.waitForSelector("#grid td[data-r]");
      await tab.click("#preview-btn");
      for (const width of [1200, 900, 820, 780, 390, 340]) {
        await tab.setViewportSize({ width, height: 800 });
        await tab.waitForTimeout(250);
        const cut = await tab.evaluate(() => {
          const pager = document.querySelector("#pager").getBoundingClientRect(), bar = document.querySelector(".pager-bar").getBoundingClientRect();
          return [...document.querySelectorAll("#pager > *")].filter((n) => { const r = n.getBoundingClientRect(); return r.width && (r.right > Math.min(pager.right, bar.right) + 0.5 || n.scrollWidth > n.clientWidth + 1); }).map((n) => n.id || n.className);
        });
        assert(!cut.length, `${width} wide: ${cut} cut off`);
      }
      await tab.setViewportSize({ width: 820, height: 800 });
      await tab.click("#pg-next");
      await tab.waitForFunction(() => document.querySelector("#pg-input").value === "2");
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("the labels of a chart keep apart and inside its edges, and long names are cut with an ellipsis", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const P = new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true }, name: { type: String }, at: { type: "datetime" }, v: { type: "float" }, big: { type: "bigint" } } });
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [P], synchronize: true }).initialize();
    await ds.getRepository("P").save(Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: i % 2 ? `user${i}@a-long-domain.example.com` : "日本語".repeat(6), at: new Date(1.7e12 + i * 3 * 864e5), v: Math.sin(i / 4) * 1e-7, big: String(9e17 + i * 1e16) })));
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    try {
      for (const width of [1200, 390]) {
        await tab.setViewportSize({ width, height: 700 });
        await tab.goto("about:blank");
        await tab.goto(`http://127.0.0.1:${studio.address().port}/#view=sql`);
        await tab.waitForSelector("#sql-editor .cm-content, #sql-editor textarea");
        for (const sql of ["select at, id from p", "select name, id from p", "select name, big from p limit 5", "select id, v from p"]) {
          await tab.click("#sql-editor");
          await tab.keyboard.press("Control+a");
          await tab.keyboard.insertText(sql);
          await tab.keyboard.press("Escape");
          await Promise.all([tab.waitForResponse((r) => /\/api$/.test(r.url()) && /"sql"/.test(r.request().postData() || "")), tab.click("#sql-run")]);
          await tab.waitForTimeout(150);
          if (!(await tab.isVisible("#sql-chart svg"))) await tab.click("#sql-chart-btn");
          await tab.waitForSelector("#sql-chart svg");
          const seen = await tab.evaluate(() => {
            const svg = document.querySelector("#sql-chart svg"), v = svg.getBoundingClientRect();
            const all = [...svg.querySelectorAll(".axis text")].map((n) => ({ text: n.textContent, r: n.getBoundingClientRect(), y: Number(n.getAttribute("y")) }));
            const last = Math.max(...all.map((x) => x.y)), under = all.filter((x) => x.y === last).sort((a, b) => a.r.left - b.r.left);
            return { all: all.map((x) => x.text), under: under.length, cut: all.filter((x) => x.r.left < v.left - 0.5 || x.r.right > v.right + 0.5).map((x) => x.text), over: under.filter((x, i) => i && x.r.left < under[i - 1].r.right).map((x) => x.text) };
          });
          assert(seen.under >= 2 && !seen.cut.length && !seen.over.length, `${width}, ${sql}: ${JSON.stringify(seen)}`);
          if (/, v /.test(sql)) assert(seen.all.includes("0") && !seen.all.some((t) => /e-2\d/.test(t)), `an axis across zero: ${seen.all}`);
          if (/name, id/.test(sql)) assert(seen.all.some((t) => t.endsWith("…")), `a long name is cut with an ellipsis: ${seen.all}`);
        }
      }
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("Ctrl+C copies the ticked rows, and the cell or range that is picked after them", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true }, name: { type: String } } })], synchronize: true }).initialize();
    await ds.getRepository("P").save(Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: i === 1 ? "two\nlines" : `n${i + 1}` })));
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const ctx = await browser.newContext();
    const tab = await ctx.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    const copied = async (what, want) => {
      await tab.evaluate(() => { window.copied = null; document.addEventListener("copy", (e) => { window.copied = e.defaultPrevented ? e.clipboardData.getData("text/plain") : `the browser's: ${getSelection()}`; }, { once: true }); });
      await tab.keyboard.press("Control+c");
      const got = await tab.evaluate(() => window.copied);
      assert(got === want, `${what}: ${JSON.stringify(got)}`);
    };
    const tick = (r, how) => tab.locator(`#grid tr[data-r="${r}"] .rowsel`).click(how);
    const at = (r, c, how) => tab.locator(`#grid td[data-r="${r}"][data-c="${c}"]`).click(how);
    try {
      await tab.goto(`http://127.0.0.1:${studio.address().port}/#table=P&view=table`);
      await tab.waitForSelector("#grid td[data-r]");
      await tick(0);
      await copied("one row", "1\tn1");
      await tick(3, { modifiers: ["Shift"] });
      assert((await tab.evaluate(() => String(getSelection()))) === "", "no text is selected along with the rows");
      await copied("four rows", '1\tn1\n2\t"two\nlines"\n3\tn3\n4\tn4');
      await at(5, 1);
      await copied("a cell picked after them", "n6");
      await at(6, 0);
      await at(7, 1, { modifiers: ["Shift"] });
      assert((await tab.evaluate(() => String(getSelection()))) === "", "no text is selected along with the cells");
      await copied("a range", "7\tn7\n8\tn8");
      await at(0, 0);
      await tick(0);
      await copied("rows ticked after a cell", '2\t"two\nlines"\n3\tn3\n4\tn4');
    } finally {
      await ctx.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("on a phone, the menu of views opens above the sidebar and leads to each view", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true } } })], synchronize: true }).initialize();
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const ctx = await browser.newContext({ viewport: { width: 412, height: 839 }, hasTouch: true });
    const tab = await ctx.newPage();
    tab.setDefaultTimeout(5000);
    tab.on("pageerror", (e) => errors.push(e.message));
    const open = (id) => tab.evaluate((q) => (q === "drawer" ? document.querySelector("#app").classList.contains("drawer-open") : !document.querySelector("#menu").classList.contains("hidden")), id);
    try {
      await tab.goto(`http://127.0.0.1:${studio.address().port}/#table=P&view=table`);
      await tab.waitForSelector("#grid thead .name");
      for (const view of ["visualizer", "objects", "console", "sql", "queries", "queries"]) {
        await tab.locator(".sidebar-toggle:visible").first().tap();
        await tab.waitForTimeout(250);
        await tab.tap("#more-btn");
        await tab.tap(`#menu [data-view="${view}"]`);
        await tab.waitForSelector(`#view-${view}`, { state: "visible" });
        assert(!(await open("drawer")) && !(await open("menu")), `${view}: the sidebar and the menu are closed`);
      }
      await tab.locator(".sidebar-toggle:visible").first().tap();
      await tab.waitForTimeout(250);
      await tab.tap("#more-btn");
      await tab.keyboard.press("Escape");
      assert((await open("drawer")) && !(await open("menu")), "Escape closes the menu first");
      await tab.keyboard.press("Escape");
      assert(!(await open("drawer")), "and then the sidebar");
    } finally {
      await ctx.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("text has a contrast of 4.5 on what it is written on, light and dark", async () => {
    const tab = await browser.newPage();
    try {
      await tab.goto(BASE);
      await tab.waitForSelector("#app");
      const low = await tab.evaluate(() => {
        const out = [];
        const light = (hex) => { const f = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
        for (const theme of ["light", "dark"]) {
          document.documentElement.setAttribute("data-theme", theme);
          const css = getComputedStyle(document.documentElement);
          const color = (name) => (name.startsWith("#") ? name : css.getPropertyValue(name).trim());
          const pairs = [
            ...["--bg", "--bg-2", "--bg-3", "--zebra", "--sel", "--hover", "--sel-hover"].flatMap((b) => [["--fg", b], ["--fg-2", b], ["--muted", b]]),
            ...["--bg", "--bg-2", "--bg-3"].flatMap((b) => [["--faint", b], ["--danger", b], ["--accent-text", b]]),
            ...["--contained-bg", "--contained-hover"].map((b) => ["--contained-fg", b]), ...["--save-bg", "--save-hover"].map((b) => ["--save-fg", b]),
            ...["--danger-fill", "--danger-hover"].map((b) => ["#ffffff", b]),
          ];
          for (const [text, on] of pairs) {
            if (!/^#[0-9a-f]{6}$/i.test(color(text)) || !/^#[0-9a-f]{6}$/i.test(color(on))) { out.push(`${theme}: ${text} on ${on} is no colour`); continue; }
            const [x, y] = [light(color(text)), light(color(on))].sort((p, q) => q - p);
            if ((x + 0.05) / (y + 0.05) < 4.45) out.push(`${theme}: ${text} on ${on} ${((x + 0.05) / (y + 0.05)).toFixed(2)}`);
          }
        }
        return out;
      });
      assert(!low.length, low.join(", "));
    } finally {
      await tab.close();
    }
  });

  await step("behind a proxy that hides its path and its name, Studio opens with and without the last slash", async () => {
    const http = require("http");
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true } } })], synchronize: true }).initialize();
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const { port } = studio.address();
    let pages = 0;
    const proxy = http.createServer((q, r) => {
      if (/^\/(tools\/db|bare)\/?$/.test(q.url)) pages++;
      if (q.url === "/bare/") return r.writeHead(308, { location: "/bare" }).end(); // takes the slash off, as Next.js does
      const path = q.url.replace(/^\/(tools\/db|bare)/, "") || "/";
      if (path === q.url) return r.writeHead(404).end();
      q.pipe(http.request({ host: "127.0.0.1", port, method: q.method, path, headers: { ...q.headers, host: `127.0.0.1:${port}` } }, (s) => { r.writeHead(s.statusCode, s.headers); s.pipe(r); }));
    });
    await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
    const tab = await browser.newPage();
    try {
      const at = `http://127.0.0.1:${proxy.address().port}`;
      for (const path of ["/tools/db", "/tools/db/", "/tools/db"]) {
        await tab.goto("about:blank");
        await tab.goto(`${at}${path}#table=P&view=table`);
        await tab.waitForSelector("#grid thead .name");
        assert(tab.url().startsWith(`${at}/tools/db/#`) && /table=P/i.test(tab.url()), "the address has its slash and its table: " + tab.url());
      }
      pages = 0;
      await tab.goto(`${at}/bare`);
      await tab.waitForTimeout(600);
      assert(pages === 3, "a proxy that takes the slash off again is asked once: " + pages);
    } finally {
      await tab.close();
      proxy.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("a foreign key without a relation has its link, its picker, its line in the diagram and sample rows", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", synchronize: true, entities: [
      new EntitySchema({ name: "Person", columns: { id: { type: Number, primary: true }, name: { type: String } } }),
      new EntitySchema({ name: "Visit", columns: { id: { type: Number, primary: true, generated: true }, personId: { type: Number, foreignKey: { target: "Person" } } } }),
    ] }).initialize();
    await ds.getRepository("Person").save([{ id: 7, name: "Ada" }, { id: 8, name: "Grace" }]);
    await ds.getRepository("Visit").save([{ personId: 7 }]);
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const at = `http://127.0.0.1:${studio.address().port}/`;
    const tab = await browser.newPage();
    try {
      await tab.goto(`${at}#table=Visit&view=table`);
      const cell = tab.locator('#grid td[data-r="0"][data-c="1"]');
      await cell.dblclick();
      await tab.locator("#popover").getByText("Grace").click();
      await tab.waitForFunction(() => /Save 1 row/.test(document.querySelector("#save-btn").textContent));
      await tab.click("#save-btn");
      await tab.waitForFunction(() => /Saved 1 row/.test(document.querySelector("#toast").textContent));
      assert((await ds.query("SELECT personId FROM visit"))[0].personId === 8, "the picked row's key is saved");
      await tab.click("#insert-more");
      await tab.getByText("Generate sample rows").click();
      await tab.locator("#popover .btn.primary").click();
      await tab.waitForFunction(() => /Save \d+ rows/.test(document.querySelector("#save-btn").textContent));
      await tab.click("#save-btn");
      await tab.waitForFunction(() => /Saved \d+ rows/.test(document.querySelector("#toast").textContent));
      await tab.locator('#grid td[data-r="0"][data-c="1"]').hover();
      await tab.locator('#grid td[data-r="0"][data-c="1"] .fk-go').click();
      await tab.waitForFunction(() => document.querySelector("#grid thead").textContent.includes("name") && document.querySelectorAll("#grid tbody tr[data-r]").length === 1);
      assert(/Grace/.test(await tab.textContent("#grid tbody")), "the row it points to");
      await tab.goto("about:blank");
      await tab.goto(`${at}#view=visualizer`);
      await tab.waitForSelector("#viz-lines path[data-b=Person]", { state: "attached" });
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("two databases on one address keep their own lock and table settings, and take over those of before", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "studio-two-"));
    const col = { type: String, nullable: true };
    const open = async (name, columns, port) => {
      const ds = await new DataSource({ type: "better-sqlite3", database: `${dir}/${name}.sqlite`, synchronize: true, entities: [new EntitySchema({ name: "Member", columns: { id: { type: Number, primary: true }, ...columns } })] }).initialize();
      await ds.getRepository("Member").save({ id: 1 });
      const studio = await startStudio(ds, { port, host: "127.0.0.1", token: false, open: false, logger: false });
      return { ds, studio, port: studio.address().port, stop: async () => { studio.close(); studio.closeAllConnections(); await ds.destroy(); } };
    };
    const tab = await (await browser.newContext()).newPage();
    const heads = () => tab.$$eval("#grid thead th", (all) => all.map((h) => h.textContent).join(" "));
    const show = async (at) => {
      await tab.goto("about:blank");
      await tab.goto(`http://127.0.0.1:${at.port}/#table=Member&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      return `${await tab.textContent("#conn")} | ${await heads()}`;
    };
    let now = await open("one", { email: col, points: col }, 0);
    try {
      const port = now.port;
      // what the last version kept, for every database together
      await tab.goto(`http://127.0.0.1:${port}/styles.css`);
      await tab.evaluate(() => {
        const keep = (k, v) => localStorage.setItem(`typeorm-studio:${k}`, JSON.stringify(v));
        keep("hidden", { Member: ["email", "points"] });
        keep("views", { Member: [{ name: "Mine", filter: null, sort: [], search: "", hidden: [], joins: [] }] });
        keep("locked:better-sqlite3:", true);
      });
      const first = await show(now);
      assert(/edits locked/.test(first) && !/email|points/.test(first), `settings of before: ${first}`);
      await now.stop();
      now = await open("two", { email: col, nick: col }, port);
      const second = await show(now);
      assert(/edits locked/.test(second) && /email/.test(second) && /nick/.test(second), `another project's hidden columns: ${second}`);
      await tab.click("#more-btn");
      await tab.click("#lock-toggle");
      await tab.waitForFunction(() => !/locked/.test(document.querySelector("#conn").textContent));
      await now.stop();
      now = await open("one", { email: col, points: col }, port);
      assert(/edits locked/.test(await show(now)), "unlocking one leaves the other locked");
    } finally {
      await tab.context().close();
      await now.stop().catch(() => {});
      require("fs").rmSync(dir, { recursive: true, force: true });
    }
  });

  await step("while a word is being composed, Enter, Escape and Tab are the input method's, not Studio's", async () => {
    const tab = await browser.newPage();
    try {
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const keys = await tab.context().newCDPSession(tab);
      const compose = (text) => keys.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      const press = async (key) => {
        for (const type of ["rawKeyDown", "keyUp"]) await keys.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: 229 });
      };
      const column = (await tab.$$eval("#grid thead th", (all) => all.map((h) => h.querySelector(".name")?.textContent))).indexOf("title") - 1;
      await tab.locator(`#grid td[data-r="0"][data-c="${column}"]`).dblclick();
      const input = tab.locator("#popover textarea, #popover input").first();
      await input.fill("");
      for (const key of ["Enter", "Escape", "Tab"]) {
        await compose("とうきょう");
        await press(key);
        assert((await input.inputValue()) === "とうきょう", `${key} leaves the editor open`);
      }
      await keys.send("Input.insertText", { text: "東京" });
      await tab.keyboard.press("Enter");
      await tab.waitForFunction(() => /Save 1 row/.test(document.querySelector("#save-btn").textContent));
      assert((await tab.textContent(`#grid td[data-r="0"][data-c="${column}"]`)) === "東京", "Enter after it saves the word");
      await tab.click("#discard-btn");
      await tab.click("#search-btn");
      await compose("とう");
      await press("Escape");
      assert((await tab.inputValue("#search")) === "とう", "nor does Escape clear the search");
    } finally {
      await tab.close();
    }
  });

  await step("shortcuts and typing in the grid work on keyboards of other scripts", async () => {
    const tab = await browser.newPage();
    try {
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      // a key as the browser reports it: what it types, and where it is on the keyboard
      const press = (key, code, how = {}) => tab.evaluate(([k, c, h]) => !document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: c, bubbles: true, cancelable: true, ...h })), [key, code, how]);
      const column = (await tab.$$eval("#grid thead th", (all) => all.map((h) => h.querySelector(".name")?.textContent))).indexOf("title") - 1;
      const cell = tab.locator(`#grid td[data-r="0"][data-c="${column}"]`);
      const before = await cell.textContent();
      await cell.click();
      assert(await press("ាំ", "KeyA", { shiftKey: true }), "a key of two characters starts an edit");
      assert((await tab.locator("#popover textarea, #popover input").first().inputValue()) === "ាំ", "with what it types");
      await tab.keyboard.press("Enter");
      await tab.waitForFunction(() => /Save 1 row/.test(document.querySelector("#save-btn").textContent));
      assert(await press("я", "KeyZ", { ctrlKey: true }), "Ctrl+Z on a Russian keyboard");
      assert((await cell.textContent()) === before, "undoes the edit");
      assert(await press("Я", "KeyZ", { ctrlKey: true, shiftKey: true }), "and Ctrl+Shift+Z");
      assert((await cell.textContent()) === "ាំ", "brings it back");
      assert(await press("я", "KeyZ", { ctrlKey: true }), "Ctrl+Z again");
      assert(await press("λ", "KeyK", { ctrlKey: true }), "Ctrl+K");
      await tab.waitForSelector("#menu.palette:not(.hidden)");
      await tab.keyboard.press("Escape");
      // on a keyboard with Latin letters it is the letter that counts, wherever its key is
      await cell.click();
      assert(!(await press("w", "KeyZ", { ctrlKey: true })), "Ctrl+W of a French keyboard is not Ctrl+Z");
    } finally {
      await tab.close();
    }
  });

  await step("a phone's keyboard leaves what is typed as it is", async () => {
    const tab = await browser.newPage();
    try {
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const off = () => tab.$$eval("textarea, input:not([type=checkbox]):not([type=file]):not([type=number])", (all) => all.filter((x) => x.id !== "pg-input" && !x.closest(".cm-editor") && !(x.autocapitalize === "none" && x.getAttribute("autocorrect") === "off" && x.getAttribute("spellcheck") === "false" && x.autocomplete === "off")).map((x) => x.outerHTML.slice(0, 120)).join("\n"));
      const column = (await tab.$$eval("#grid thead th", (all) => all.map((h) => h.querySelector(".name")?.textContent))).indexOf("title") - 1;
      await tab.locator(`#grid td[data-r="0"][data-c="${column}"]`).dblclick();
      await tab.waitForSelector("#popover textarea, #popover input");
      assert(!(await off()), `the page and a cell's editor: ${await off()}`);
      await tab.keyboard.press("Escape");
      await tab.goto("about:blank");
      const filter = { kind: "FilterGroup", id: "g", after: "and", filters: [{ kind: "ColumnFilter", id: "a", column: "title", operator: "contains", value: "a", after: "and" }] };
      await tab.goto(`${BASE}#table=post&view=table&filter=${encodeURIComponent(JSON.stringify(filter))}`);
      await tab.waitForSelector("#filter-bar input");
      assert(!(await off()), `a filter: ${await off()}`);
    } finally {
      await tab.close();
    }
  });

  await step("a browser that translates the page leaves names and data as they are", async () => {
    const translated = (sel) => page.$$eval(sel, (all) => all.filter((x) => x.translate).length);
    await go("#table=post&view=table");
    assert((await page.locator("#grid td").count()) && !(await translated("#grid td, #grid th *, #tables a, #conn")), "the grid and the names of tables");
    await page.locator('#grid td[data-r="0"][data-c="1"]').dblclick();
    await page.waitForSelector("#popover:not(.hidden)");
    assert(!(await translated("#popover *")), "a cell's editor");
    await page.keyboard.press("Escape");
    await go("#view=visualizer");
    assert((await page.locator("#viz .card, #viz .erd-card, #viz [data-col]").count()) && !(await translated("#viz *")), "the diagram");
    assert((await translated("#toolbar button, .toolbar button")) > 0, "the page's own words can be");
  });

  await step("in a contrast theme of Windows the icons, the open table, selected and changed cells can be told", async () => {
    const tab = await browser.newPage({ forcedColors: "active" });
    try {
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const css = (sel, ...names) => tab.$eval(sel, (x, all) => all.map((n) => getComputedStyle(x)[n]), names);
      const [canvas] = await css("body", "backgroundColor");
      const blank = await tab.$$eval(".ico", (all, bg) => all.filter((x) => x.checkVisibility() && getComputedStyle(x).backgroundColor === bg).map((x) => x.className), canvas);
      assert(!blank.length, `icons in the colour of the page: ${blank}`);
      assert((await css("#tables a.active", "outlineStyle"))[0] === "solid", "the open table");
      const column = (await tab.$$eval("#grid thead th", (all) => all.map((h) => h.querySelector(".name")?.textContent))).indexOf("title") - 1;
      const at = (r) => `#grid td[data-r="${r}"][data-c="${column}"]`;
      await tab.click(at(0));
      await tab.keyboard.press("x");
      await tab.keyboard.press("Enter");
      await tab.waitForSelector(`${at(0)}.edited`);
      assert((await css(at(0), "textDecorationLine"))[0] === "underline" && (await css(at(3), "textDecorationLine"))[0] === "none", "a changed cell");
      await tab.click(at(1));
      await tab.keyboard.press("Shift+ArrowDown");
      assert((await css(at(1), "backgroundColor"))[0] !== (await css(at(4), "backgroundColor"))[0], "selected cells");
    } finally {
      await tab.close();
    }
  });

  await step("copying works on a page of http:// that isn't localhost, where the browser has no navigator.clipboard", async () => {
    const tab = await browser.newPage();
    try {
      await tab.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const pasted = async () => {
        await tab.evaluate(() => { const t = document.createElement("textarea"); t.id = "pasted"; document.body.append(t); t.focus(); });
        await tab.keyboard.press("Control+v");
        const text = await tab.inputValue("#pasted");
        await tab.evaluate(() => document.querySelector("#pasted").remove());
        return text;
      };
      const column = (await tab.$$eval("#grid thead th", (all) => all.map((h) => h.querySelector(".name")?.textContent))).indexOf("title") - 1;
      const cell = tab.locator(`#grid td[data-r="1"][data-c="${column}"]`);
      const title = await cell.textContent();
      await cell.click({ button: "right" });
      await tab.locator("#menu .m-item", { hasText: "Copy value" }).first().click();
      await tab.waitForFunction(() => /Copied/.test(document.querySelector("#toast").textContent));
      assert((await pasted()) === title, "a cell's value");
      await tab.click("#export-btn");
      await tab.locator("#find-code-item").click();
      await tab.click("#find-code-copy");
      await tab.waitForFunction(() => /Copied the find/.test(document.querySelector("#toast").textContent));
      assert(/find\(/.test(await pasted()), "from a popover");
    } finally {
      await tab.close();
    }
  });

  await step("SQL view: Stop appears while a statement takes long, and cancels it", async () => {
    const tab = await browser.newPage();
    try {
      let running, asked;
      // SQLite can't stop a statement: a database that can is played here
      await tab.route("**/api", async (route) => {
        const body = route.request().postDataJSON();
        const answer = (json) => route.fulfill({ json });
        if (body.procedure === "introspect") {
          const json = await (await route.fetch()).json();
          json.result.capabilities.sqlStop = true;
          return answer(json);
        }
        if (body.procedure === "raw") return new Promise((done) => (running = { id: body.runId, stop: () => done(answer({ ok: false, error: { name: "StudioError", message: "Stopped" } })) }));
        if (body.procedure !== "raw-cancel") return route.continue();
        asked = body.runId;
        await answer({ ok: true, result: { cancelled: true } });
        running.stop();
      });
      await tab.goto(`${BASE}#view=sql`);
      await tab.waitForSelector("#sql-editor .cm-content");
      await tab.click("#sql-editor .cm-content");
      await tab.keyboard.press("ControlOrMeta+a");
      await tab.keyboard.type("SELECT 1");
      await tab.keyboard.press("Escape");
      assert(await tab.isHidden("#sql-stop"), "nothing to stop yet");
      await tab.click("#sql-run");
      await tab.click("#sql-stop");
      await tab.waitForFunction(() => /^Stopped/.test(document.querySelector("#sql-empty").textContent));
      assert(asked && asked === running.id, "the run that was started");
      assert(await tab.isHidden("#sql-stop") && await tab.isEnabled("#sql-run"), "ready for the next one");
    } finally {
      await tab.close();
    }
  });

  await step("other rows asked for while a query runs: the page lets go of the first one, and says nothing of it", async () => {
    const tab = await browser.newPage();
    try {
      let hold = false, held = 0;
      await tab.route("**/api", async (route) => {
        if (hold && route.request().postDataJSON().procedure === "query") {
          hold = false;
          held++;
          return; // never answered
        }
        await route.continue();
      });
      const gone = [];
      tab.on("requestfailed", (r) => gone.push(r.postDataJSON()));
      await tab.goto(`${BASE}#table=post&view=table`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const sort = (by) => tab.evaluate((x) => (location.hash = `table=post&view=table&sort=${x}`), by);
      hold = true;
      await sort("title:asc");
      for (let i = 0; i < 100 && !held; i++) await tab.waitForTimeout(20);
      assert(held === 1 && !gone.length, "the first one waits");
      await sort("id:desc");
      await tab.waitForFunction(() => !document.querySelector("#refresh-btn").disabled);
      assert(gone.length === 1 && gone[0].sortOrder[0].column === "title", `let go: ${JSON.stringify(gone)}`);
      assert(!(await tab.locator("#toast").textContent()).trim() && !(await tab.locator("#grid-wrap").textContent()).includes("reachable"), "no message");
    } finally {
      await tab.close();
    }
  });

  await step("a count that takes long: the rows come first, pages can be turned meanwhile, and then the number is there", async () => {
    const tab = await browser.newPage();
    try {
      let answer, counts = 0, fail = false;
      // SQLite counts at once: a database that takes its time is played here
      await tab.route("**/api", async (route) => {
        const body = route.request().postDataJSON();
        if (body.procedure !== "introspect" && body.procedure !== "query") return route.continue();
        const json = await (await route.fetch()).json();
        if (body.procedure === "introspect") json.result.capabilities.lateCount = true;
        else if (body.rows === false) {
          counts++;
          await new Promise((r) => (answer = r));
          if (fail) return route.fulfill({ json: { ok: false, error: { name: "Error", message: "no" } } }).catch(() => {});
        } else if (body.countWithin) Object.assign(json.result, { filteredRowCount: -1, counting: true });
        await route.fulfill({ json }).catch(() => {}); // the page may have let go of it
      });
      await tab.goto(`${BASE}#table=post&view=table&size=25`);
      await tab.waitForSelector('#grid tbody tr[data-r="0"]');
      const told = () => tab.textContent("#row-count");
      const says = (re) => tab.waitForFunction((x) => new RegExp(x).test(document.querySelector("#row-count").textContent), re);
      const size = Number(await tab.textContent("#pg-size-label").then((t) => parseInt(t, 10)));
      assert((await told()) === `1–${size} of … rows`, await told());
      assert(await tab.isDisabled("#pg-last") && (await tab.textContent("#pg-total")) === "…", "the last page isn't known");
      await tab.click("#pg-next");
      await says(`^${size + 1}–`);
      assert(counts === 1, "one count for all pages");
      answer();
      await says("of [\\d,]+ rows");
      assert(await tab.isEnabled("#pg-last") && /^\d/.test(await tab.textContent("#pg-total")), "the last page is known");
      const total = (await told()).split(" of ")[1];
      // another filter is another count, and a page far past the end waits for it
      await tab.evaluate((n) => (location.hash = `table=post&view=table&page=9999&size=${n}`), size);
      await tab.waitForFunction(() => Number(document.querySelector("#pg-input").value) < 9999);
      assert((await told()).endsWith(total) || counts > 1, await told());
      // one that fails says so
      fail = true;
      await tab.click("#pg-first");
      await says("^1–");
      await tab.click("#refresh-btn");
      await says("of … rows");
      answer();
      await tab.waitForFunction(() => /couldn't be counted/.test(document.querySelector("#row-count").title));
      assert(/ of many rows$/.test(await told()), await told());
    } finally {
      await tab.close();
    }
  });

  await step("very long values: the grid holds their start, the preview gives all of it on request, and an editor the whole", async () => {
    const tab = await browser.newPage();
    try {
      const long = "word ".repeat(200_000);
      await tab.route("**/api", async (route) => {
        const body = route.request().postDataJSON();
        if (body.procedure !== "query" || body.table !== "Post") return route.continue();
        const json = await (await route.fetch()).json();
        if (json.result.rows.length) json.result.rows[0].title = long;
        await route.fulfill({ json });
      });
      await tab.goto(`${BASE}#table=post&view=table`);
      const cell = tab.locator('#grid tbody tr[data-r="0"] td', { hasText: "word word" });
      await cell.waitFor();
      const text = await cell.innerText();
      assert(text.length < 1100 && text.endsWith("…"), `${text.length} characters in the cell`);
      await cell.click();
      await tab.click("#preview-btn");
      const field = tab.locator('#rp-body .rp-field[data-col="title"]');
      const all = field.locator(".rp-all");
      assert((await all.innerText()) === "Show all 1,000,000 characters", await all.innerText());
      await all.click();
      assert((await field.locator(".v").evaluate((n) => n.textContent.length)) === long.length, "the whole text");
      assert((await tab.locator("#rp-body textarea").count()) === 0 && (await tab.evaluate(() => document.activeElement.tagName)) !== "TEXTAREA", "no editor opened");
      await cell.dblclick();
      await tab.waitForFunction((n) => document.activeElement.value?.length === n, long.length);
      await tab.keyboard.press("Escape");
    } finally {
      await tab.close();
    }
  });

  await step("the comparison with the database is asked for once, after the first rows", async () => {
    for (const [hash, want] of [["table=post&view=table", ["query", "query answered", "schema-diff"]], ["view=visualizer", ["schema-diff"]]]) {
      const tab = await browser.newPage();
      try {
        const seen = [];
        await tab.route("**/api", async (route) => {
          const { procedure } = route.request().postDataJSON();
          if (procedure !== "query" && procedure !== "schema-diff") return route.continue();
          seen.push(procedure);
          const response = await route.fetch();
          if (procedure === "query") {
            await new Promise((r) => setTimeout(r, 300));
            seen.push("query answered");
          }
          await route.fulfill({ response });
        });
        await tab.goto(`${BASE}#${hash}`);
        await tab.waitForResponse((r) => /"schema-diff"/.test(r.request().postData() || ""));
        await tab.waitForTimeout(300);
        assert(seen.join() === want.join(), `${hash}: ${seen}`);
      } finally {
        await tab.close();
      }
    }
  });

  await step("a statement with very many rows: the status says that they are the first ones", async () => {
    const tab = await browser.newPage();
    try {
      await tab.goto(`${BASE}#view=sql`);
      await tab.click(".cm-content");
      await tab.keyboard.press("ControlOrMeta+a");
      await tab.keyboard.insertText("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 100005) SELECT n FROM c");
      await tab.click("#sql-run");
      await tab.waitForSelector("#sql-grid tbody tr");
      const status = await tab.textContent("#sql-status");
      assert(status.startsWith("the first 100,000 of 100,005 rows (showing 5,000)"), status);
    } finally {
      await tab.close();
    }
  });

  await step("files: the page has their size, and the content comes when it is needed", async () => {
    const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
    const tab = await context.newPage();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEUlEQVR4nGP4z8DwH4QZMBgAoXkL9U3EmgcAAAAASUVORK5CYII="; // 2×3 red
    const sizes = [200_000, 9_000_000, 9_000_001, 300_000_000];
    let asked = 0, saved = null;
    try {
      // the example has no files: `body` holds some here
      await tab.route("**/api", async (route) => {
        const req = route.request().postDataJSON();
        if (req.procedure === "save") {
          saved = req;
          return route.fulfill({ json: { ok: true, result: { inserted: [], updated: [null], affected: 0 } } });
        }
        if (req.procedure !== "query" || req.table !== "Post" || req.rows === false) return route.continue();
        const json = await (await route.fetch()).json();
        if (!req.largeOver) asked++;
        json.result.rows.forEach((row, i) => { if (i < 4) row.body = req.largeOver ? { $studioLarge: sizes[i] } : { $binary: png }; });
        await route.fulfill({ json });
      });
      await tab.goto(`${BASE}#table=post&view=table`);
      const at = (r) => tab.locator(`#grid tbody tr[data-r="${r}"] td`, { hasText: "<binary" });
      await at(0).waitFor();
      assert(/<binary 200,?000 bytes>/.test(await at(0).innerText()) && asked === 0, await at(0).innerText());
      // a small one is previewed by itself, a large one when asked
      await at(0).click();
      await tab.click("#preview-btn");
      const body = tab.locator('#rp-body .rp-field[data-col="body"]');
      await body.locator("img.rp-img").waitFor();
      assert(asked === 1, `${asked} asked`);
      await at(1).click();
      const load = body.locator("button", { hasText: "Load 9 MB" });
      await load.waitFor();
      await tab.waitForTimeout(400);
      assert(asked === 1, "not by itself");
      await load.click();
      await body.locator("img.rp-img").waitFor();
      assert(asked === 2 && !(await tab.locator("#popover").isVisible()), "loaded, and no editor");
      // copying and editing get the content first
      await at(2).click();
      await tab.keyboard.press("ControlOrMeta+c");
      await tab.waitForFunction(async (b64) => (await navigator.clipboard.readText()).includes(b64.slice(0, 40)), png);
      await at(3).click();
      await tab.keyboard.press("ControlOrMeta+c");
      await tab.waitForFunction(() => /300 MB together, too much/.test(document.body.innerText));
      assert(asked === 3, `${asked} asked`);
      // clearing one doesn't: the server knows it by its size
      await tab.keyboard.press("Delete");
      await tab.click("#save-btn");
      await tab.waitForFunction(() => document.querySelector("#save-btn").classList.contains("hidden")); // nothing is staged when the page closes
      assert(asked === 3 && saved.updates[0].original.body.$studioLarge === sizes[3], JSON.stringify(saved));
    } finally {
      await context.close();
    }
  });

  await step("foreign keys of two columns: the link, the name on hover, the picker and sample rows go by the whole key", async () => {
    const repo = require("module").createRequire(`${process.cwd()}/package.json`);
    const { DataSource, EntitySchema } = repo("typeorm");
    const { startStudio } = repo("./dist");
    const Unit = new EntitySchema({ name: "Unit", columns: { org: { type: Number, primary: true }, code: { type: String, primary: true }, name: { type: String } } });
    const Item = new EntitySchema({ name: "Item", columns: { id: { type: Number, primary: true, generated: true } }, relations: { unit: { type: "many-to-one", target: "Unit", nullable: true } } });
    const ds = await new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Unit, Item], synchronize: true }).initialize();
    await ds.getRepository("Unit").save([[1, "a"], [1, "b"], [2, "a"], [2, "c"]].map(([org, code]) => ({ org, code, name: `Unit ${org}${code}` })));
    await ds.getRepository("Item").save([{ unit: { org: 2, code: "a" } }, {}]);
    const studio = await startStudio(ds, { port: 0, host: "127.0.0.1", token: false, open: false, logger: false });
    const tab = await browser.newPage();
    tab.on("pageerror", (e) => errors.push(e.message));
    try {
      const at = async (row, name) => tab.locator("#grid tbody tr:not([hidden])").nth(row).locator("td").nth(await tab.evaluate((n) => [...document.querySelectorAll("#grid th")].findIndex((h) => h.textContent.includes(n)), name));
      const open = async () => { await tab.goto(`http://127.0.0.1:${studio.address().port}/#table=item`); await tab.reload(); await tab.waitForSelector("#grid td[data-r]"); };
      await open();
      const code = await at(0, "unitCode");
      await code.hover();
      await tab.waitForFunction(() => [...document.querySelectorAll("#grid td")].some((td) => td.title === "a → unit: Unit 2a"));
      await code.locator(".go").click();
      await tab.waitForFunction(() => /Unit 2a/.test(document.querySelector("#grid tbody").innerText) && !/Unit 1a/.test(document.querySelector("#grid tbody").innerText));
      await open();
      await (await at(1, "unitCode")).dblclick();
      await tab.click('#popover .fk-opt:has-text("Unit 2c")');
      await tab.keyboard.press("Control+s");
      await tab.waitForFunction(() => /Saved/.test(document.querySelector("#toast").textContent));
      const rows = () => ds.query('SELECT "unitOrg" AS o, "unitCode" AS c FROM item ORDER BY id');
      assert(JSON.stringify((await rows())[1]) === '{"o":2,"c":"c"}', "both columns: " + JSON.stringify(await rows()));
      await tab.click("#insert-more");
      await tab.click('#menu .m-item:has-text("ample rows")');
      await tab.fill("#sample-count", "30");
      await tab.click("#sample-go");
      await tab.waitForSelector("#grid tr.new");
      await tab.keyboard.press("Control+s");
      await tab.waitForSelector("#grid tr.new", { state: "detached" });
      assert((await rows()).length === 32, "all saved: " + (await rows()).length);
      await tab.waitForLoadState("networkidle"); // the page stays where it is while it saves
      await tab.goto(`http://127.0.0.1:${studio.address().port}/#view=visualizer`);
      await tab.waitForSelector("#viz-lines path", { state: "attached" });
      assert((await tab.locator("#viz-lines path").count()) === 1, "one line in the diagram");
    } finally {
      await tab.close();
      studio.close();
      await ds.destroy();
    }
  });

  await step("objects: one column on phones", async () => {
    await page.setViewportSize({ width: 390, height: 800 });
    await go("#view=objects");
    await page.waitForSelector(".ob-item");
    assert(!(await page.isVisible("#ob-detail")), "list first");
    await page.click('.ob-item:has-text("popular_post")');
    await page.waitForSelector("#ob-code .cm-content");
    assert(!(await page.isVisible("#ob-list")), "then the details");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
    await page.click(".ob-back");
    assert(await page.isVisible("#ob-list"), "back to the list");
    await page.setViewportSize({ width: 1440, height: 860 });
  });

  console.log("page errors:", errors);
  console.log(fails || errors.length ? `${fails} FAILED` : "ALL PASSED");
  await browser.close();
  process.exit(fails || errors.length ? 1 : 0);
})();
