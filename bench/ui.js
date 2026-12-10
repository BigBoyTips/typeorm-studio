// Browser timings of the grid on the benchmark database (Studio on BASE, default port 5556).
const { chromium } = require("playwright");
const BASE = process.env.BASE || "http://127.0.0.1:5556/";
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(() => localStorage.clear());
  const p = await ctx.newPage();
  const rows = () => p.locator("#grid tbody tr").count();
  const time = async (label, act, until) => {
    const ts = [];
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await act(i);
      await p.waitForFunction(until, null, { timeout: 60000 });
      ts.push(performance.now() - t);
    }
    ts.sort((a, b) => a - b);
    console.log(`| ${label} | ${ts[1].toFixed(0)} |`);
  };
  console.log("| browser action (Postgres, 1M posts) | median ms |\n|---|--:|");
  {
    const ts = [];
    for (let i = 0; i < 3; i++) {
      const fresh = await ctx.newPage();
      const t = performance.now();
      await fresh.goto(BASE + "#table=post&view=table");
      await fresh.waitForFunction(() => document.querySelectorAll("#grid tbody tr").length === 25 && /of 1,000,000/.test(document.querySelector("#row-count").textContent));
      ts.push(performance.now() - t);
      await fresh.close();
    }
    ts.sort((a, b) => a - b);
    console.log(`| open Studio on a table, first 25 rows painted (cold page load) | ${ts[1].toFixed(0)} |`);
  }
  await p.goto(BASE + "#table=post&view=table"); await p.waitForFunction(() => document.querySelectorAll("#grid tbody tr").length === 25);
  await time("next page (count reused)", async (i) => { await p.evaluate(() => { window.__first = document.querySelector("#grid tbody td[data-c='0']").textContent; }); await p.click("#pg-next"); }, () => document.querySelector("#grid tbody td[data-c='0']").textContent !== window.__first);
  await time("last page (offset ~1M)", async (i) => { await p.click(i % 2 ? "#pg-first" : "#pg-last"); }, () => !document.querySelector("#refresh-btn").disabled);
  await p.goto(BASE + "#table=post&view=table&size=500"); await p.waitForFunction(() => document.querySelectorAll("#grid tbody tr").length === 500);
  await time("500 rows/page: next page", async () => { await p.evaluate(() => { window.__first = document.querySelector("#grid tbody td[data-c='0']").textContent; }); await p.click("#pg-next"); }, () => document.querySelector("#grid tbody td[data-c='0']").textContent !== window.__first);
  await p.goto(BASE + "#table=post&view=table&size=500&join=author.name,author.email,author.org.name"); await p.waitForFunction(() => document.querySelectorAll("#grid th.joined").length === 3 && document.querySelectorAll("#grid tbody tr").length === 500);
  await time("500 rows/page + 3 joined columns: next page", async () => { await p.evaluate(() => { window.__first = document.querySelector("#grid tbody td[data-c='0']").textContent; }); await p.click("#pg-next"); }, () => document.querySelector("#grid tbody td[data-c='0']").textContent !== window.__first);
  await time("sort by joined author.name (500 rows)", async (i) => { await p.locator("#grid th.joined").first().hover(); await p.locator("#grid th.joined").first().locator("button[title^='Sort']").click(); }, () => !document.querySelector("#refresh-btn").disabled);
  // infinite scroll: rows accumulate; each append re-renders the grid
  await p.goto(BASE + "#table=post&view=table&size=250"); await p.waitForFunction(() => document.querySelectorAll("#grid tbody tr").length === 250);
  await p.evaluate(() => { const c = document.querySelector("#infinite"); c.checked = true; c.dispatchEvent(new Event("change")); });
  await p.waitForFunction(() => document.querySelectorAll("#grid tbody tr").length === 250);
  console.log("\n| infinite scroll: rows loaded → after append | append ms | DOM nodes | JS heap MiB |\n|---|--:|--:|--:|");
  for (let n = 250; n < 5000; n += 250) {
    const t = performance.now();
    await p.evaluate(() => { const w = document.querySelector("#grid-wrap"); w.scrollTop = w.scrollHeight; w.dispatchEvent(new Event("scroll")); });
    await p.waitForFunction((n) => document.querySelectorAll("#grid tbody tr").length > n, n, { timeout: 60000 });
    const ms = performance.now() - t;
    if ([500, 1000, 2000, 3000, 4000, 4750].includes(n + 250) || n + 250 >= 5000) {
      const m = await p.evaluate(() => ({ nodes: document.getElementsByTagName("*").length, heap: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0 }));
      console.log(`| ${n + 250} | ${ms.toFixed(0)} | ${m.nodes} | ${m.heap.toFixed(0)} |`);
    }
  }
  await b.close();
})();
