/* TypeORM Studio UI — no framework, no build step (CodeMirror is pre-bundled in vendor/).
 *
 * Interaction model follows Prisma Studio (reverse-engineered, see docs/):
 * a navigation sidebar (Studio views + table list), a compact icon toolbar,
 * filter "pills", popover cell editors, staged edits saved with
 * "Save N rows" / "Discard edits", row selection with "copy as" and
 * "Delete N rows", pinned and sortable columns, relation arrows, a
 * paginated or infinite-scrolling grid, a Visualizer, an operations Console
 * and a SQL editor. State lives in the URL hash. */
(() => {
  "use strict";

  /* ================================================================ */
  /* utilities                                                        */
  /* ================================================================ */
  const API = "api";
  const $ = (s) => document.querySelector(s);
  /** What is typed is data, a name or SQL: a phone's keyboard shouldn't start it with a capital or put another word in its place. */
  const AS_TYPED = { autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false" };
  const el = (tag, attrs = {}, ...children) => {
    const n = document.createElement(tag);
    if (tag === "input" || tag === "textarea") attrs = { ...AS_TYPED, ...attrs };
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(n.style, v);
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "text") n.textContent = v;
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
    return n;
  };
  /** The browser has no `navigator.clipboard` on a page of http:// that isn't localhost, such as http://192.168.1.20:5555. */
  function copyText(text) {
    if (navigator.clipboard) return navigator.clipboard.writeText(text);
    const from = document.activeElement;
    const box = el("textarea", { readonly: true, "aria-hidden": "true", style: { position: "fixed", top: "0", left: "0", width: "1px", height: "1px", opacity: "0" } });
    box.value = text;
    (document.querySelector("dialog[open]") || document.body).append(box); // a dialog keeps the focus inside
    box.select();
    const copied = document.execCommand("copy");
    box.remove();
    from?.focus({ preventScroll: true });
    return copied ? Promise.resolve() : Promise.reject(new Error("Not copied"));
  }
  const ico = (name, extra = "") => el("span", { class: `ico ico-${name} ${extra}`.trim(), "aria-hidden": "true" });
  const store = {
    get(k, d) { try { const v = localStorage.getItem("typeorm-studio:" + k); return (v && JSON.parse(v)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem("typeorm-studio:" + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
    /** One entry of a stored map, by entity id: another tab may have stored others since this one read them. */
    setEntry(k, map, id) { const all = this.get(k, {}); if (id in map) all[id] = map[id]; else delete all[id]; this.set(k, all); },
  };
  const uid = () => Math.random().toString(36).slice(2, 9);
  const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl";
  /** The letter of a shortcut. On a keyboard for Russian, Greek or Khmer the key that has the Z types another, so there it goes by the key. */
  const letter = (e) => (/[^\x00-\x7f]/.test(e.key) && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3) : e.key).toLowerCase();
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const relText = (t) => t.relations.map((r) => `${r.name} › ${r.target}`).join(" · ");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  /** Notices fade after a moment. Errors stay until dismissed or until the view changes. */
  function toast(msg, isError = false, { action, ms = 2600 } = {}) {
    const box = $("#toast");
    let t;
    if (action) {
      // one action at a time: an older Undo would now act on a newer save
      box.querySelectorAll(".toast.with-action").forEach((x) => x.remove());
      t = el("div", { class: "toast with-action", role: "status" },
        el("span", { text: msg }),
        el("button", { class: "toast-act", type: "button", onclick: () => { t.remove(); action.run(); } }, action.label));
      setTimeout(() => t.remove(), ms);
    } else if (isError) {
      box.querySelectorAll(".toast.error").forEach((x) => { if (x.dataset.msg === msg) x.remove(); });
      t = el("div", { class: "toast error", role: "alert", "data-msg": msg },
        el("span", { text: msg }),
        el("button", { class: "toast-x", type: "button", "aria-label": "Dismiss", title: "Dismiss", onclick: () => t.remove() }, ico("x")));
    } else {
      t = el("div", { class: "toast", text: msg });
      setTimeout(() => t.remove(), 2600);
    }
    box.append(t);
    while (box.children.length > 4) box.firstElementChild.remove();
  }
  const clearErrors = () => $("#toast").querySelectorAll(".toast.error").forEach((t) => t.remove());

  /* ================================================================ */
  /* state                                                            */
  /* ================================================================ */
  const VIEWS = ["table", "visualizer", "console", "sql", "queries", "objects"];
  const S = {
    meta: null,
    caps: {},
    tables: new Map(), // entity id -> table
    view: "table",
    schema: null,
    table: null, // entity id
    object: null, // database object open in the Objects view, as "type:id"
    rows: [],
    total: 0,
    page: 0,
    size: 25,
    infinite: store.get("infinite", false),
    sort: [],
    filter: emptyGroup(),
    pills: [], // editable filter pills (draft)
    search: "",
    edits: new Map(), // row index -> { col: value }
    newRows: [],
    selected: new Set(),
    // what is kept for each table, per database (see loadTableSettings)
    pinned: {},
    widths: {},
    hidden: {}, // entity id -> hidden grid column keys
    colOrder: {}, // entity id -> "entity" (declared order) or column names in a custom order
    views: {}, // entity id -> saved views [{ name, filter, sort, search, hidden, joins }]
    joins: {}, // entity id -> joined related columns, as "relation.column" paths
    focus: null, // { r, c } display-row / visible-column indexes
    anchor: null,
    reqId: 0,
    loadingMore: false,
    loadError: null, // message of the last failed page load, shown in the grid
    countKey: null, // table, filter and search that S.total was counted for
    counting: null, // { key, abort } of a count that is on its way: S.total is only what is known to be there until then
    log: [],
  };
  function emptyGroup() { return { kind: "FilterGroup", id: "root", after: "and", filters: [] }; }

  /* ================================================================ */
  /* API (every call is logged for the Console view)                  */
  /* ================================================================ */
  // Like Prisma Studio, the Console shows data operations; the background drift check is left out.
  const LOGGED = new Set(["introspect", "query", "export", "insert", "update", "delete", "save", "raw", "db-objects", "db-object", "db-object-save", "db-object-run", "db-object-drop"]);
  const WRITES = new Set(["insert", "update", "delete", "save", "raw", "db-object-save", "db-object-run", "db-object-drop"]);
  /** What to say when the app or a proxy in front of Studio answered in its place: a login page, a 413, a 502… */
  function notFromStudio(res, procedure) {
    const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    let message;
    if (res.status === 413) message = `The app or proxy in front of Studio refused this request because it is too large (${status}). Save fewer rows at a time, or raise the limit there`;
    else if (res.redirected || res.ok || res.status === 401 || res.status === 403) message = `The app in front of Studio answered this request itself (${res.redirected ? `it went to ${new URL(res.url).pathname}` : status}). If you were signed out, sign in again in another tab and retry here: your unsaved edits are kept`;
    else message = `The app or proxy in front of Studio answered ${status}${WRITES.has(procedure) ? ". Studio may have done this before that: refresh to see, before you try again" : ""}`;
    return { name: "NotFromStudio", message };
  }
  /** `quiet`: a lookup Studio makes on its own (a foreign key's label, a count), left out of the Console. */
  async function call(procedure, payload = {}, { quiet = false, signal } = {}) {
    let body;
    try {
      const res = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ procedure, timeZone: zoneName(), ...payload }), signal });
      const text = await res.text();
      try { body = JSON.parse(text); } catch { /* not from Studio */ }
      if (typeof body?.ok !== "boolean" || (!body.ok && typeof body.error?.message !== "string")) body = { ok: false, error: notFromStudio(res, procedure) };
    } catch (e) {
      if (signal?.aborted) throw e; // not waited for any more
      body = { ok: false, error: { name: "NetworkError", message: "Studio server is not reachable: " + e.message + (WRITES.has(procedure) ? ". It may have done this before the connection was lost: refresh to see, before you try again" : "") } };
    }
    if (LOGGED.has(procedure) && !quiet) logOp(procedure, body);
    if (!body.ok) {
      const err = new Error(body.error.message);
      err.name = body.error.name || "Error";
      err.query = body.error.query;
      err.at = body.error.at;
      throw err;
    }
    return body.result;
  }
  function logOp(procedure, body) {
    S.log.push({ id: uid(), procedure, at: new Date(), ok: body.ok, error: body.ok ? null : body.error.message, queries: body.queries || [] });
    if (S.log.length > 300) S.log.shift();
    if (S.view === "console") renderConsole(true);
  }

  /* ================================================================ */
  /* URL hash state                                                   */
  /* ================================================================ */
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    S.view = VIEWS.includes(p.get("view")) ? p.get("view") : "table";
    if ((S.view === "sql" && !S.caps.sqlEditor) || (S.view === "objects" && !S.caps.dbObjects)) S.view = "table";
    S.object = S.view === "objects" ? p.get("object") : null;
    S.schema = p.get("schema");
    const t = p.get("table");
    S.table = t ? (findTable(t, S.schema, p.get("entity")) || {}).id || null : null;
    S.page = Math.max(0, Number(p.get("page") || 1) - 1);
    // a link's size wins; otherwise the size you picked last (writeHash leaves the default out of links)
    S.size = PAGE_SIZES.includes(Number(p.get("size"))) ? Number(p.get("size")) : PAGE_SIZES.includes(store.get("page-size", 25)) ? store.get("page-size", 25) : 25;
    S.search = p.get("search") || "";
    S.sort = (p.get("sort") || "").split(",").filter(Boolean).map((s) => {
      const [column, direction] = s.split(":");
      return { column, direction: direction === "desc" ? "desc" : "asc" };
    });
    S.filter = p.get("filter") ? linkedFilter(p.get("filter")) : emptyGroup();
    if (!S.filter) {
      S.filter = emptyGroup();
      S.damagedLink = true;
    }
    // a row link (Copy link in the row preview) opens its row in the preview once it loads
    S.openRow = S.view === "table" && p.get("row") === "1";
    if (S.table && p.get("deleted") === "1") store.set(deletedKey(S.table), true);
    // a shared link brings its joined columns along
    if (S.table && p.has("join")) storeJoins(S.table, p.get("join").split(",").filter(Boolean));
  }
  /** The filter in a link, or null when it isn't one (cut off by a chat app, edited by hand…). */
  function linkedFilter(text) {
    const ok = (f) => !!f && typeof f === "object" && (f.kind === "FilterGroup" ? Array.isArray(f.filters) && f.filters.every(ok)
      : f.kind === "SqlFilter" ? typeof f.sql === "string" : f.kind === "ColumnFilter" && typeof f.column === "string" && typeof f.operator === "string");
    try {
      const f = JSON.parse(text);
      return f && f.kind === "FilterGroup" && ok(f) ? f : null;
    } catch { return null; }
  }
  /**
   * Where a setting of this one database is kept: not of another that has the same name on another server.
   * Before, that was by its name only, or by no name at all if it came from a url: `oldGet`.
   */
  const connKey = (k) => `${k}:${S.meta.driver}:${S.meta.connection}`;
  const oldGet = (k, d) => store.get(`${k}:${S.meta.driver}:${S.meta.database || ""}`, store.get(`${k}:${S.meta.driver}:`, d));
  const connGet = (k, d) => store.get(connKey(k), oldGet(k, d));
  /**
   * The settings of the tables go by the database's name: the same app's copy on another server has the same tables.
   * SQLite files have names like database.sqlite in many projects.
   */
  const tablesKey = (k) => (/sqlite|sqljs/.test(S.meta.driver) ? connKey(k) : `${k}:${S.meta.driver}:${S.meta.database || ""}`);
  function loadTableSettings() {
    // The first time, those that were kept for all databases together, but not another project's table that has the same name
    const known = (id, names) => {
      const t = S.tables.get(id);
      return t && names.every((n) => n.includes(".") || t.columns.some((c) => c.name === n) || t.relations.some((r) => n === `→${r.name}`));
    };
    const load = (k) => {
      if (store.get(tablesKey(k), null) === null) {
        const fits = ([id, v]) => known(id, k === "widths" ? Object.keys(v || {}) : Array.isArray(v) && k !== "views" ? v : []);
        store.set(tablesKey(k), Object.fromEntries(Object.entries(store.get(k, {})).filter(fits)));
      }
      return store.get(tablesKey(k), {});
    };
    Object.assign(S, { pinned: load("pinned"), widths: load("widths"), hidden: load("hidden"), colOrder: load("col-order"), views: load("views"), joins: load("joins") });
    vz.positions = load("viz");
  }
  function writeHash(push = false) {
    if (S.view === "table" && S.table) store.set(connKey("last-table"), S.table); // where a link without a table opens next time
    const p = new URLSearchParams();
    if (S.schema) p.set("schema", S.schema);
    if (S.table && S.view === "table") setTable(p, T());
    p.set("view", S.view);
    if (S.view === "objects" && S.object) p.set("object", S.object);
    if (S.view === "table") {
      if (S.page && !S.infinite) p.set("page", String(S.page + 1));
      if (S.size !== 25) p.set("size", String(S.size));
      if (S.search) p.set("search", S.search);
      if (S.sort.length) p.set("sort", S.sort.map((s) => `${s.column}:${s.direction}`).join(","));
      if (S.filter.filters.length) p.set("filter", JSON.stringify(S.filter));
      if (joinKeys().length) p.set("join", joinKeys().join(","));
      if (showsDeleted()) p.set("deleted", "1");
    }
    updateTitle();
    const hash = "#" + p.toString();
    if (hash === location.hash) return;
    if (push) history.pushState(null, "", hash);
    else history.replaceState(null, "", hash);
  }
  /**
   * The browser tab names what it shows ("post · blog — TypeORM Studio"), so several Studio tabs
   * can be told apart; a dot in front means unsaved changes.
   */
  const VIEW_TITLES = { visualizer: "Visualizer", console: "Console", sql: "SQL", queries: "Queries", objects: "Objects" };
  function updateTitle() {
    if (!S.meta) return;
    const what = S.view === "table" ? (T() ? titleOf(T()) : "") : S.view === "objects" && S.object ? S.object.replace(/^[^:]*:/, "") : VIEW_TITLES[S.view] || "";
    const db = String(S.meta.database || "").split(/[\\/]/).pop();
    const title = [what, db].filter(Boolean).join(" · ");
    const next = `${S.view === "table" && hasPending() ? "● " : ""}${title ? title + " — " : ""}TypeORM Studio`;
    if (document.title !== next) document.title = next;
  }
  /** Several entities can be kept in one table: an entity and those that extend it, or two views of the same rows. */
  const sharesTable = (t) => S.meta.tables.some((o) => o !== t && o.tableName === t.tableName && schemaOf(o) === schemaOf(t));
  /** What a table is called on screen: with its entity where the name alone says too little. */
  const titleOf = (t) => (sharesTable(t) ? `${t.tableName} (${t.id})` : t.tableName);
  /** A table as links name it. */
  const tableParams = (t) => ({ table: t.tableName, ...(sharesTable(t) ? { entity: t.id } : {}) });
  const setTable = (p, t) => { for (const [k, v] of Object.entries(tableParams(t))) p.set(k, v); };
  function findTable(name, schema, entity) {
    const all = S.meta.tables;
    return (entity && all.find((t) => t.id === entity && t.tableName === name)) || all.find((t) => t.tableName === name && (!schema || schemaOf(t) === schema)) || all.find((t) => t.tableName === name) || all.find((t) => t.id === name);
  }

  /* ================================================================ */
  /* table helpers                                                    */
  /* ================================================================ */
  const T = () => S.tables.get(S.table);
  /** "Lock edits": the table view turns read-only in this browser, per database, until unlocked. */
  const isLocked = () => !S.meta.readOnly && !!connGet("locked", false);
  const isReadOnly = () => !T() || T().readOnly || S.meta.readOnly || isLocked();
  function syncConn() {
    $("#conn").textContent = `${S.meta.driver}${S.meta.database ? " · " + S.meta.database : ""}${S.meta.readOnly ? " · read-only" : isLocked() ? " · edits locked" : ""}`;
    $("#conn").title = $("#conn").textContent;
  }
  function setLocked(on) {
    if (on && hasPending()) { toast("Save or discard your changes first", true); return; }
    store.set(connKey("locked"), on);
    syncConn();
    if (S.view === "table" && T()) render();
    toast(on ? "Edits locked: the tables are read-only in this browser" : "Edits unlocked");
  }
  const pendingRows = () => S.edits.size + S.newRows.length;
  const hasPending = () => pendingRows() > 0;
  /** True while a save is running: what would take the rows away has to wait. */
  let saving = false;
  const waitForSave = () => saving && (toast("Saving. Try again in a moment"), true);
  const confirmDiscard = () => !waitForSave() && (!hasPending() || confirm("You have unsaved edits. Discard them?"));
  /** MongoDB: mongosh-style console and JSON filters instead of SQL. */
  const isMongo = () => (S.caps && S.caps.queryLanguage) === "mongodb";
  /** Console drafts and history are kept apart per query language. */
  const draftKey = () => (isMongo() ? "mongo-draft" : "sql-draft");
  const historyKey = () => (isMongo() ? "mongo-history" : "sql-history");
  function defaultSchemaName() {
    const d = S.meta.driver;
    if (/postgres|cockroach/.test(d)) return "public";
    if (/mysql|mariadb|mongodb/.test(d)) return S.meta.database || "default";
    if (/mssql/.test(d)) return "dbo";
    return "main";
  }
  const schemaOf = (t) => t.schema || defaultSchemaName();

  /**
   * A table's columns in the order the user chose: Prisma Studio's (primary key(s) first, then
   * alphabetical) by default, the entity's declared order, or a custom order dragged in the grid
   * (columns it doesn't list yet, such as new ones, follow in the default order).
   */
  function orderedColumns(t) {
    const pref = S.colOrder[t.id];
    const pk = t.columns.filter((c) => c.isPrimary);
    const base = pref === "entity" ? t.columns : [...pk, ...t.columns.filter((c) => !c.isPrimary).sort((a, b) => a.name.localeCompare(b.name))];
    if (!Array.isArray(pref)) return base;
    const at = (c) => { const i = pref.indexOf(c.name); return i < 0 ? pref.length + base.indexOf(c) : i; };
    return [...base].sort((a, b) => at(a) - at(b));
  }
  function setColumnOrder(order) {
    if (order === null) delete S.colOrder[S.table];
    else S.colOrder[S.table] = order;
    store.setEntry(tablesKey("col-order"), S.colOrder, S.table);
    S.focus = null;
    S.anchor = null;
    render();
    if (panelShown()) renderRowPanel();
  }
  /** Drop the dragged data column before or after another one. */
  function moveColumn(from, to, after) {
    if (from === to) return;
    const names = orderedColumns(T()).map((c) => c.name).filter((n) => n !== from);
    const i = names.indexOf(to);
    if (i < 0) return;
    names.splice(after ? i + 1 : i, 0, from);
    setColumnOrder(names);
  }
  /** Back-reference columns (the "many" side of a relation), shown with an arrow like Prisma Studio. */
  function relationColumns(t) {
    return t.relations
      .filter((r) => r.kind === "one-to-many" || r.kind === "many-to-many" || (r.kind === "one-to-one" && !r.joinColumns.length))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  /* ---------- joined (related-row) columns: LEFT JOIN through to-one relations ---------- */
  const MAX_JOINED = 24, MAX_JOIN_DEPTH = 3;
  const canJoin = () => !isMongo() && S.caps.joinedColumns !== false;
  /** Relations that point at one row at most, so joining them never repeats a row. */
  const joinableRelations = (t) => t.relations.filter((r) => r.kind === "many-to-one" || r.kind === "one-to-one").sort((a, b) => a.name.localeCompare(b.name));
  /** Only those there are now: the relation may have been renamed since, or this is another project's entity of that name. */
  const joinKeys = (id = S.table) => (canJoin() && S.tables.has(id) ? S.joins[id] || [] : []).filter((k) => joinedColumn(S.tables.get(id), k));
  /** The relations of a path (a relation of an embedded entity has a dot in its own name), the tables they lead to and its column. */
  function followPath(t, key, depth = 0) {
    const col = t.columns.find((c) => c.name === key);
    if (col) return { col, steps: [], tables: [] };
    if (depth === MAX_JOIN_DEPTH) return null;
    for (const r of joinableRelations(t)) {
      const target = key.startsWith(`${r.name}.`) && S.tables.get(r.target);
      const rest = target && followPath(target, key.slice(r.name.length + 1), depth + 1);
      if (rest) return { col: rest.col, steps: [r.name, ...rest.steps], tables: [target.tableName, ...rest.tables] };
    }
    return null;
  }
  /** "author.profile.bio" on Post → Profile's bio column, as a read-only grid column named by its path. */
  function joinedColumn(t, key) {
    const { col: c, steps, tables: via } = followPath(t, String(key)) || {};
    if (!c || !steps.length) return null;
    return { ...c, name: key, propertyPath: key, isPrimary: false, isGenerated: false, isManaged: false, defaultValue: null, nullable: true, fk: null, joined: { steps, path: steps.join("."), column: c.name, via } };
  }
  const joinedColumns = (t = T()) => joinKeys(t.id).map((k) => joinedColumn(t, k)).filter(Boolean);
  /** A table column or a joined column, by the name filters and sort orders use. */
  const columnByName = (name, t = T()) => t.columns.find((c) => c.name === name) || (String(name).includes(".") ? joinedColumn(t, name) : null);
  function storeJoins(id, keys) {
    const t = S.tables.get(id);
    const valid = [...new Set(keys)].filter((k) => t && joinedColumn(t, k)).slice(0, MAX_JOINED);
    if (valid.length) S.joins[id] = valid;
    else delete S.joins[id];
    store.setEntry(tablesKey("joins"), S.joins, id);
  }
  /** Change the joined columns of the open table and reload its rows. */
  function setJoins(keys) {
    const before = joinKeys();
    storeJoins(S.table, keys);
    const removed = before.filter((k) => !joinKeys().includes(k));
    if (removed.length) {
      const hidden = hiddenKeys().filter((k) => !removed.includes(k));
      if (hidden.length) S.hidden[S.table] = hidden; else delete S.hidden[S.table];
      store.setEntry(tablesKey("hidden"), S.hidden, S.table);
      S.sort = S.sort.filter((x) => !removed.includes(x.column));
    }
    S.focus = null;
    S.anchor = null;
    writeHash();
    load();
  }

  /** Every column the grid can show (data, joined and relation columns), before hiding and pinning. */
  function allGridColumns(t = T()) {
    // joined columns sit right after the foreign key they come through (authorId, then author.name)
    const joined = joinedColumns(t).map((c) => ({ key: c.name, col: c, joined: true }));
    const viaFk = (gc) => {
      const r = t.relations.find((x) => x.name === gc.col.joined.steps[0]);
      return r && r.joinColumns.length ? r.joinColumns[r.joinColumns.length - 1].column : null;
    };
    const data = [];
    for (const c of orderedColumns(t)) {
      data.push({ key: c.name, col: c });
      data.push(...joined.filter((gc) => viaFk(gc) === c.name));
    }
    return [
      ...data,
      ...joined.filter((gc) => !data.includes(gc)),
      ...relationColumns(t).map((r) => ({ key: "→" + r.name, rel: r })),
    ];
  }
  const hiddenKeys = () => S.hidden[S.table] || [];
  /** Grid columns: visible data and relation columns, pinned ones first. */
  function gridColumns() {
    const hidden = hiddenKeys();
    const cols = allGridColumns().filter((c) => !hidden.includes(c.key));
    const pins = S.pinned[S.table] || [];
    const pinned = pins.map((k) => cols.find((c) => c.key === k)).filter(Boolean);
    return [...pinned.map((c) => ({ ...c, pinned: true })), ...cols.filter((c) => !pins.includes(c.key))];
  }
  function displayRows() {
    return [...S.newRows.map((data, ni) => ({ kind: "new", ni, data })), ...S.rows.map((data, ri) => ({ kind: "row", ri, data }))];
  }
  /** displayRows().length, without building the list. */
  const rowCount = () => S.newRows.length + S.rows.length;
  /** displayRows()[i], without building the list. */
  const rowAt = (i) => (i < 0 ? undefined : i < S.newRows.length ? { kind: "new", ni: i, data: S.newRows[i] } : i < rowCount() ? { kind: "row", ri: i - S.newRows.length, data: S.rows[i - S.newRows.length] } : undefined);
  function cellValue(dr, key) {
    if (dr.kind === "new") return dr.data[key];
    const e = S.edits.get(dr.ri);
    return e && key in e ? e[key] : dr.data[key];
  }
  /* ---------- soft-deleted rows ---------- */
  const deletedColumn = (t = T()) => (t && t.columns.find((c) => c.isDeleteDate)) || null;
  /** Whether the open table leaves its soft-deleted rows out, as TypeORM's `find` does. MongoDB returns them always. */
  const canHideDeleted = () => !isMongo() && !!deletedColumn();
  const deletedKey = (id) => `${tablesKey("show-deleted")}:${id}`;
  const showsDeleted = () => canHideDeleted() && store.get(deletedKey(S.table), false) === true;
  const isSoftDeleted = (dr) => { const c = dr && dr.kind === "row" && deletedColumn(); return !!c && (cellValue(dr, c.name) ?? null) !== null; };
  function setShowDeleted(on) {
    if (!confirmDiscard()) return;
    resetPending();
    store.set(deletedKey(S.table), on);
    S.page = 0;
    writeHash(true);
    load();
  }
  function syncDeletedButton() {
    const b = $("#deleted-btn");
    b.classList.toggle("hidden", !canHideDeleted());
    if (!canHideDeleted()) return;
    const on = showsDeleted();
    b.textContent = on ? "soft-deleted shown" : "soft-deleted hidden";
    b.title = `Rows where ${deletedColumn().name} is set are ${on ? "shown, crossed out. Click to leave them out" : "left out, as TypeORM's find does. Click to show them"}`;
    b.setAttribute("aria-pressed", String(on));
    b.onclick = () => setShowDeleted(!on);
  }
  function cellEditable(dr, gc) {
    if (!gc.col || gc.joined || isReadOnly()) return false;
    if (dr.kind === "new") return gc.col.isInsertable !== false; // else any column may be set explicitly on insert
    return gc.col.isUpdatable !== false && !(gc.col.isGenerated && gc.col.isPrimary);
  }
  /** Why a column can't be written, or not always: the entity's `insert: false` and `update: false`, or a computed value. */
  const writeNote = (c) => (c.isUpdatable !== false && c.isInsertable !== false ? "" : c.isUpdatable !== false ? "can't be set in a new row" : c.isInsertable !== false ? "can't be changed once saved" : "can't be edited");
  /** What a draft row stores in a column that was left alone. */
  const unsetText = (c) => (c.isGenerated || c.isManaged || c.defaultValue !== null || c.isInsertable === false ? "(default value)" : c.nullable ? "NULL" : c.group === "string" ? "(empty string)" : "(required)");
  const hasDefault = (c) => c.defaultValue !== null || c.isGenerated || c.isManaged;
  const isRequired = (c) => !c.nullable && !hasDefault(c) && c.isInsertable !== false;

  /* ---------- value display ---------- */
  /** Whether a value is binary data, as the server sends it. */
  const isBinary = (v) => !!v && typeof v === "object" && typeof v.$binary === "string";
  /** Binary data as text that can be typed, pasted and filtered with: hex for keys and other short values. */
  function binaryText(v) {
    const bytes = atob(v.$binary);
    if (bytes.length > 64 || v.subType) return JSON.stringify(v);
    return "0x" + [...bytes].map((ch) => ch.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  }
  /** A file that came without its content, as { $studioLarge: bytes }: see wholeCells(). */
  const isLarge = (v) => !!v && typeof v === "object" && typeof v.$studioLarge === "number";
  /** A file whose former content is too much to send along with a change: its size has to do. */
  const isHeavy = (v) => !isMongo() && isBinary(v) && binarySize(v.$binary) > 5e6;
  const largeText = (v) => `<binary ${plural(v.$studioLarge, "byte")}>`;
  function asText(v, c) {
    if (isLarge(v)) return largeText(v);
    if (v === null || v === undefined) return "";
    if (isBinary(v) && !(c && c.group === "json")) return binaryText(v);
    if (typeof v === "object") return JSON.stringify(v, null, c && c.group === "json" ? 2 : 0);
    return String(v);
  }
  function highlight(text) {
    const q = S.search.trim();
    if (!q || !text) return text;
    const i = text.toLowerCase().indexOf(q.toLowerCase());
    if (i < 0) return text;
    return [text.slice(0, i), el("mark", { text: text.slice(i, i + q.length) }), text.slice(i + q.length)];
  }
  const pad2 = (n) => String(n).padStart(2, "0");
  /** A timestamp column value as a Date, or null when it is not one (date-only columns stay as stored). */
  function asDate(c, v) {
    if (!c || c.group !== "datetime" || c.type === "date" || v === null || v === undefined || v === "") return null;
    const d = momentOf(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  /** Local wall-clock time, sortable and readable: 2026-12-10 09:38:05 (milliseconds only when set). */
  /** Times are shown (and edited) in local time, or in UTC with the "Show times in UTC" setting. */
  let showUtc = store.get("utc", false);
  /** `YYYY-MM-DD HH:MM:SS[.mmm]` in the zone times are shown in (`utc` forces one). */
  function localStamp(d, utc = showUtc) {
    const [y, mo, day, h, mi, s, ms] = utc
      ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()]
      : [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()];
    return `${y < 0 ? y : String(y).padStart(4, "0")}-${pad2(mo + 1)}-${pad2(day)} ${pad2(h)}:${pad2(mi)}:${pad2(s)}${ms ? "." + String(ms).padStart(3, "0") : ""}`;
  }
  /** The zone times are shown in, for the server: `2026-01-31` in a filter is the day that the grid shows. */
  const zoneName = () => { try { return showUtc ? "UTC" : Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } };
  /** A stored or typed date as a Date: without a zone (pasted, imported) it is in the one times are shown in. */
  function momentOf(v) {
    const m = typeof v === "string" && /^\s*(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?))?\s*$/.exec(v);
    return new Date(m ? `${m[1]}T${m[2] || "00:00"}${showUtc ? "Z" : ""}` : v);
  }
  /** "UTC" or "local time (UTC+02:00)": the zone shown. */
  const zoneText = () => (showUtc ? "UTC" : `local time (${tzLabel()})`);
  /** A timestamp in both zones, the one shown first (tooltips). */
  const bothZones = (d) => (showUtc ? `${localStamp(d, true)} (UTC)\n${localStamp(d, false)} (local, ${tzLabel()})` : `${localStamp(d, false)} (local, ${tzLabel()})\n${d.toISOString()} (UTC)`);
  function setShowUtc(on) {
    showUtc = on;
    store.set("utc", on);
    // tooltips are set once per cell: drop them so they are rebuilt in the new zone
    document.querySelectorAll("#grid td[title]").forEach((td) => td.removeAttribute("title"));
    if (S.view !== "table" || !T()) return;
    // a day in the filter is another one now
    if (S.filter.filters.length && !hasPending()) load({ keep: true }); else render();
  }
  /** A boolean cell's value is true: a real true or 1, or text the server reads as true (TRUE, yes, on…, staged by a paste or import). */
  const isTrue = (v) => v === true || v === 1 || (typeof v === "string" && /^\s*(true|t|1|yes|y|on)\s*$/i.test(v));
  /*
   * Columns the entity marks `select: false` (password hashes, tokens) show dots, so they aren't
   * on screen by accident. The eye in the header shows them, until the page is reloaded.
   */
  const MASK = "••••••";
  const revealed = new Set();
  const maskKey = (c) => `${S.table}.${c.name}`;
  const masked = (c, v) => !!c?.isMasked && v !== null && v !== undefined && !revealed.has(maskKey(c));
  /** How many rows a statement gave. Of very many, the server sends the first ones only. */
  const rowsOf = (r) => (r.truncated ? `the first ${r.rows.length.toLocaleString()} of ${r.rowCount.toLocaleString()} rows` : plural(r.rows.length, "row"));
  /** `text`, or dots when the value is masked: for menus, dialogs and lists that name a value. */
  const maskedText = (c, v, text) => (masked(c, v) ? MASK : text);
  function toggleReveal(c) {
    const k = maskKey(c);
    if (!revealed.delete(k)) revealed.add(k);
    renderGrid();
  }
  function revealButton(c) {
    if (!c.isMasked) return null;
    const on = revealed.has(maskKey(c));
    const label = `${on ? "Hide" : "Show"} the values of ${c.name}`;
    return el("button", { class: on ? "on" : "", title: on ? label : `${label} (select: false in the entity)`, "aria-label": label, "aria-pressed": String(on), "data-act": "reveal", onclick: (e) => { e.stopPropagation(); toggleReveal(c); } }, ico("eye"));
  }
  const maskNote = () => el("span", { class: "null", title: "Hidden: select: false in the entity", "aria-label": "hidden value", role: "img", text: MASK });
  /** The start of a long text. A cell shows one line: some megabytes in each would keep the browser busy for seconds. */
  const clip = (text, max = 1000) => (text.length > max ? text.slice(0, max) + "…" : text);
  /** The size of the binary data that base64 text stands for. */
  const binarySize = (b64) => (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  function format(c, v, max) {
    if (v === null || v === undefined) return el("span", { class: "null", text: "NULL" });
    const d = asDate(c, v);
    if (d) return el("span", {}, highlight(localStamp(d)));
    if (isLarge(v)) return el("span", { class: "null", text: largeText(v) });
    if (isBinary(v)) {
      const size = binarySize(v.$binary);
      return size && size <= 32 && !v.subType ? el("span", {}, highlight(binaryText(v))) : el("span", { class: "null", text: `<binary ${plural(size, "byte")}>` });
    }
    if ((c && c.group === "boolean") || typeof v === "boolean") return String(isTrue(v));
    const text = typeof v === "object" ? JSON.stringify(v) : String(v);
    return el("span", {}, highlight(clip(text, max)));
  }
  /*
   * In a JSON column, a string is JSON text everywhere in this file, as typed in the editor or found in a
   * CSV file. A stored JSON string ("abc") arrives as its content (abc), so it is written out again here:
   * otherwise it couldn't be told from the text of a number or an object, and couldn't be saved back.
   */
  const holdsJson = (c) => c.group === "json" && c.type !== "hstore" && c.dbType !== "hstore";
  function jsonAsText(t, rows) {
    const cols = new Set(t ? t.columns.filter(holdsJson).map((c) => c.name) : []);
    const joined = Object.keys(rows[0] || {}).filter((k) => k.includes(".") && !cols.has(k));
    for (const row of rows) {
      for (const k of [...cols, ...joined]) {
        if (isSentJson(row[k])) row[k] = row[k].$json;
        else if (cols.has(k) && typeof row[k] === "string") row[k] = JSON.stringify(row[k]);
      }
    }
    return rows;
  }
  /*
   * JSON with numbers that JavaScript would round, such as 64-bit ids, comes and goes as its text:
   * {"$json": "<text>"}. Where it has to be parsed here, those numbers are strings marked with \u0001.
   */
  const isSentJson = (v) => !!v && typeof v === "object" && typeof v.$json === "string" && Object.keys(v).length === 1;
  const trimZeros = (s) => { let end = s.length; while (end && s[end - 1] === "0") end--; return s.slice(0, end); };
  const sameNumber = (s) => {
    const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(s);
    if (!m) return s;
    const digits = (m[2] + (m[3] || "")).replace(/^0+/, ""), kept = trimZeros(digits);
    return kept ? `${m[1]}${kept}e${Number(m[4] || 0) - (m[3] || "").length + digits.length - kept.length}` : "0";
  };
  const parseExact = (text) => JSON.parse(!/\d[\d.]{15}|\d[eE][-+]?\d{3}/.test(text) ? text
    : text.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g, (m) => (m[0] === '"' || sameNumber(m) === sameNumber(String(Number(m))) ? m : `"\\u0001${m}"`)));
  const stringifyExact = (v, indent) => JSON.stringify(v, null, indent).replace(/"\\u0001(-?\d[\d.eE+-]*)"/g, "$1");
  /** Like jsonValue, for what stringifyExact writes out again. */
  const exactValue = (v) => { const text = isSentJson(v) ? v.$json : v; if (typeof text !== "string") return v; try { return parseExact(text); } catch { return v; } };
  /** The value some JSON text stands for; other values, and text that isn't JSON, unchanged. */
  const jsonValue = (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };
  /*
   * In CSV and TSV text a bare empty cell is NULL. Empty text, and text that reads NULL, are quoted, so
   * that they come back as what they are. Spreadsheets show them the same either way.
   */
  const quoteCell = (s) => `"${s.replace(/"/g, '""')}"`;
  const needsQuotes = (v) => v === "" || v === "NULL";
  const tsvEscape = (s) => (/[\t\r\n"]/.test(s) ? quoteCell(s) : s);
  const tsvCell = (v, text = cellText(v)) => (needsQuotes(v) ? quoteCell(v) : tsvEscape(text));
  /** One value as spreadsheet text: NULL is empty, objects are JSON. */
  const cellText = (v) => (v === null || v === undefined ? "" : isLarge(v) ? largeText(v) : isBinary(v) ? binaryText(v) : typeof v === "object" ? JSON.stringify(v) : String(v));
  const csvEscape = (s) => (/[",\r\n]/.test(s) ? quoteCell(s) : s);
  /**
   * Spreadsheets run a cell that starts with = + - @ (or a tab / carriage return) as a formula,
   * which can leak data (CSV injection). In downloaded files such text gets a leading '
   * (shown as-is by Excel and Sheets), which an import takes off again: so text that has one already
   * gets another. Numbers, including negative ones, are left alone.
   */
  const NUMBER_TEXT = /^[-+]?(\d+(?:\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
  const formulaSafe = (v) => {
    const s = cellText(v);
    return typeof v === "string" && /^'*[=+\-@\t\r]/.test(s) && !NUMBER_TEXT.test(s) ? "'" + s : s;
  };
  const withoutFormulaMark = (s) => (/^'+[=+\-@\t\r]/.test(s) ? s.slice(1) : s);
  /** CSV text. `forFile` neutralises formulas; clipboard copies keep values exact so they paste back unchanged. */
  const toCsv = (cols, objs, forFile = false) =>
    [cols.map(csvEscape).join(","), ...objs.map((o) => cols.map((c) => (needsQuotes(o[c]) ? quoteCell(o[c]) : csvEscape(forFile ? formulaSafe(o[c]) : cellText(o[c])))).join(","))].join("\n");
  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const parseTsv = (text) => parseDelimited(text, "\t");
  /** The columns of a parsed row that were in quotes (see quoteCell). */
  const quotedCells = new WeakMap();
  const wasQuoted = (row, i) => !!quotedCells.get(row)?.has(i);
  /** RFC 4180-style parser: quoted cells may hold the separator, newlines and doubled quotes. */
  function parseDelimited(text, sep) {
    const rows = [];
    let row = [], cell = "", q = false;
    const quoted = () => { if (!quotedCells.has(row)) quotedCells.set(row, new Set()); quotedCells.get(row).add(row.length); };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') q = false;
        else cell += ch;
      } else if (ch === '"' && cell === "" && !wasQuoted(row, row.length)) { q = true; quoted(); }
      else if (ch === sep) { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += ch;
    }
    if (cell !== "" || row.length || wasQuoted(row, 0)) { row.push(cell); rows.push(row); }
    return rows;
  }

  /* ================================================================ */
  /* sidebar                                                          */
  /* ================================================================ */
  function renderSchemas() {
    const schemas = [...new Set(S.meta.tables.map(schemaOf))].sort();
    if (!S.schema || !schemas.includes(S.schema)) S.schema = schemas.includes(defaultSchemaName()) ? defaultSchemaName() : schemas[0];
    const btn = $("#schema");
    $("#schema-cur").textContent = S.schema || "";
    btn.disabled = schemas.length < 2;
    btn.title = schemas.length < 2 ? "This database has one schema" : "Switch schema";
    btn.setAttribute("aria-label", `Schema: ${S.schema || "none"}`);
  }
  function setSchema(s) {
    if (s === S.schema) return;
    S.schema = s;
    renderSchemas();
    renderSidebar();
    if (S.view === "visualizer") { vz.fitted = false; vz.sel = null; renderErd(); }
  }
  /**
   * A styled replacement for a <select>'s list (the browser draws that one and it cannot be styled):
   * the app's menu under `btn`, one option per item, the current one checked. Arrow keys, Home/End
   * move, Enter picks, Esc/Tab close; a second click on `btn` closes it.
   * items: [{ value, label, icon?, badge?, badgeTitle? }]
   */
  function openPicker(btn, { title, items, current, onPick, minWidth = 0 }) {
    if (btn.getAttribute("aria-expanded") === "true") { closeFloating(); btn.focus(); return; }
    closeFloating();
    const pick = (v) => { closeFloating(); btn.focus(); if (v !== current) onPick(v); };
    const options = items.map((it) => el("button", {
      class: "m-item" + (it.value === current ? " cur" : ""), role: "option", "aria-selected": String(it.value === current),
      onclick: () => pick(it.value),
    },
    it.icon ? ico(it.icon) : null,
    el("span", { text: it.label }),
    it.badge !== undefined ? el("span", { class: "count", text: String(it.badge), title: it.badgeTitle || null }) : null,
    it.value === current ? ico("check", "m-cur-ico") : null));
    const list = el("div", { class: "m-items picker", role: "listbox", "aria-label": title }, el("div", { class: "m-group", text: title }), options);
    list.addEventListener("keydown", (e) => {
      const all = [...list.querySelectorAll(".m-item")];
      const i = all.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length].focus(); }
      else if (e.key === "Home" || e.key === "End") { e.preventDefault(); all[e.key === "Home" ? 0 : all.length - 1].focus(); }
      else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeFloating(); btn.focus(); }
    });
    $("#menu").replaceChildren(list);
    floatingOnClose = null;
    btn.setAttribute("aria-expanded", "true");
    place($("#menu"), btn, { width: Math.max(btn.offsetWidth, minWidth) });
    ($("#menu .m-item.cur") || $("#menu .m-item"))?.focus();
  }
  /** Lets Up/Down on a picker button open its list, as on a <select>. */
  function pickerKeys(btn, open) {
    btn.addEventListener("keydown", (e) => { if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !btn.disabled) { e.preventDefault(); open(); } });
  }
  function openSchemaMenu() {
    const counts = new Map();
    for (const t of S.meta.tables) counts.set(schemaOf(t), (counts.get(schemaOf(t)) || 0) + 1);
    openPicker($("#schema"), {
      title: "Schemas",
      current: S.schema,
      items: [...counts.keys()].sort().map((s) => ({ value: s, label: s, icon: "db", badge: counts.get(s), badgeTitle: plural(counts.get(s), "table") })),
      onPick: setSchema,
    });
  }
  const PAGE_SIZES = [10, 25, 50, 100, 250, 500];
  function setPageSize(n) {
    if (!confirmDiscard()) return;
    S.size = n;
    store.set("page-size", n);
    S.page = 0;
    resetPending();
    writeHash();
    load({ keepCount: true });
  }
  function openPageSizeMenu() {
    openPicker($("#pg-size"), {
      title: "Rows per page",
      current: S.size,
      minWidth: 180,
      items: PAGE_SIZES.map((n) => ({ value: n, label: `${n} rows` })),
      onPick: setPageSize,
    });
  }
  /** Tables pinned to the top of the sidebar, per database (the same table name means different things elsewhere). */
  const pinsKey = () => tablesKey("pinned-tables");
  const pinnedTables = () => new Set(store.get(pinsKey(), oldGet("pinned-tables", [])));
  function togglePinTable(id) {
    const pins = pinnedTables();
    if (pins.has(id)) pins.delete(id); else pins.add(id);
    store.set(pinsKey(), [...pins]);
    renderSidebar();
    $(`#tables .t-pin[data-id="${CSS.escape(id)}"]`)?.focus();
  }
  function renderSidebar() {
    $("#more-btn").classList.toggle("active", S.view !== "table");
    const q = $("#tables-search").value.trim().toLowerCase();
    const pins = pinnedTables();
    const list = S.meta.tables
      .filter((t) => schemaOf(t) === S.schema)
      .filter((t) => !q || t.tableName.toLowerCase().includes(q) || t.id.toLowerCase().includes(q))
      .sort((a, b) => Number(pins.has(b.id)) - Number(pins.has(a.id)) || a.tableName.localeCompare(b.tableName) || a.id.localeCompare(b.id));
    const item = (t) => {
      const pinned = pins.has(t.id);
      return el("div", { class: "t-row" + (pinned ? " pinned" : "") },
        el("a", {
          href: "#", class: S.view === "table" && t.id === S.table ? "active" : "",
          "aria-current": S.view === "table" && t.id === S.table ? "page" : null,
          "data-id": t.id,
          title: `${t.id} (${t.kind}${t.readOnly ? ", read-only" : ""})${t.comment ? `\n\n${t.comment}` : ""}`,
          onclick: (e) => { e.preventDefault(); openTable(t.id); },
        }, el("span", { class: "t-name", text: titleOf(t) }), rowBadge(t)),
        el("button", {
          type: "button", class: "t-pin", "data-id": t.id, "aria-pressed": String(pinned),
          "aria-label": `${pinned ? "Unpin" : "Pin"} ${titleOf(t)}`, title: pinned ? "Unpin from the top" : "Pin to the top",
          onclick: () => togglePinTable(t.id),
        }, ico("pin")));
    };
    const rows = list.map(item);
    // a line between the pinned tables and the rest
    const split = list.findIndex((t) => !pins.has(t.id));
    if (split > 0) rows.splice(split, 0, el("div", { class: "t-split", role: "separator" }));
    const nav = $("#tables");
    // the links are rebuilt: a keyboard user on one stays on the list instead of being dropped on the page
    const held = nav.contains(document.activeElement) && !isNarrow() ? [...nav.querySelectorAll("a")].indexOf(document.activeElement) : -1;
    nav.replaceChildren(...(rows.length ? rows : [el("div", { class: "none", text: "No matching tables" })]));
    if (held >= 0) (nav.querySelector("a.active") || nav.querySelectorAll("a")[held] || nav.querySelector("a"))?.focus({ preventScroll: true });
  }
  /* ---------- row counts in the sidebar ---------- */
  // catalog estimates ({ rows: {entity: n}, exact }, exact on SQLite), refreshed after writes,
  // and exact totals from unfiltered pages, which win over the estimates
  let rowSizes = null;
  const countedRows = new Map();
  const compact = (n) => (n < 1000 ? String(n) : n < 1e6 ? (n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "") + "k" : (n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "") + "M");
  function rowBadge(t) {
    const counted = countedRows.get(t.id);
    const n = counted ?? rowSizes?.rows[t.id];
    if (n === undefined) return null;
    const exact = counted !== undefined || rowSizes.exact;
    const many = `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;
    return el("span", { class: "t-rows", text: (exact ? "" : "~") + compact(n), title: exact ? many : `About ${many} (the database's estimate)` });
  }
  async function loadRowSizes() {
    try {
      rowSizes = await call("row-estimates");
      renderSidebar();
    } catch {
      // the badges are a nicety: leave them out
    }
  }
  /** After a write the counts move: estimate again, and forget the exact totals (except the open table's, reloaded). */
  const refreshRowSizes = debounce(() => { for (const id of [...countedRows.keys()]) if (id !== S.table) countedRows.delete(id); loadRowSizes(); }, 800);
  /** An unfiltered page knows the exact total: show it in place of the estimate. */
  function noteExactRows(id, n) {
    if (countedRows.get(id) === n) return;
    countedRows.set(id, n);
    renderSidebar();
  }
  /** A link to a table's first page, for a new tab. */
  const tableHref = (t) => "#" + new URLSearchParams({ schema: schemaOf(t), ...tableParams(t), view: "table" }).toString();
  /** The statement that lists a table's first rows, in the database's language. */
  function selectStatement(t) {
    if (isMongo()) return `db.getCollection(${JSON.stringify(t.tableName)}).find({}).limit(100)`;
    const d = S.meta.driver;
    // quoted always: "user" and "order" are words of SQL, and on PostgreSQL `FROM user` even runs and gives the login's name
    const other = t.database && /mysql|mariadb|mssql/.test(d) ? quoteIdent(t.database, true) + "." : "";
    const schema = /postgres|cockroach|mssql|oracle/.test(d) && t.schema ? quoteIdent(t.schema, true) + "." : other && d === "mssql" ? "." : "";
    const name = other + schema + quoteIdent(t.tableName, true);
    if (d === "mssql") return `SELECT TOP 100 *\nFROM ${name};`;
    if (d === "oracle") return `SELECT *\nFROM ${name}\nFETCH FIRST 100 ROWS ONLY;`;
    return `SELECT *\nFROM ${name}\nLIMIT 100;`;
  }
  /** Right-click (or the context-menu key) on a table in the sidebar. */
  function openTableMenu(t, anchor) {
    const item = (icon, label, act, fn) => el("button", { class: "m-item", role: "menuitem", "data-act": act, onclick: () => { closeFloating(); fn(); } }, ico(icon), label);
    const items = [
      el("div", { class: "m-group", text: titleOf(t) }),
      item("grid", "Open", "open", () => openTable(t.id)),
      item("open", "Open in new tab", "new-tab", () => window.open(location.pathname + location.search + tableHref(t), "_blank", "noopener")),
      S.caps.sqlEditor ? item("code", isMongo() ? "Query in the shell" : "Query in SQL", "sql", () => openSqlWith(selectStatement(t))) : null,
      item("diagram", "Show in Visualizer", "viz", () => {
        setView("visualizer");
        // after the diagram's first layout (and its initial fit) has run
        requestAnimationFrame(() => requestAnimationFrame(() => selectErd(t.id, true)));
      }),
      el("div", { class: "m-sep" }),
      item("copy", "Copy name", "copy-name", () => copyText(t.tableName).then(() => toast(`Copied “${t.tableName}”`), () => toast("Clipboard is not available here", true))),
    ];
    const list = el("div", { class: "m-items", role: "menu", "aria-label": `Table ${titleOf(t)}` }, items);
    list.addEventListener("keydown", (e) => {
      const all = [...list.querySelectorAll(".m-item")];
      const i = all.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length].focus(); }
      else if (e.key === "Home" || e.key === "End") { e.preventDefault(); all[e.key === "Home" ? 0 : all.length - 1].focus(); }
      else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeFloating(); anchor.focus(); }
    });
    $("#menu").replaceChildren(list);
    floatingOnClose = null;
    place($("#menu"), anchor, { width: 230 });
    list.querySelector(".m-item").focus();
  }
  const isNarrow = () => window.matchMedia("(max-width: 760px)").matches;
  const closeDrawer = () => $("#app").classList.remove("drawer-open");
  function toggleSidebar() {
    // phones: the sidebar is a slide-over drawer
    if (isNarrow()) {
      const open = $("#app").classList.toggle("drawer-open");
      if (open) ($("#tables a.active") || $("#tables a") || $("#side-close")).focus();
      return;
    }
    $("#app").classList.toggle("collapsed");
    store.set("collapsed", $("#app").classList.contains("collapsed"));
    if (S.view === "visualizer") requestAnimationFrame(drawLines);
    if (S.view === "table" && T()) requestAnimationFrame(renderGrid);
  }
  function wireSidebarResize() {
    const app = $("#app");
    const w = store.get("side-w", 0);
    if (w) app.style.setProperty("--side-w", w + "px");
    $("#sidebar-resizer").addEventListener("mousedown", (e) => {
      e.preventDefault();
      let nw = 0;
      const move = (ev) => { nw = Math.min(420, Math.max(160, ev.clientX)); app.style.setProperty("--side-w", nw + "px"); };
      // saved once on release: localStorage writes are synchronous
      const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); if (nw) store.set("side-w", nw); };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  }

  /* ================================================================ */
  /* views                                                            */
  /* ================================================================ */
  function setView(view) {
    if (view === S.view && view !== "table") return closeDrawer();
    if (S.view === "table" && view !== "table" && hasPending() && !confirm("You have unsaved edits. Leave them pending?")) return;
    if (!leaveObjects()) return;
    S.view = view;
    closeDrawer();
    writeHash(true);
    showView();
  }
  /** Before another view opens: false if the person keeps their unsaved statement. */
  function leaveObjects() {
    if (S.view !== "objects") return true;
    if (!confirmLeaveObject()) return false;
    O.form = null;
    closeObjectEditor();
    return true;
  }
  /** Resolves once the rows are there, for the table view. */
  async function showView() {
    for (const v of VIEWS) $("#view-" + v).classList.toggle("hidden", v !== S.view);
    closeFloating();
    clearErrors();
    stopInsightsPolling();
    renderSidebar();
    syncRowPanel();
    if (S.view === "table") { if (T()) { renderFilterBar(); return load(); } renderEmptyTable(); }
    if (S.view === "visualizer") enterVisualizer();
    if (S.view === "console") renderConsole();
    if (S.view === "sql") enterSql();
    if (S.view === "queries") enterInsights();
    if (S.view === "objects") enterObjects();
  }
  function renderEmptyTable() {
    $("#grid").replaceChildren();
    $("#empty").classList.remove("hidden", "error");
    $("#empty").textContent = S.meta.tables.length ? "Select a table" : "This DataSource has no entities.";
  }

  /* ================================================================ */
  /* TABLE VIEW                                                       */
  /* ================================================================ */
  function openTable(id, opts = {}) {
    if (S.view === "table" && !confirmDiscard()) return;
    if (!leaveObjects()) return;
    S.view = "table";
    S.table = id;
    S.schema = schemaOf(T());
    S.loadError = null;
    closeDrawer();
    clearErrors();
    S.page = 0;
    S.sort = [];
    S.search = opts.search || "";
    S.filter = opts.filter || emptyGroup();
    resetPending();
    pillsFromFilter();
    syncSearchUi();
    writeHash(true);
    for (const v of VIEWS) $("#view-" + v).classList.toggle("hidden", v !== "table");
    stopInsightsPolling();
    closeFloating();
    syncRowPanel();
    renderSchemas();
    renderSidebar();
    renderFilterBar();
    $("#grid-wrap").scrollTo(0, 0);
    load();
  }
  /* ---------- undo / redo of unsaved changes ---------- */
  // Snapshots of the staged state (edited cells and draft rows), one per user action: a paste
  // that sets 50 cells is one step. Saving, discarding or loading other rows clears them.
  const undoStack = [];
  const redoStack = [];
  let checkpointTaken = false;
  const snapshot = () => ({ edits: new Map([...S.edits].map(([k, v]) => [k, { ...v }])), newRows: S.newRows.map((r) => ({ ...r })) });
  /** Call before changing staged state; later calls in the same task are part of the same step. */
  function checkpoint() {
    if (checkpointTaken) return;
    checkpointTaken = true;
    queueMicrotask(() => (checkpointTaken = false));
    undoStack.push(snapshot());
    if (undoStack.length > 100) undoStack.shift();
    redoStack.length = 0;
  }
  function restoreStaged(to, from) {
    // skip steps that changed nothing (an editor closed with its value unchanged)
    const key = (x) => JSON.stringify([[...x.edits], x.newRows], (_, v) => (typeof v === "bigint" ? String(v) : v));
    const now = snapshot();
    while (from.length && key(from[from.length - 1]) === key(now)) from.pop();
    if (!from.length) return false;
    to.push(now);
    const s = from.pop();
    S.edits = s.edits;
    S.newRows = s.newRows;
    if (S.focus && S.focus.r >= rowCount()) S.focus = null;
    S.anchor = null;
    render();
    return true;
  }
  const undoStaged = () => !waitForSave() && restoreStaged(redoStack, undoStack) && toast(undoStack.length ? `Undid the last change (${plural(undoStack.length, "more step")} to undo)` : "Undid the last change");
  const redoStaged = () => !waitForSave() && restoreStaged(undoStack, redoStack) && toast("Redid the change");
  let resets = 0;
  function resetPending() {
    resets++;
    undoStack.length = 0;
    redoStack.length = 0;
    S.edits.clear();
    S.newRows = [];
    S.selected.clear();
    S.focus = null;
    S.anchor = null;
  }
  /* ---------- edits belong to a row, not to its place ---------- */
  const placeKey = (row) => JSON.stringify(T().primaryKeys.map((k) => row[k] ?? null));
  /** Draft rows that a save has turned into rows of the table. */
  const savedDrafts = new WeakMap();
  /** The place of a row that may have moved, or is no longer on the page: then it joins the page's end. */
  function placeOf(row) {
    const i = S.rows.indexOf(row);
    if (i >= 0 || !T().primaryKeys.length) return i;
    const key = placeKey(row), at = S.rows.findIndex((r) => placeKey(r) === key);
    return at >= 0 ? at : S.rows.push(row) - 1;
  }
  /** Take in the rows of a load. What was edited or selected while it was under way stays with its row. */
  function showRows(rows) {
    const old = S.rows, { edits, selected } = S;
    const same = S.rowsOf === S.table && T().primaryKeys.length > 0;
    S.rows = rows;
    S.rowsOf = S.table;
    if (!edits.size && !selected.size) return;
    S.edits = new Map();
    S.selected = new Set();
    undoStack.length = redoStack.length = 0;
    if (!same) return;
    const keys = new Map(rows.map((r, i) => [placeKey(r), i]));
    for (const ri of selected) if (old[ri] && keys.has(placeKey(old[ri]))) S.selected.add(keys.get(placeKey(old[ri])));
    for (const [ri, e] of edits) if (old[ri]) S.edits.set(placeOf(old[ri]), e);
  }
  function syncSearchUi() {
    const open = !!S.search;
    $("#search-field").classList.toggle("hidden", !open);
    $("#search-btn").classList.toggle("hidden", open);
    $("#search").value = S.search;
  }

  /**
   * Fetch the current page. Counting the matching rows usually costs far more than the page
   * itself (a COUNT(*) over the whole table), so moving between pages, resizing the page,
   * scrolling for more and re-sorting (`keepCount`) reuse the total counted for the same
   * table, filter and search. Every other load (refresh, edits, a new filter) counts again.
   * `keep`: with infinite scroll, load as many rows as there are now ("more": and the next page),
   * so that you stay where you are.
   */
  async function load({ append = false, keepCount = false, keep = false, waitForCount = false } = {}) {
    const t = T();
    if (!t) return renderEmptyTable();
    if (!append) relCounts.clear(); // rows may have been added or removed since
    const id = ++S.reqId;
    S.loading?.abort(); // the rows it asked for won't be shown: the server can drop that query
    const { signal } = (S.loading = new AbortController());
    const countKey = JSON.stringify([S.table, S.filter, S.search, showsDeleted()]);
    if (S.counting && (S.counting.key !== countKey || S.counting.failed || !(append || keepCount))) stopCounting();
    const reuseCount = (append || keepCount) && (S.countKey === countKey || !!S.counting);
    let appendFrom = -1;
    const page = append ? Math.floor(S.rows.length / S.size) : S.infinite ? 0 : S.page;
    // the next page starts with the last row there is, to see that nothing moved in between
    const last = append && t.primaryKeys.length ? S.rows[S.rows.length - 1] : null;
    let moved = false, ended = false, miscounted = false;
    const PAGE_MAX = 1000; // the server's
    const want = keep && !append && S.infinite && t.primaryKeys.length ? Math.max(S.rows.length, S.size) + (keep === "more" ? S.size : 0) : 0;
    if (want) S.loadingMore = true;
    $("#refresh-btn").disabled = true;
    if (!append && S.rowsOf !== S.table) {
      // another table's rows: deleting or editing one of them now would reach this table's row with that key
      S.rows = [];
      S.rowsOf = S.table;
      S.total = 0;
      S.loadError = null;
      S.loadingRows = true;
      render();
    }
    try {
      const query = {
        table: S.table, pageIndex: page, pageSize: last ? S.size + 1 : Math.min(PAGE_MAX, want || S.size), offset: last ? S.rows.length - 1 : undefined,
        sortOrder: S.sort, filter: S.filter, search: S.search || undefined,
        joins: joinKeys().length ? joinKeys() : undefined,
        withDeleted: showsDeleted() || undefined,
        count: reuseCount ? false : undefined,
        countWithin: S.caps.lateCount && !reuseCount && !waitForCount ? 800 : undefined,
        largeOver: largeOver(T()),
      };
      const r = await call("query", query, { signal });
      for (let full = r.rows.length === PAGE_MAX; full && r.rows.length < want && id === S.reqId; ) {
        const more = (await call("query", { ...query, offset: r.rows.length, count: false }, { signal })).rows;
        const have = new Set(r.rows.map(placeKey));
        r.rows.push(...more.filter((row) => !have.has(placeKey(row))));
        full = more.length === PAGE_MAX;
      }
      if (id !== S.reqId) return;
      if (append) appendFrom = rowCount();
      if (S.damagedLink) {
        // said out loud, once the rows are there: they are not the ones the link was made for
        S.damagedLink = false;
        toast("The filter in this link is damaged, so it was left out: every row is shown", true);
      }
      if (last) {
        const at = r.rows.findIndex((row) => placeKey(row) === placeKey(last));
        moved = at < 0;
        ended = !moved && r.rows.length <= S.size;
        r.rows = moved ? [] : r.rows.slice(at + 1);
      }
      jsonAsText(T(), r.rows);
      if (append) S.rows = S.rows.concat(r.rows);
      else showRows(r.rows);
      if (r.filteredRowCount >= 0) {
        S.total = r.filteredRowCount;
        S.countKey = countKey;
        if (!S.search && !S.filter.filters.length) noteExactRows(S.table, S.total);
      }
      if (r.counting) countLater(countKey, query);
      if (S.counting) {
        // until then there is a next page if this one is full
        const upTo = (S.infinite ? 0 : S.page * S.size) + S.rows.length;
        const more = append ? !ended : r.rows.length >= query.pageSize;
        if (more) S.total = upTo + 1;
        else if (!S.rows.length && upTo) return load({ waitForCount: true }); // past the end, which only the count tells
        else endCounting(countKey, upTo);
      }
      if (ended) S.total = S.rows.length; // whatever was counted before
      miscounted = reuseCount && !S.counting && (S.infinite ? 0 : S.page * S.size) + S.rows.length > S.total;
      if (S.loadError) { S.loadError = null; renderFilterBar(); }
      if (!S.infinite && S.page > 0 && !r.rows.length && S.total > 0) {
        S.page = Math.max(0, Math.ceil(S.total / S.size) - 1);
        writeHash();
        return load(); // the total may be stale: count again
      }
    } catch (e) {
      if (id !== S.reqId) return;
      S.countKey = null;
      stopCounting();
      if (append) toast(e.message, true);
      else {
        // shown in place of the rows, so a failed query never reads as "no rows"
        S.rows = []; S.total = 0; S.loadError = e.message;
        renderFilterBar();
      }
    } finally {
      if (id === S.reqId) { $("#refresh-btn").disabled = false; S.loadingMore = false; S.loadingRows = false; }
    }
    if (moved) return load({ keep: "more" }); // rows were added or removed above: these would be the wrong ones
    if (miscounted) return load({ keep: true }); // the table has grown since: "25 of 4 rows", and no more to scroll to
    if (S.focus && S.focus.r >= rowCount()) S.focus = null;
    if (appendFrom >= 0) { renderToolbar(); appendGridRows(appendFrom); renderPager(); }
    else render();
    if (S.openRow) {
      S.openRow = false;
      if (S.rows.length) {
        S.focus = { r: S.newRows.length, c: 0 };
        S.anchor = null;
        paintFocus();
        if (!(panelShown() && panel.mode === "row")) togglePanelMode("row");
      } else toast("The linked row no longer exists, or the filter no longer matches it", true);
    }
  }

  /* ---------- auto-refresh ---------- */
  // Seconds between reloads of the rows; 0 is off. Not saved: Studio never starts out refreshing by itself.
  let autoRefreshSec = 0;
  let autoRefreshTimer = null;
  const AUTO_REFRESH = [[0, "Off"], [5, "Every 5 seconds"], [10, "Every 10 seconds"], [30, "Every 30 seconds"], [60, "Every minute"]];
  /** Why a reload would get in the way now, or null. Skipped ticks just wait for the next one. */
  function autoRefreshBlocked() {
    if (document.hidden) return "tab hidden";
    if (S.view !== "table" || !T()) return "not on a table";
    if (hasPending() || saving) return "unsaved edits";
    if (floatingAnchor) return "an editor or menu is open";
    if (S.selected.size) return "rows selected";
    if (S.infinite && S.rows.length > S.size) return "more rows loaded than one page"; // a reload would drop them
    if (S.loadingMore) return "loading";
    return null;
  }
  function scheduleAutoRefresh() {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = autoRefreshSec ? setTimeout(async () => {
      if (!autoRefreshBlocked()) await load().catch(() => undefined);
      scheduleAutoRefresh();
    }, autoRefreshSec * 1000) : null;
  }
  function setAutoRefresh(sec) {
    autoRefreshSec = sec;
    const btn = $("#auto-refresh-btn");
    btn.classList.toggle("on", sec > 0);
    $("#auto-refresh-label").textContent = sec ? (sec < 60 ? `${sec} s` : `${sec / 60} min`) : "Auto";
    btn.setAttribute("aria-label", sec ? `Auto-refresh: every ${$("#auto-refresh-label").textContent}` : "Auto-refresh: off");
    scheduleAutoRefresh();
  }
  function openAutoRefreshMenu() {
    openPicker($("#auto-refresh-btn"), {
      title: "Refresh the rows",
      items: AUTO_REFRESH.map(([value, label]) => ({ value, label })),
      current: autoRefreshSec,
      onPick: setAutoRefresh,
      minWidth: 220,
    });
  }

  function render() {
    renderToolbar();
    renderGrid();
    renderPager();
  }
  function renderToolbar() {
    const ro = isReadOnly();
    $("#insert-wrap").classList.toggle("hidden", ro);
    const n = pendingRows();
    $("#save-btn").classList.toggle("hidden", !n);
    $("#discard-btn").classList.toggle("hidden", !n);
    $("#review-btn").classList.toggle("hidden", !n);
    $("#save-btn").textContent = `Save ${plural(n, "row")}`;
    updateTitle();
    const s = S.selected.size;
    $("#copy-wrap").classList.toggle("hidden", !s);
    $("#delete-btn").classList.toggle("hidden", !s || ro);
    $("#delete-btn").textContent = `Delete ${plural(s, "row")}`;
    $("#bulk-edit-btn").classList.toggle("hidden", !s || ro);
    $("#bulk-edit-btn").textContent = `Edit ${plural(s, "row")}`;
    $("#duplicate-btn").classList.toggle("hidden", !s || ro);
    $("#compare-btn").classList.toggle("hidden", s !== 2);
    $("#duplicate-btn").textContent = `Duplicate ${plural(s, "row")}`;
    const view = activeView();
    $("#views-label").textContent = view ? view.name : "Views";
    $("#views-btn").classList.toggle("active", !!view);
    $("#columns-btn").classList.toggle("active", hiddenKeys().length > 0);
    renderToolbarFilterState();
    $("#table-title").textContent = titleOf(T());
    $("#import-btn").classList.toggle("hidden", ro);
    $("#table-note").textContent = T().readOnly ? (T().kind === "view" ? "read-only view" : "read-only (no primary key)") : S.meta.readOnly ? "read-only" : "";
  }
  /** Ask for the count that a page of rows didn't wait for. It goes on while other pages of the same rows are looked at. */
  function countLater(key, query) {
    const ctl = new AbortController();
    S.counting = { key, abort: () => ctl.abort() };
    call("query", { ...query, pageIndex: 0, offset: undefined, joins: undefined, sortOrder: [], countWithin: undefined, rows: false }, { signal: ctl.signal }).then(
      (r) => { if (!ctl.signal.aborted) { endCounting(key, r.filteredRowCount); shownCount(); } },
      () => { if (!ctl.signal.aborted) { S.counting = { key, abort() {}, failed: true }; shownCount(); } },
    );
  }
  function stopCounting() {
    S.counting?.abort();
    S.counting = null;
  }
  function endCounting(key, total) {
    stopCounting();
    S.total = total;
    S.countKey = key;
    if (!S.search && !S.filter.filters.length) noteExactRows(S.table, total);
  }
  /** The count came after the rows: write it where they are told. */
  function shownCount() {
    if (S.view !== "table") return;
    renderPager();
    $("#grid").setAttribute("aria-rowcount", String(S.counting ? -1 : S.total + S.newRows.length + 1));
  }
  function renderPager() {
    const pages = Math.max(1, Math.ceil(S.total / S.size));
    $("#pg-input").value = String(S.infinite ? 1 : S.page + 1);
    $("#pg-total").textContent = S.infinite ? "1" : S.counting ? "…" : pages.toLocaleString();
    const inf = S.infinite;
    $("#pg-first").disabled = inf || S.page <= 0;
    $("#pg-prev").disabled = inf || S.page <= 0;
    $("#pg-next").disabled = inf || S.page >= pages - 1;
    $("#pg-last").disabled = inf || S.page >= pages - 1 || !!S.counting;
    $("#pg-input").disabled = inf;
    $("#pg-size-label").replaceChildren(String(S.size), el("span", { class: "pg-size-words", text: " rows per page" }));
    $("#infinite").checked = inf;
    const shown = S.rows.length;
    syncDeletedButton();
    if (S.counting && shown) {
      const first = inf ? 1 : S.page * S.size + 1;
      $("#row-count").textContent = `${inf ? shown.toLocaleString() : `${first.toLocaleString()}–${(first + shown - 1).toLocaleString()}`} of ${S.counting.failed ? "many" : "…"} rows`;
      $("#row-count").title = S.counting.failed ? "They couldn't be counted" : "The database is still counting the rows";
      return;
    }
    $("#row-count").title = "";
    $("#row-count").textContent = S.total === 1 && shown === 1 ? "1 row" : S.total ? (inf ? `${shown.toLocaleString()} of ${S.total.toLocaleString()} rows` : `${(S.page * S.size + 1).toLocaleString()}–${(S.page * S.size + shown).toLocaleString()} of ${S.total.toLocaleString()} rows`) : "";
  }

  function colWidth(gc) {
    const w = (S.widths[S.table] || {})[gc.key];
    if (w) return w;
    if (gc.rel) return 160;
    const c = gc.col;
    if (c.group === "boolean") return 150;
    if (c.group === "numeric") return 170;
    if (c.group === "datetime") return 220;
    return 200;
  }

  /* ---------- grid ----------
   * Only the rows in view, plus OVERSCAN rows each side, are in the page. Two spacer rows stand in
   * for the others, so the scrollbar and scroll position are those of the full list; scrolling
   * swaps rows in and out (renderWindow). With every loaded row in the page, 5,000 rows meant
   * 80,000 elements: each scroll, append and redraw got slower with every row.
   * Cells carry data-r / data-c and the grid has one set of listeners (wireGrid), not a set per cell.
   */
  const OVERSCAN = 12;
  // gridLayout: { table, cols, ro, widths, lefts, lastPin, drs, start, end } of the grid on screen
  let gridLayout = null;
  // measured once: the height of a row and of the header (CSS sets 40 and 44)
  const rowMetrics = { rowH: 40, headH: 44, measured: false };

  /** Column widths: stored or by type, stretched to fill the view (as in Prisma Studio; user-resized ones stay fixed). */
  function columnWidths(cols) {
    const widths = [36, ...cols.map(colWidth)];
    const avail = $("#grid-wrap").clientWidth;
    const total = widths.reduce((a, b) => a + b, 0);
    const userSized = S.widths[S.table] || {};
    const flex = cols.map((gc, i) => (userSized[gc.key] ? 0 : widths[i + 1]));
    const flexSum = flex.reduce((a, b) => a + b, 0);
    if (avail > total && flexSum > 0) {
      cols.forEach((_, i) => { if (flex[i]) widths[i + 1] += Math.floor(((avail - total - 1) * flex[i]) / flexSum); });
    }
    const lefts = [0];
    for (let i = 0; i < cols.length; i++) lefts.push(lefts[i] + widths[i]);
    const lastPin = cols.reduce((n, c, i) => (c.pinned ? i : n), -1);
    return { widths, lefts, lastPin, sum: widths.reduce((a, b) => a + b, 0) };
  }
  const pinStyle = (i) => (gridLayout.cols[i].pinned ? { left: gridLayout.lefts[i + 1] + "px" } : null);
  const pinClass = (i) => (gridLayout.cols[i].pinned ? "pinned" + (i === gridLayout.lastPin ? " lastpin" : "") : "");
  const allRowsSelected = () => S.rows.length > 0 && S.selected.size === S.rows.length;

  function renderGrid() {
    const cols = gridColumns();
    const ro = isReadOnly();
    const drs = displayRows();
    const wrap = $("#grid-wrap");
    // read before the table changes, while the layout is clean
    const view = { top: wrap.scrollTop, height: wrap.clientHeight };
    const { widths, lefts, lastPin, sum } = columnWidths(cols);
    gridLayout = { table: S.table, cols, ro, widths, lefts, lastPin, drs, start: 0, end: 0 };
    const grid = $("#grid");
    grid.style.width = sum + "px";

    const head = el("tr", { "aria-rowindex": "1" },
      el("th", { class: "rowsel", "aria-label": "Row selection" }),
      cols.map((gc, i) => {
        if (gc.rel) {
          return el("th", { class: pinClass(i), style: pinStyle(i), title: `${gc.rel.kind} → ${gc.rel.target}` },
            el("div", { class: "h" }, el("span", { class: "name", text: gc.rel.name })),
            resizeHandle(gc.key));
        }
        const c = gc.col;
        const si = S.sort.findIndex((s) => s.column === c.name);
        const sorted = si >= 0 ? S.sort[si].direction : null;
        const pinned = !!gc.pinned;
        if (gc.joined) return joinedHeader(gc, i, pinClass(i), pinStyle(i));
        return el("th", { class: pinClass(i), style: pinStyle(i), ...dragColumn(c.name), "aria-sort": ariaSort(si), title: `${c.propertyPath}: ${c.type}${c.dbType && c.dbType !== c.type ? ` (${c.dbType})` : ""}${c.nullable ? " (nullable)" : ""}${c.defaultValue ? ` · default ${c.defaultValue}` : ""}${c.fk ? ` · → ${c.fk.entity}.${c.fk.column}` : ""}${c.group === "datetime" && c.type !== "date" ? ` · shown in ${zoneText()}` : ""}${writeNote(c) ? ` · ${writeNote(c)}` : ""}${c.comment ? `\n\n${c.comment}` : ""}` },
          el("div", { class: "h" },
            c.isPrimary ? ico("key", "pk") : c.fk ? ico("key", "fk") : isRequired(c) ? el("span", { class: "req", text: "*", title: "required" }) : null,
            sortMark(si),
            el("span", { class: "name" + (c.comment ? " noted" : ""), text: c.name }),
            el("span", { class: "type", text: (c.dbType || c.type) + (c.isArray && c.type !== "set" ? "[]" : "") }),
            el("span", { class: "hctl" + (pinned || sorted ? " on" : c.isMasked ? " on eye-only" : "") },
              revealButton(c),
              el("button", { class: "stats", title: "Values in this column", "aria-label": `Values in ${c.name}`, onclick: (e) => { e.stopPropagation(); openColumnStats(c, e.currentTarget.closest("th")); } }, ico("activity")),
              el("button", { class: pinned ? "on" : "", title: pinned ? "Unpin column" : "Pin column", "aria-label": pinned ? "Unpin column" : "Pin column", onclick: (e) => { e.stopPropagation(); togglePin(gc.key); } }, ico("pin")),
              el("button", { class: sorted ? "on" : "", title: "Sort (Shift: add to sort)", "aria-label": sorted === "asc" ? "Sort descending" : sorted === "desc" ? "Clear sort" : "Sort ascending", onclick: (e) => { e.stopPropagation(); toggleSort(c.name, e.shiftKey); } }, ico(sorted === "asc" ? "down" : "up"))),
          ),
          resizeHandle(gc.key));
      }),
    );

    const pad = () => el("tr", { class: "vpad", "aria-hidden": "true" }, el("td", { colspan: String(cols.length + 1) }));
    grid.replaceChildren(el("colgroup", {}, widths.map((w) => el("col", { style: { width: w + "px" } }))), el("thead", {}, head), el("tbody", {}, pad(), pad()));
    grid.classList.toggle("selectable", !ro);
    // Screen readers: only the rows in view exist, so the grid states how many there are and each
    // row its position; the focused cell is announced through aria-activedescendant (paintFocus).
    grid.setAttribute("role", "grid");
    grid.setAttribute("aria-multiselectable", "true");
    grid.setAttribute("aria-label", T() ? titleOf(T()) : "Rows");
    grid.setAttribute("aria-rowcount", String(S.total >= 0 && !S.counting ? S.total + S.newRows.length + 1 : -1));
    grid.setAttribute("aria-colcount", String(cols.length + 1));
    syncHeadCheck();
    renderWindow(...visibleRange(view), true);
    measureRows();
    renderEmptyNote(drs.length);
    renderRowPanel();
    // a scroll before the first paint fires no scroll event: check the window once painted
    requestAnimationFrame(onGridScroll);
  }
  /** The rows to have in the page for a scroll position: those in view and OVERSCAN more each side. */
  function visibleRange(view) {
    const wrap = $("#grid-wrap");
    const { top, height } = view || { top: wrap.scrollTop, height: wrap.clientHeight };
    const { rowH, headH } = rowMetrics;
    const y = Math.max(0, top - headH);
    const n = gridLayout.drs.length;
    return [Math.max(0, Math.floor(y / rowH) - OVERSCAN), Math.min(n, Math.ceil((y + height) / rowH) + OVERSCAN)];
  }
  /** Put rows [start, end) in the page, keeping the ones already there; the spacers stand in for the rest. */
  function renderWindow(start, end, force = false) {
    const L = gridLayout;
    const body = $("#grid tbody");
    if (!L || !body) return;
    const [top, bottom] = [body.firstElementChild, body.lastElementChild];
    if (force || start >= L.end || end <= L.start) {
      // nothing to keep
      while (top.nextElementSibling !== bottom) top.nextElementSibling.remove();
      top.after(...buildRows(start, end));
    } else {
      for (; L.start < start; L.start++) top.nextElementSibling.remove();
      for (; L.end > end; L.end--) bottom.previousElementSibling.remove();
      if (start < L.start) top.after(...buildRows(start, L.start));
      if (end > L.end) bottom.before(...buildRows(L.end, end));
    }
    L.start = start;
    L.end = end;
    const setPad = (tr, h) => { tr.hidden = h <= 0; tr.firstElementChild.style.height = h + "px"; };
    setPad(top, start * rowMetrics.rowH);
    setPad(bottom, (L.drs.length - end) * rowMetrics.rowH);
    syncActiveCell();
  }
  /** Scrolling: swap rows in and out (browsers send at most one scroll event per frame). */
  function onGridScroll() {
    if (!(S.view === "table" && gridLayout && gridLayout.table === S.table && $("#grid tbody"))) return;
    // read the layout before changing the rows: a read after would force a synchronous relayout every frame
    const wrap = $("#grid-wrap");
    const view = { top: wrap.scrollTop, height: wrap.clientHeight };
    const nearEnd = view.top + view.height >= wrap.scrollHeight - 200;
    renderWindow(...visibleRange(view));
    // infinite scroll: fetch the next page when the bottom is close
    if (nearEnd && S.infinite && !S.loadingMore && S.rows.length < S.total) { S.loadingMore = true; load({ append: true }); }
  }
  /** Read the real row and header heights once (fonts or zoom can change them), and redo the window if they differ. */
  /** Compact rows (30px instead of 40), remembered in the browser. */
  function setDenseRows(on) {
    store.set("dense", on);
    $("#app").classList.toggle("dense", on);
    // rows are measured once; measure again at the new height, then redraw the window of rows
    rowMetrics.measured = false;
    if (S.view === "table" && T()) render();
  }
  function measureRows() {
    if (rowMetrics.measured) return;
    const tr = $("#grid tbody tr:not(.vpad)");
    const th = $("#grid thead tr");
    if (!tr || !th) return;
    rowMetrics.measured = true;
    const rowH = tr.getBoundingClientRect().height, headH = th.getBoundingClientRect().height;
    if (!rowH || (Math.abs(rowH - rowMetrics.rowH) < 0.5 && Math.abs(headH - rowMetrics.headH) < 0.5)) return;
    Object.assign(rowMetrics, { rowH, headH });
    renderWindow(...visibleRange(), true);
  }
  /**
   * Window resized, preview opened, a column resized or fitted: only the widths change, so set
   * them on the columns and the pinned cells instead of rebuilding the grid.
   */
  function layoutColumns() {
    const L = gridLayout;
    if (!L || L.table !== S.table || !$("#grid colgroup")) return renderGrid();
    const { widths, lefts, lastPin, sum } = columnWidths(L.cols);
    Object.assign(L, { widths, lefts, lastPin });
    const grid = $("#grid");
    grid.style.width = sum + "px";
    [...grid.querySelector("colgroup").children].forEach((col, i) => (col.style.width = widths[i] + "px"));
    const heads = grid.querySelector("thead tr").children;
    L.cols.forEach((gc, i) => {
      if (!gc.pinned) return;
      const left = lefts[i + 1] + "px";
      heads[i + 1].style.left = left;
      grid.querySelectorAll(`tbody td[data-c="${i}"]`).forEach((td) => (td.style.left = left));
    });
    renderWindow(...visibleRange());
  }
  /** Lets a data column's header be dragged onto another one to reorder the columns. */
  function dragColumn(name) {
    const side = (e) => { const r = e.currentTarget.getBoundingClientRect(); return e.clientX > r.left + r.width / 2; };
    const clear = () => document.querySelectorAll("#grid th.drop-before, #grid th.drop-after").forEach((th) => th.classList.remove("drop-before", "drop-after"));
    return {
      draggable: "true",
      ondragstart: (e) => {
        if (e.target.closest && e.target.closest(".hctl, .resize")) { e.preventDefault(); return; }
        e.dataTransfer.setData("application/x-studio-column", name);
        e.dataTransfer.effectAllowed = "move";
        e.currentTarget.classList.add("dragging");
      },
      ondragend: (e) => { e.currentTarget.classList.remove("dragging"); clear(); },
      ondragover: (e) => {
        if (!e.dataTransfer.types.includes("application/x-studio-column")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        clear();
        e.currentTarget.classList.add(side(e) ? "drop-after" : "drop-before");
      },
      ondragleave: (e) => e.currentTarget.classList.remove("drop-before", "drop-after"),
      ondrop: (e) => {
        const from = e.dataTransfer.getData("application/x-studio-column");
        clear();
        if (!from) return;
        e.preventDefault();
        moveColumn(from, name, side(e));
      },
    };
  }
  /**
   * A sorted column's arrow; with several sort columns also its place (1, 2…), since the
   * order decides which one breaks ties.
   */
  function sortMark(si) {
    if (si < 0) return null;
    const asc = S.sort[si].direction === "asc";
    const many = S.sort.length > 1;
    const what = `Sorted ${asc ? "ascending" : "descending"}${many ? `, sort ${si + 1} of ${S.sort.length}` : ""}`;
    return el("span", { class: "sort-mark", title: what }, ico(asc ? "up" : "down", "sorted"), many ? el("span", { class: "sort-n", text: String(si + 1) }) : null);
  }
  /** Screen readers: only the first sort column carries aria-sort, as the ARIA grid pattern asks. */
  const ariaSort = (si) => (si === 0 ? (S.sort[0].direction === "asc" ? "ascending" : "descending") : undefined);
  /** Header of a joined column: the relation path, muted, then the column; sortable and pinnable, never editable. */
  function joinedHeader(gc, i, cls, style) {
    const c = gc.col;
    const si = S.sort.findIndex((s) => s.column === c.name);
    const sorted = si >= 0 ? S.sort[si].direction : null;
    const pinned = !!gc.pinned;
    return el("th", { class: [cls, "joined"].filter(Boolean).join(" "), style, "aria-sort": ariaSort(si), title: `${c.name}: ${c.dbType || c.type} from ${c.joined.via.join(" → ")} (LEFT JOIN, read-only)${c.comment ? `\n\n${c.comment}` : ""}` },
      el("div", { class: "h" },
        ico("link", "jn"),
        sortMark(si),
        el("span", { class: "name" }, el("span", { class: "via", text: c.joined.path + "." }), c.joined.column),
        el("span", { class: "type", text: (c.dbType || c.type) + (c.isArray && c.type !== "set" ? "[]" : "") }),
        el("span", { class: "hctl" + (pinned || sorted ? " on" : c.isMasked ? " on eye-only" : "") },
          revealButton(c),
          el("button", { class: pinned ? "on" : "", title: pinned ? "Unpin column" : "Pin column", "aria-label": pinned ? "Unpin column" : "Pin column", onclick: (e) => { e.stopPropagation(); togglePin(gc.key); } }, ico("pin")),
          el("button", { class: sorted ? "on" : "", title: "Sort (Shift: add to sort)", "aria-label": sorted === "asc" ? "Sort descending" : sorted === "desc" ? "Clear sort" : "Sort ascending", onclick: (e) => { e.stopPropagation(); toggleSort(c.name, e.shiftKey); } }, ico(sorted === "asc" ? "down" : "up")),
          el("button", { title: "Remove joined column", "aria-label": `Remove joined column ${c.name}`, onclick: (e) => { e.stopPropagation(); setJoins(joinKeys().filter((k) => k !== c.name)); } }, ico("x")))),
      resizeHandle(gc.key));
  }
  /* ---------- column statistics (header button) ---------- */
  /** The column's values under the current filter and search; a value or "null" filters on it. */
  async function openColumnStats(c, th) {
    const pop = $("#popover");
    closeFloating();
    const body = el("div", { class: "pv-body cs" }, el("div", { class: "imp-head" }, `${c.name} `, el("span", { class: "muted small", text: c.dbType || c.type })), el("p", { class: "note", text: "Counting…" }));
    pop.replaceChildren(body);
    floatingOnClose = null;
    place(pop, th, { width: 340 });
    const table = S.table;
    let r;
    try {
      r = await call("column-stats", { table, column: c.name, filter: S.filter, search: S.search || undefined, withDeleted: showsDeleted() || undefined });
    } catch (e) {
      if (pop.contains(body)) body.replaceChildren(body.firstChild, el("p", { class: "note error", text: e.message }));
      return;
    }
    if (!pop.contains(body) || S.table !== table) return; // closed, or another table opened meanwhile
    const pct = (n) => (r.rows ? `${Math.round((n / r.rows) * 1000) / 10}%` : "0%");
    // as the grid shows it: timestamps in local time, true/false for booleans
    const show = (v) => { if (masked(c, v)) return MASK; const d = asDate(c, v); return d ? localStamp(d) : c.group === "boolean" ? String(v === true || v === 1 || v === "1" || v === "true" || v === "t") : asText(v, c); };
    const filtered = S.filter.filters.length || S.search;
    // a filter pill would spell a masked value out
    const canFilter = !(c.isArray || masked(c, "") || ["json", "binary", "datetime"].includes(c.group));
    const filterOn = (operator, value) => {
      closeFloating();
      if (!confirmDiscard()) return;
      S.pills.push({ kind: "ColumnFilter", id: uid(), column: c.name, operator, value: NO_VALUE.has(operator) ? null : value, after: "and" });
      applyPills();
    };
    const facts = [
      ["Rows", r.rows.toLocaleString() + (filtered ? " (filtered)" : "")],
      ["Nulls", `${r.nulls.toLocaleString()} · ${pct(r.nulls)}`],
      r.distinct !== null ? ["Distinct", r.distinct.toLocaleString()] : null,
      r.min !== undefined && r.min !== null ? ["Min", show(r.min)] : null,
      r.max !== undefined && r.max !== null ? ["Max", show(r.max)] : null,
    ].filter(Boolean);
    const max = Math.max(1, ...r.top.map((t) => t.count));
    const topRows = r.top.map((t) => {
      const text = asText(t.value, c);
      const shown = show(t.value);
      const row = el("li", { class: "cs-top" + (canFilter ? " pick" : ""), title: canFilter ? `Only rows where ${c.name} = ${shown}` : shown },
        el("span", { class: "cs-bar", style: { width: `${(t.count / max) * 100}%` } }),
        el("span", { class: "cs-val", text: shown === "" ? "(empty string)" : shown }),
        el("span", { class: "cs-n", text: `${t.count.toLocaleString()} · ${pct(t.count)}` }));
      if (canFilter) { row.tabIndex = 0; row.onclick = () => filterOn("=", text); row.onkeydown = (e) => { if (e.key === "Enter") filterOn("=", text); }; }
      return row;
    });
    // replaceChildren would print a null as the text "null": leave empty parts out
    body.replaceChildren(...[
      body.firstChild,
      el("dl", { class: "cs-facts" }, facts.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v, title: v })])),
      r.top.length ? el("div", { class: "cs-head", text: r.distinct > r.top.length ? `Top ${r.top.length} of ${r.distinct.toLocaleString()} values` : "Values" }) : null,
      r.top.length ? el("ul", { class: "cs-list" }, topRows) : el("p", { class: "note", text: r.partial ? "The table is large: finding its distinct and most common values took too long. A filter helps." : r.distinct === null ? "Values of this type aren't grouped." : "No values." }),
      r.nulls ? el("button", { class: "btn cs-nulls", onclick: () => filterOn("is null") }, `Only the ${plural(r.nulls, "null row")}`) : null,
    ].filter(Boolean));
    pop.querySelector(".cs-top.pick")?.focus();
    position(pop, th);
  }
  function buildRows(from, to) {
    const range = selectionRange();
    const out = [];
    for (let r = from; r < to; r++) out.push(buildRow(gridLayout.drs[r], r, range));
    return out;
  }
  const isPreviewed = (r) => panelShown() && panel.mode === "row" && panel.table === S.table && panel.r === r;
  function buildRow(dr, r, range) {
    const { cols } = gridLayout;
    const tr = el("tr", { "data-r": r, "aria-rowindex": String((S.infinite ? 0 : S.page * S.size) + r + 2) }, el("td", { class: "rowsel" }), cols.map((gc, ci) => dataCell(dr, r, gc, ci, range, pinClass(ci), pinStyle(ci))));
    syncRowState(tr, dr, r);
    return tr;
  }
  /** A row's classes and its checkbox cell, from the selection and the preview. */
  function syncRowState(tr, dr, r) {
    const selected = dr.kind === "row" && S.selected.has(dr.ri);
    // zebra stripes by row number: with rows coming and going, :nth-child would flicker
    tr.className = [dr.kind === "new" ? "new" : selected ? "selected" : "", r % 2 ? "alt" : "", isPreviewed(r) ? "previewed" : "", isSoftDeleted(dr) ? "gone" : ""].filter(Boolean).join(" ");
    if (selected) tr.setAttribute("aria-selected", "true"); else tr.removeAttribute("aria-selected");
    const rs = tr.firstElementChild;
    rs.title = (isSoftDeleted(dr) ? "Soft-deleted. " : "") + (dr.kind === "new" ? "Remove this new row" : selected ? "Deselect row" : "Select row (Shift: range)");
    const want = dr.kind === "new" ? "−" : selected ? "check" : "";
    if (rs.dataset.state !== want) {
      rs.dataset.state = want;
      rs.replaceChildren(...(want === "check" ? [el("span", { class: "ico ico-check" })] : want ? [want] : []));
    }
  }
  function syncHeadCheck() {
    const th = $("#grid thead th.rowsel");
    if (!th) return;
    const all = allRowsSelected();
    th.title = gridLayout.ro ? "" : all ? "Deselect all" : "Select all rows";
    // a header needs text for screen readers, also while it shows no check mark
    th.replaceChildren(...(all ? [el("span", { class: "ico ico-check" })] : []), el("span", { class: "sr-only", text: gridLayout.ro ? "Row" : th.title }));
  }
  /** Selection changed: restyle the rows in the page instead of rebuilding the grid. */
  function refreshSelection() {
    const L = gridLayout;
    if (!L || L.table !== S.table) return renderGrid();
    $("#grid tbody").querySelectorAll("tr[data-r]").forEach((tr) => syncRowState(tr, L.drs[+tr.dataset.r], +tr.dataset.r));
    syncHeadCheck();
  }
  /** Infinite scroll: the new rows only extend the list; the window adds those that come into view. */
  function appendGridRows(before) {
    const L = gridLayout;
    if (!L || L.table !== S.table || !$("#grid tbody") || L.drs.length !== before) return renderGrid();
    L.drs = displayRows();
    renderWindow(...visibleRange());
    syncHeadCheck();
  }
  const hasSqlFilter = (g) => g.filters.some((f) => f.kind === "SqlFilter" || (f.kind === "FilterGroup" && hasSqlFilter(f)));
  function renderEmptyNote(shownRows) {
    const note = $("#empty");
    const filtered = S.filter.filters.length > 0 || !!S.search;
    const hidden = shownRows > 0 && !S.loadError;
    note.classList.toggle("hidden", hidden);
    note.classList.toggle("error", !!S.loadError);
    // Reading a width forces a layout of the freshly built grid (~250 ms at 500 rows), so only
    // when the note is actually shown (then the grid is empty and the layout is cheap).
    if (hidden) return;
    const showDeletedBtn = () => (canHideDeleted() && !showsDeleted() ? el("button", { class: "btn", onclick: () => setShowDeleted(true) }, "Show soft-deleted rows") : "");
    const clearAll = () => { if (!confirmDiscard()) return; resetPending(); S.pills = []; S.search = ""; syncSearchUi(); applyPills(); };
    note.style.setProperty("--wrap-w", $("#grid-wrap").clientWidth + "px");
    if (S.loadError) {
      note.replaceChildren(el("div", { class: "err-card", role: "alert" },
        el("div", { class: "err-title" }, ico("err"), "Couldn't load rows"),
        el("pre", { class: "err-msg", text: S.loadError }),
        el("div", { class: "err-actions" },
          hasSqlFilter(S.filter) ? el("button", { class: "btn", onclick: () => { S.pills = S.pills.filter((p) => p.kind !== "SqlFilter"); applyPills(); } }, isMongo() ? "Remove query filters" : "Remove SQL filters") : null,
          filtered ? el("button", { class: "btn", onclick: clearAll }, "Clear filters and search") : null,
          // a link or a saved view may sort by a column that has been renamed since
          S.sort.length ? el("button", { class: "btn", onclick: () => { S.sort = []; S.page = 0; writeHash(true); load(); } }, "Clear sorting") : null,
          el("button", { class: "btn primary", onclick: () => load() }, "Retry"))));
    } else if (S.loadingRows) {
      note.replaceChildren(el("div", { class: "late", text: "Loading…" }));
    } else if (filtered) {
      note.replaceChildren(el("div", { text: "No rows match the current filters." }), el("button", { class: "btn", onclick: clearAll }, "Clear filters and search"), showDeletedBtn());
    } else note.replaceChildren(el("div", { text: "No rows" }), showDeletedBtn());
  }

  // ObjectIds and UUIDs made close together share their start (time, machine) and differ at the end:
  // a narrow column cuts them in the middle, so both ends stay readable. The text itself is whole (copy, search).
  const ID_LIKE = /^(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const idText = (v) => el("span", { class: "mid" }, el("span", { class: "mid-a", text: v.slice(0, -8) }), el("span", { class: "mid-b", text: v.slice(-8) }));
  function dataCell(dr, r, gc, ci, range, pinCls, pinSt) {
    const focused = S.focus && S.focus.r === r && S.focus.c === ci;
    const inRange = range && !focused && r >= range.r1 && r <= range.r2 && ci >= range.c1 && ci <= range.c2;
    // no handlers here: wireGrid listens once on the grid and reads data-r / data-c / data-act
    const base = { "data-r": r, "data-c": ci, style: pinSt, id: focused ? "grid-active-cell" : undefined, "aria-selected": focused || inRange ? "true" : undefined };
    if (gc.rel) {
      return el("td", { ...base, class: [pinCls, focused && "focus", inRange && "in-range"].filter(Boolean).join(" ") },
        dr.kind === "new" ? "" : el("div", { class: "cellwrap" }, el("span", {}), el("a", { class: "go", "data-act": "rel", href: relationLink(gc.rel, dr.data), title: `Show related ${gc.rel.target} rows (${MOD_KEY}+Enter; ${MOD_KEY}+click: new tab)`, "aria-label": `Show related ${gc.rel.target} rows` }, ico("arrow"))));
    }
    const c = gc.col;
    const v = cellValue(dr, c.name);
    const editable = cellEditable(dr, gc);
    const edited = dr.kind === "row" && c.name in (S.edits.get(dr.ri) || {});
    const set = dr.kind === "new" && c.name in dr.data;
    // the tooltip is built on first hover (see wireGrid), not for every cell of every row drawn
    const td = el("td", {
      ...base,
      class: [pinCls, edited && "edited", set && "set", !editable && "readonly", gc.joined && "joined", focused && "focus", inRange && "in-range"].filter(Boolean).join(" "),
    });
    let content;
    if (gc.joined && dr.kind === "new") content = "";
    else if (dr.kind === "new" && !set) content = unsetText(c);
    else if (typeof v === "string" && ID_LIKE.test(v) && !(S.search && v.toLowerCase().includes(S.search.toLowerCase()))) content = idText(v);
    else content = masked(c, v) ? maskNote() : format(c, v);
    if (c.fk && v !== null && v !== undefined && dr.kind === "row") {
      td.append(el("div", { class: "cellwrap" }, el("span", {}, content), el("a", { class: "go fk-go", "data-act": "fk", href: fkLink(c, v, dr), title: `Open ${c.fk.entity} where ${fkWhere(c, v, dr)} (${MOD_KEY}+Enter; ${MOD_KEY}+click: new tab)`, "aria-label": `Open referenced ${c.fk.entity}` }, ico("arrow"))));
    } else td.append(content);
    return td;
  }

  /**
   * Show the focus and the selected range. Only the rows in the page are touched (a window, not
   * the whole list); a focused row out of view is scrolled to first, below the sticky header.
   */
  function paintFocus() {
    if (S.focus && gridLayout && gridLayout.table === S.table) revealRow(S.focus.r);
    const range = selectionRange();
    let focused = null;
    $("#grid tbody")?.querySelectorAll("td[data-r]").forEach((td) => {
      const r = +td.dataset.r, c = +td.dataset.c;
      const f = !!S.focus && S.focus.r === r && S.focus.c === c;
      const inRange = !!range && !f && r >= range.r1 && r <= range.r2 && c >= range.c1 && c <= range.c2;
      if (td.classList.contains("focus") !== f) {
        td.classList.toggle("focus", f);
        if (f) td.id = "grid-active-cell"; else td.removeAttribute("id");
      }
      if (td.classList.contains("in-range") !== inRange) td.classList.toggle("in-range", inRange);
      if (f || inRange) td.setAttribute("aria-selected", "true"); else td.removeAttribute("aria-selected");
      if (f) focused = td;
    });
    syncActiveCell();
    focused?.scrollIntoView({ block: "nearest", inline: "nearest" });
    renderSelectionSummary();
    renderRowPanel();
  }
  /**
   * Like a spreadsheet's status bar: for a range of cells (Shift+arrows or Shift+click), how many
   * cells and values it holds and, over its numbers, the sum, average, min and max.
   * Click it to copy the figures.
   */
  function renderSelectionSummary() {
    const out = $("#sel-stats");
    if (!out) return;
    const range = selectionRange();
    if (!range || (range.r1 === range.r2 && range.c1 === range.c2)) { out.classList.add("hidden"); out.textContent = ""; return; }
    let cells = 0, values = 0;
    const nums = [];
    forEachCellInSelection((dr, gc) => {
      cells++;
      const v = cellValue(dr, gc.col.name);
      if (v === null || v === undefined || v === "") return;
      values++;
      const numeric = gc.col.group === "numeric" || typeof v === "number";
      const n = typeof v === "number" ? v : numeric && /^\s*-?\d+(\.\d+)?(e[+-]?\d+)?\s*$/i.test(String(v)) ? Number(v) : NaN;
      if (numeric && Number.isFinite(n)) nums.push(n);
    });
    const fmt = (n) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });
    const parts = [plural(cells, "cell"), plural(values, "value")];
    if (nums.length) {
      const sum = nums.reduce((a, b) => a + b, 0);
      parts.push(`Sum ${fmt(sum)}`, `Avg ${fmt(sum / nums.length)}`, `Min ${fmt(Math.min(...nums))}`, `Max ${fmt(Math.max(...nums))}`);
    }
    out.textContent = parts.join(" · ");
    out.classList.remove("hidden");
  }
  /** The grid's focus holder points screen readers at the focused cell, when it is drawn. */
  function syncActiveCell() {
    const wrap = $("#grid-wrap");
    if (document.getElementById("grid-active-cell")) wrap.setAttribute("aria-activedescendant", "grid-active-cell");
    else wrap.removeAttribute("aria-activedescendant");
  }
  function revealRow(r) {
    const wrap = $("#grid-wrap");
    const { rowH, headH } = rowMetrics;
    const y = headH + r * rowH, top = wrap.scrollTop, h = wrap.clientHeight;
    let to = top;
    if (y < top + headH) to = y - headH;
    else if (y + rowH > top + h) to = y + rowH - h;
    if (to !== top) wrap.scrollTop = to;
    renderWindow(...visibleRange());
  }
  /** One set of listeners for every cell (instead of 3–4 handlers on each of thousands of cells). */
  function wireGrid() {
    const grid = $("#grid");
    const cellOf = (e) => e.target.closest("td[data-r]");
    const at = (td) => ({ r: +td.dataset.r, c: +td.dataset.c, dr: gridLayout.drs[+td.dataset.r], gc: gridLayout.cols[+td.dataset.c] });
    grid.addEventListener("mousedown", (e) => {
      if (e.target.closest(".rowsel")) {
        S.tickedAt = S.focus ?? null; // Ctrl+C is for the ticked rows until a cell is picked: see onCopy
        if (e.shiftKey) { e.preventDefault(); $("#grid-wrap").focus({ preventScroll: true }); } // rows, not their text
        return;
      }
      const td = cellOf(e);
      if (!td || !gridLayout || e.target.closest("button, a")) return;
      const { r, c } = at(td);
      if (e.shiftKey && S.focus) { e.preventDefault(); S.anchor ||= { ...S.focus }; S.focus = { r, c }; } // cells, not their text
      else { S.focus = { r, c }; S.anchor = null; }
      paintFocus();
      $("#grid-wrap").focus({ preventScroll: true });
    });
    grid.addEventListener("click", (e) => {
      if (!gridLayout) return;
      const btn = e.target.closest("[data-act]");
      if (btn) {
        if (newTabClick(e)) return; // the link's own href, in a new tab or window
        e.preventDefault();
        const { dr, gc } = at(btn.closest("td[data-r]"));
        if (btn.dataset.act === "rel") followRelation(gc.rel, dr.data);
        else followFk(gc.col, cellValue(dr, gc.col.name), dr);
        return;
      }
      if (e.target.closest("th.rowsel")) { if (!gridLayout.ro) toggleAll(!allRowsSelected()); return; }
      const th = e.target.closest("thead th");
      if (th && !e.target.closest("button, .resize") && Date.now() - resizedAt > 300) { selectColumn([...th.parentElement.children].indexOf(th) - 1, e.shiftKey); return; }
      const rs = e.target.closest("td.rowsel");
      if (rs) {
        const dr = gridLayout.drs[+rs.parentElement.dataset.r];
        if (dr && dr.kind === "new") removeDraft(dr.ni);
        else if (dr && !gridLayout.ro) toggleRow(dr.ri, e.shiftKey);
        return;
      }
      if (cellOf(e)) previewOnClick(e);
    });
    // tooltips: a cell's full value (or its timestamp in local time and UTC), set the first time it is hovered
    grid.addEventListener("mouseover", (e) => {
      const td = cellOf(e);
      if (!td || !gridLayout || td.dataset.tip) return;
      td.dataset.tip = "1";
      const { dr, gc } = at(td);
      if (!dr || !gc || !gc.col) return;
      const v = cellValue(dr, gc.col.name);
      if (masked(gc.col, v)) return;
      const d = asDate(gc.col, v);
      td.title = d ? bothZones(d) : asText(v, gc.col).slice(0, 400);
      if (gc.col.fk && dr.kind === "row" && v !== null && v !== undefined) {
        fkLabel(gc.col, v, dr).then((label) => { if (label && td.isConnected) td.title = `${asText(v, gc.col)} → ${label}`; });
      }
    });
    grid.addEventListener("dblclick", (e) => {
      const td = cellOf(e);
      if (!td || !gridLayout || e.target.closest("button, a")) return;
      const { r, c, dr, gc } = at(td);
      if (dr && gc && cellEditable(dr, gc)) beginEdit(r, c);
    });
    // right-click: actions for the cell (the browser's own menu stays one Shift+right-click away)
    grid.addEventListener("contextmenu", (e) => {
      const td = cellOf(e);
      if (!td || !gridLayout || e.shiftKey) return;
      const { r, c, dr, gc } = at(td);
      if (!dr || !gc || !gc.col) return;
      e.preventDefault();
      const range = selectionRange();
      if (!(range && r >= range.r1 && r <= range.r2 && c >= range.c1 && c <= range.c2)) { S.focus = { r, c }; S.anchor = null; paintFocus(); }
      $("#grid-wrap").focus({ preventScroll: true });
      openCellMenu(r, c, td, { x: e.clientX, y: e.clientY });
    });
    $("#grid-wrap").addEventListener("scroll", onGridScroll, { passive: true });
    $("#grid").addEventListener("contextmenu", (e) => {
      const th = e.target.closest("thead th");
      if (!th || !gridLayout || e.shiftKey) return; // Shift+right-click keeps the browser's own menu
      const i = [...th.parentElement.children].indexOf(th) - 1;
      const gc = gridLayout.cols[i];
      if (!gc) return;
      e.preventDefault();
      openHeaderMenu(gc, th);
    });
  }

  /* ---------- cell menu (right-click, Shift+F10 or the menu key) ---------- */
  /** Values a cell can be filtered on with = and ≠: not dates (precision), JSON, long binary data or arrays. */
  const filterableValue = (c, v) => isBinary(v) ? c.group === "binary" && binaryText(v).startsWith("0x") : v !== null && v !== undefined && typeof v !== "object" && !c.isArray && !["datetime", "json", "binary"].includes(c.group);
  const filterText = (v) => (v === "" ? "(empty string)" : v.length > 40 ? v.slice(0, 40) + "…" : v);
  function addCellFilter(column, operator, value) {
    if (!confirmDiscard()) return;
    S.pills.push({ kind: "ColumnFilter", id: uid(), column, operator, value: NO_VALUE.has(operator) ? null : value, after: "and" });
    applyPills();
  }
  function openCellMenu(r, ci, td, at) {
    const dr = rowAt(r);
    const gc = gridLayout?.cols[ci];
    if (!dr || !gc || !gc.col) return;
    const c = gc.col;
    const v = cellValue(dr, c.name);
    const saved = dr.kind === "row";
    const item = (icon, label, onclick, extra = {}) => el("button", { class: "m-item", role: "menuitem", onclick: () => { closeFloating(); onclick(); }, ...extra }, ico(icon), el("span", { text: label }));
    const items = [];
    if (saved) {
      if (v === null || v === undefined) {
        items.push(item("filter", `Only rows where ${c.name} is null`, () => addCellFilter(c.name, "is null")));
        items.push(item("filter", `Only rows where ${c.name} is not null`, () => addCellFilter(c.name, "is not null")));
      } else if (filterableValue(c, v)) {
        const text = asText(v, c);
        items.push(item("filter", `Only rows where ${c.name} = ${maskedText(c, v, filterText(text))}`, () => addCellFilter(c.name, "=", text), { "data-act": "filter-eq" }));
        items.push(item("filter", `Exclude ${c.name} = ${maskedText(c, v, filterText(text))}`, () => addCellFilter(c.name, "!=", text), { "data-act": "filter-ne", title: "Rows where it is NULL are left out too" }));
      } else {
        items.push(item("filter", `Only rows where ${c.name} is not null`, () => addCellFilter(c.name, "is not null")));
      }
    }
    if (items.length) items.push(el("div", { class: "m-sep" }));
    const copy = (text, what) => copyText(text).then(() => toast(`Copied ${what}`), () => toast("Clipboard is not available here", true));
    items.push(item("copy", "Copy value", () => wholeCells([[dr.data, c.name]], () => copy(asText(cellValue(dr, c.name), c), "value")), { "data-act": "copy-value", disabled: v === undefined }));
    if (selectionRange()) items.push(item("copy", "Copy selected cells", () => wholeCells(rangeCells(), () => { const t = rangeAsTsv(); if (t !== null) copy(t, "cells"); })));
    items.push(item("copy", "Copy row as JSON", () => copyPreviewed(dr)));
    if (cellEditable(dr, gc)) {
      items.push(el("div", { class: "m-sep" }));
      items.push(item("edit", "Edit cell", () => beginEdit(r, ci), { "data-act": "edit" }));
      if (c.nullable && v !== null) items.push(item("x", "Set to NULL", () => { setCell(dr, c.name, null); render(); }, { "data-act": "set-null" }));
      if (isSoftDeleted(dr)) items.push(item("undo", "Restore this row", () => { setCell(dr, deletedColumn().name, null); render(); }, { "data-act": "restore", title: `Clears ${deletedColumn().name}. Save to apply.` }));
    }
    if (c.fk && v !== null && v !== undefined && saved) {
      items.push(el("div", { class: "m-sep" }));
      items.push(item("arrow", `Open referenced ${c.fk.entity}`, () => followFk(c, v, dr)));
    }
    const m = $("#menu");
    m.replaceChildren(el("div", { class: "m-items", role: "menu", "aria-label": `Actions for ${c.name}` }, items));
    floatingOnClose = null;
    place(m, td, { width: 300 });
    if (at) {
      // at the pointer, kept inside the window
      m.style.left = Math.max(8, Math.min(at.x, window.innerWidth - m.offsetWidth - 8)) + "px";
      m.style.top = Math.max(8, at.y + m.offsetHeight > window.innerHeight - 8 ? at.y - m.offsetHeight : at.y) + "px";
    }
    m.querySelector(".m-item:not(:disabled)")?.focus();
    // arrow keys move through the items, as in the other menus
    m.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const all = [...m.querySelectorAll(".m-item:not(:disabled)")];
      const i = all.indexOf(document.activeElement);
      all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
    });
  }

  /* ---------- row preview (right-hand panel) ---------- */
  // mode: "row" previews the focused row, "table" shows the table's columns and relations
  const panel = { open: store.get("panel", false), mode: store.get("panel-mode", "row"), r: 0, key: null, table: null, info: null };
  const panelShown = () => panel.open && S.view === "table" && !!T();
  /** The preview and table-info buttons share the panel: open it in `mode`, or close it when that mode is showing. */
  function togglePanelMode(mode) {
    if (panelShown() && panel.mode === mode) return toggleRowPanel(false);
    panel.mode = mode;
    panel.info = null;
    store.set("panel-mode", mode);
    if (panelShown()) { syncRowPanel(); renderRowPanel(); } else toggleRowPanel(true);
  }
  /** Identifies a row across reloads, so a refresh or a save keeps showing the same one. */
  const rowKey = (dr) => (dr.kind === "new" || !T().primaryKeys.length ? null : JSON.stringify(pkOf(dr.data)));
  /** Open or close the column for the current view. `slide` animates it; the grid then re-fits its columns. */
  function syncRowPanel(slide = false) {
    const app = $("#app");
    const show = panelShown();
    for (const [btn, mode] of [["#preview-btn", "row"], ["#info-btn", "table"]]) {
      $(btn).classList.toggle("active", show && panel.mode === mode);
      $(btn).setAttribute("aria-expanded", String(show && panel.mode === mode));
    }
    $("#row-panel").inert = !show;
    if (app.classList.contains("previewing") === show) return;
    app.classList.toggle("panel-slide", slide);
    app.classList.toggle("previewing", show);
    if (!slide) return;
    renderRowPanel();
    clearTimeout(panel.timer);
    const settle = () => {
      app.classList.remove("panel-slide");
      // an open cell editor hangs on its cell: re-fit the grid once it is closed
      if (floatingAnchor) { panel.timer = setTimeout(settle, 240); return; }
      if (S.view === "table" && T()) { layoutColumns(); if (S.focus) paintFocus(); }
    };
    panel.timer = setTimeout(settle, 240);
  }
  function toggleRowPanel(open = !panel.open) {
    panel.open = open;
    store.set("panel", open);
    closeFloating();
    syncRowPanel(true);
  }
  /** Clicking a row opens its preview, after a moment in which a second click can start editing the cell instead. */
  function previewOnClick(e) {
    clearTimeout(panel.clickTimer);
    if (panel.open || e.detail > 1 || e.shiftKey || e.ctrlKey || e.metaKey || e.target.closest("button, a")) return;
    // where the panel is about to appear, wait out a slow double-click: its second click would land on the panel
    const covered = isNarrow() ? e.clientY > window.innerHeight * 0.55 : e.clientX > window.innerWidth - Math.min(store.get("panel-w", 0) || 360, window.innerWidth / 2);
    panel.clickTimer = setTimeout(() => { if (!panel.open && !floatingAnchor && S.view === "table" && S.focus) togglePanelMode("row"); }, covered ? 480 : 250);
  }
  /** The previewed row: the focused one, else the row shown before, else the first. */
  function panelRow(drs) {
    if (S.focus) return Math.min(S.focus.r, drs.length - 1);
    if (panel.table !== S.table) return 0;
    if (panel.key === null) return Math.min(panel.r, drs.length - 1);
    return Math.max(0, drs.findIndex((dr) => rowKey(dr) === panel.key));
  }
  function stepRowPanel(by) {
    const last = rowCount() - 1;
    S.focus = { r: Math.min(last, Math.max(0, panel.r + by)), c: S.focus ? S.focus.c : 0 };
    S.anchor = null;
    paintFocus();
  }
  function renderRowPanel() {
    document.querySelectorAll("#grid tr.previewed").forEach((tr) => tr.classList.remove("previewed"));
    if (!panelShown()) return;
    if (panel.mode === "table") return renderTableInfo();
    panel.info = null;
    const t = T();
    const drs = displayRows();
    const close = el("button", { class: "icon-btn sm", title: "Close preview (Esc)", "aria-label": "Close preview", onclick: () => { toggleRowPanel(false); $("#preview-btn").focus(); } }, ico("x"));
    if (!drs.length) {
      panel.key = null;
      $("#rp-head").replaceChildren(el("div", { class: "rp-title" }, el("h2", { class: "rp-name", text: titleOf(t) })), close);
      $("#rp-body").replaceChildren(el("div", { class: "empty-note", text: "No row to preview" }));
      return;
    }
    const r = panelRow(drs);
    const dr = drs[r];
    const key = rowKey(dr);
    const sameRow = panel.table === S.table && panel.key === key && panel.r === r;
    Object.assign(panel, { r, key, table: S.table });
    // the row may be out of the page (only rows in view are): buildRow marks it when it comes in
    $(`#grid tbody tr[data-r="${r}"]`)?.classList.add("previewed");

    const at = S.newRows.length ? r - S.newRows.length : r;
    const where = dr.kind === "new" ? "New row, not saved yet" : `Row ${((S.infinite ? 0 : S.page * S.size) + at + 1).toLocaleString()}${S.counting ? "" : ` of ${S.total.toLocaleString()}`}${isSoftDeleted(dr) ? " · soft-deleted" : ""}`;
    // buttons keep the focus when the panel is redrawn for the next row
    const held = document.activeElement && document.activeElement.closest("#rp-head") ? document.activeElement.getAttribute("aria-label") : null;
    $("#rp-head").replaceChildren(
      el("div", { class: "rp-title" }, el("h2", { class: "rp-name", text: titleOf(t) }), el("span", { class: "muted small", "aria-live": "polite", text: where })),
      el("button", { class: "icon-btn sm", title: "Previous row", "aria-label": "Previous row", disabled: r === 0, onclick: () => stepRowPanel(-1) }, ico("up")),
      el("button", { class: "icon-btn sm", title: "Next row", "aria-label": "Next row", disabled: r === drs.length - 1, onclick: () => stepRowPanel(1) }, ico("down")),
      el("button", { class: "icon-btn sm", title: "Copy row as JSON", "aria-label": "Copy row as JSON", onclick: () => copyPreviewed(dr) }, ico("copy")),
      dr.kind === "row" && t.primaryKeys.length ? el("button", { class: "icon-btn sm", title: "Copy link to this row", "aria-label": "Copy link to this row", onclick: () => copyRowLink(dr) }, ico("link")) : "",
      close);
    if (held) $("#rp-head").querySelector(`[aria-label="${held}"]`)?.focus();

    const body = $("#rp-body");
    const top = body.scrollTop;
    // with editable fields the keyboard goes to those; otherwise to the list itself, so it can be scrolled
    body.tabIndex = isReadOnly() ? 0 : -1;
    // every column, also the ones hidden in the grid
    const cols = allGridColumns(t);
    const links = dr.kind === "row" ? cols.filter((gc) => gc.rel) : [];
    const fields = cols.filter((gc) => gc.col).map((gc) => panelField(dr, gc));
    // wide rows get a filter for their fields (by name or value); it stays while you step through rows
    const typing = document.activeElement?.id === "rp-find";
    const find = fields.length > 10 ? el("input", { type: "text", id: "rp-find", class: "field rp-find", placeholder: "Find a field", "aria-label": "Find a field", autocomplete: "off", spellcheck: "false", value: panel.find || "" }) : null;
    const none = el("p", { class: "muted small rp-none", hidden: true, text: "No field matches" });
    const applyFind = () => {
      const q = (panel.find || "").trim().toLowerCase();
      let shown = 0;
      for (const f of fields) {
        const hit = !q || f.dataset.col.toLowerCase().includes(q) || f.querySelector(".rp-val").textContent.toLowerCase().includes(q);
        f.hidden = !hit;
        if (hit) shown++;
      }
      none.hidden = shown > 0;
    };
    if (find) {
      find.addEventListener("input", () => { panel.find = find.value; applyFind(); });
      find.addEventListener("keydown", (e) => { if (e.key === "Escape" && find.value) { e.preventDefault(); e.stopPropagation(); find.value = panel.find = ""; applyFind(); } });
      applyFind();
    }
    body.replaceChildren(
      find || "",
      el("dl", { class: "rp-fields" }, fields),
      none,
      links.length ? el("div", { class: "rp-rels" }, el("div", { class: "m-group", text: "Related rows" }),
        links.map((gc) => {
          const n = el("span", { class: "rp-count", text: "…", "aria-label": "counting" });
          relationCount(gc.rel, dr.data).then((v) => {
            if (v === null || v < 0) { n.textContent = ""; n.removeAttribute("aria-label"); return; }
            n.textContent = v.toLocaleString();
            n.removeAttribute("aria-label");
            n.title = `${v.toLocaleString()} related ${gc.rel.target} row${v === 1 ? "" : "s"}`;
            n.closest(".rp-rel")?.classList.toggle("none", v === 0);
          });
          return el("a", { class: "rp-rel", href: relationLink(gc.rel, dr.data), title: `Show related ${gc.rel.target} rows (Ctrl/Cmd+click: new tab)`, onclick: (e) => { if (newTabClick(e)) return; e.preventDefault(); followRelation(gc.rel, dr.data); } }, el("span", { text: gc.rel.name }), el("span", { class: "muted small", text: gc.rel.target }), n, ico("arrow"));
        })) : "");
    body.scrollTop = sameRow ? top : 0;
    if (find && typing) find.focus();
  }
  /** The panel in "table" mode: what the diagram shows for a table, beside its rows. */
  function renderTableInfo() {
    const t = T();
    // the grid redraws the panel on every focus move: rebuild only when what it shows changed
    const count = S.counting ? 0 : S.total;
    const key = `${t.id}|${count}`;
    if (panel.info === key) return;
    panel.info = key;
    const d = tableDetails(t, (id) => openTable(id), [count ? plural(count, "row") : null]);
    $("#rp-head").replaceChildren(
      el("div", { class: "rp-title" }, el("h2", { class: "rp-name", text: titleOf(t) }), el("span", { class: "muted small", text: d.subtitle })),
      el("button", { class: "icon-btn sm", title: "Preview rows instead", "aria-label": "Preview rows", onclick: () => togglePanelMode("row") }, ico("panel")),
      el("button", { class: "icon-btn sm", title: "Close (Esc)", "aria-label": "Close table info", onclick: () => { toggleRowPanel(false); $("#info-btn").focus(); } }, ico("x")));
    const body = $("#rp-body");
    body.tabIndex = 0;
    const host = structureHost();
    body.replaceChildren(...d.sections, host);
    body.scrollTop = 0;
    loadStructure(t, host, () => panel.info === key && host.isConnected);
  }
  function panelField(dr, gc) {
    const c = gc.col;
    const v = cellValue(dr, c.name);
    const edited = dr.kind === "row" && c.name in (S.edits.get(dr.ri) || {});
    return el("div", { class: "rp-field" + (edited ? " edited" : ""), "data-col": c.name },
      el("dt", {},
        c.isPrimary ? ico("key", "pk") : c.fk ? ico("key", "fk") : gc.joined ? ico("link", "jn") : null,
        el("span", { class: "n" + (c.comment ? " noted" : ""), text: c.name, title: c.comment || null }),
        edited ? el("span", { class: "rp-tag", text: "unsaved" }) : null,
        el("span", { class: "t", text: (c.dbType || c.type) + (c.isArray && c.type !== "set" ? "[]" : "") })),
      c.comment ? el("dd", { class: "rp-note", text: c.comment }) : null,
      el("dd", {}, cellEditable(dr, gc)
          // named by its text, so the value read out is the one shown (WCAG 2.5.3)
          ? el("div", { class: "rp-val rp-edit", role: "button", tabindex: "0", title: "Click to edit" }, el("span", { class: "sr-only", text: `Edit ${c.name}: ` }), panelValue(dr, gc, v))
          : el("div", { class: "rp-val" }, panelValue(dr, gc, v)),
        c.fk && v !== null && v !== undefined && dr.kind === "row"
          ? el("a", { class: "icon-btn sm", href: fkLink(c, v, dr), title: `Open ${c.fk.entity} where ${fkWhere(c, v, dr)} (Ctrl/Cmd+click: new tab)`, "aria-label": `Open referenced ${c.fk.entity}`, onclick: (e) => { if (newTabClick(e)) return; e.preventDefault(); followFk(c, v, dr); } }, ico("arrow")) : null));
  }
  /** The image type of binary data, from its first bytes (PNG, JPEG, GIF, WebP; never SVG), or null. */
  function imageType(bytes) {
    const at = (i, ...xs) => xs.every((x, k) => bytes[i + k] === x);
    if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "png";
    if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
    if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
    if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
    return null;
  }
  /** Binary data in the row preview: its size, a picture when it is an image, and a download. */
  function binaryValue(c, b64, short) {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const kind = imageType(bytes);
    const size = bytes.length < 1024 ? plural(bytes.length, "byte") : `${(bytes.length / 1024).toFixed(bytes.length < 10240 ? 1 : 0)} KB`;
    const label = el("span", { class: "null", text: `<binary ${size}${kind ? ", " + kind.toUpperCase() + " image" : ""}>` });
    const name = `${T() ? T().tableName + "-" : ""}${c.name}.${kind === "jpeg" ? "jpg" : kind || "bin"}`;
    const save = el("button", { type: "button", class: "btn sm rp-download", onclick: (e) => { e.stopPropagation(); download(name, bytes, kind ? `image/${kind}` : "application/octet-stream"); } }, ico("download"), "Download");
    if (!kind) return el("span", { class: "v rp-binary" }, short.classList.contains("null") ? "" : short, label, save);
    const img = el("img", { class: "rp-img", alt: `${c.name} (${kind.toUpperCase()} image)`, src: `data:image/${kind};base64,${b64}` });
    img.addEventListener("load", () => { label.textContent = `<binary ${size}, ${kind.toUpperCase()} ${img.naturalWidth}×${img.naturalHeight}>`; }, { once: true });
    return el("span", { class: "v rp-binary" }, img, label, save);
  }
  /** A file that isn't loaded yet: one of up to 5 MB comes by itself if the row stays in view, a larger one when asked. */
  function largeValue(dr, c, v) {
    const load = () => wholeCells([[dr.data, c.name]], () => box.isConnected && box.replaceWith(panelValue(dr, { col: c }, cellValue(dr, c.name))));
    const size = v.$studioLarge;
    const box = el("span", { class: "v rp-binary" }, format(c, v),
      size > 5e6 ? el("button", { type: "button", class: "btn sm rp-download", onclick: (e) => { e.stopPropagation(); e.currentTarget.disabled = true; load(); } }, ico("download"), `Load ${mega(size)}`) : null);
    if (size <= 5e6) setTimeout(() => box.isConnected && load(), 300);
    return box;
  }
  /** A value in full: text keeps its line breaks, JSON is indented, timestamps also show UTC. */
  function panelValue(dr, gc, v) {
    const c = gc.col;
    const note = (text) => el("span", { class: "v null", text });
    if (dr.kind === "new" && !(c.name in dr.data)) return note(gc.joined ? "(after saving)" : unsetText(c));
    if (isLarge(v)) return largeValue(dr, c, v);
    if (isBinary(v)) return binaryValue(c, v.$binary, format(c, v));
    if (masked(c, v)) return maskNote();
    if (v === "") return note("(empty string)");
    const d = asDate(c, v);
    if (d) return el("span", { class: "v" }, highlight(localStamp(d)), el("span", { class: "null rp-utc", text: showUtc ? `${localStamp(d, false)} (local, ${tzLabel()})` : `${d.toISOString()} (UTC)` }));
    // an ObjectId starts with the second it was made: show that time, as for timestamps
    if (c.dbType === "objectId" && typeof v === "string" && /^[0-9a-f]{24}$/i.test(v)) {
      const made = new Date(parseInt(v.slice(0, 8), 16) * 1000);
      return el("span", { class: "v" }, highlight(v), el("span", { class: "null rp-utc", title: "The time in the ObjectId: when it was made", text: `made ${localStamp(made)} (${made.toISOString()})` }));
    }
    const isJson = v !== null && v !== undefined && !isBinary(v) && (typeof v === "object" || c.group === "json");
    if (isJson) return longText(el("pre", { class: "v json" }), typeof v === "string" ? prettyJson(v) : JSON.stringify(v, null, 2));
    if (c.fk && dr.kind === "row" && v !== null && v !== undefined) {
      const line = el("span", { class: "null rp-utc rp-fk" });
      fkLabel(c, v, dr).then((label) => { if (label) line.textContent = `→ ${label}`; });
      return el("span", { class: "v" }, format(c, v), line);
    }
    if (typeof v === "string" && v.length > PANEL_TEXT) return longText(el("span", { class: "v" }), v);
    return el("span", { class: "v" }, format(c, v, Infinity));
  }
  const PANEL_TEXT = 50_000;
  /** `text` in `box`; of a very long one the start, and a button for the rest. */
  function longText(box, text) {
    if (text.length <= PANEL_TEXT) { box.append(...[highlight(text)].flat()); return box; }
    const all = el("button", { type: "button", class: "btn sm rp-all", onclick: (e) => { e.stopPropagation(); box.replaceChildren(...[highlight(text)].flat()); } }, `Show all ${text.length.toLocaleString()} characters`);
    box.append(...[highlight(clip(text, PANEL_TEXT))].flat(), all);
    return box;
  }
  const panelFieldEl = (key) => $(`#rp-body .rp-field[data-col="${CSS.escape(key)}"] .rp-edit`);
  function editPanelField(key) {
    const dr = rowAt(panel.r);
    const gc = allGridColumns().find((x) => x.key === key);
    const anchor = panelFieldEl(key);
    if (!dr || !gc || !anchor) return;
    anchor.scrollIntoView({ block: "nearest" });
    editValue(dr, gc, anchor, {
      width: Math.max(260, anchor.offsetWidth),
      refocus: () => panelFieldEl(key)?.focus(),
      onTab: (by) => {
        if (floatingAnchor) return; // the value was not accepted: stay
        const keys = [...document.querySelectorAll("#rp-body .rp-field:not([hidden]) .rp-edit")].map((n) => n.closest(".rp-field").dataset.col);
        const next = keys[keys.indexOf(key) + by];
        if (next) editPanelField(next);
      },
    });
  }
  function wirePanelEditing() {
    const body = $("#rp-body");
    // a button inside a value (Download) does its own thing, not an edit
    const keyAt = (e) => (e.target.closest("button") ? undefined : e.target.closest(".rp-edit")?.closest(".rp-field").dataset.col);
    // Not "click": pressing the mouse saves an open editor, which redraws the fields before the button is released.
    let pressed = null;
    body.addEventListener("mousedown", (e) => { pressed = e.button === 0 ? keyAt(e) : null; });
    body.addEventListener("mouseup", (e) => {
      const key = keyAt(e);
      if (key && key === pressed && !String(window.getSelection())) editPanelField(key); // selecting text to copy is not a click
      pressed = null;
    });
    body.addEventListener("keydown", (e) => {
      if (!e.target.classList.contains("rp-edit") || !["Enter", " ", "F2"].includes(e.key)) return;
      e.preventDefault();
      editPanelField(keyAt(e));
    });
    body.addEventListener("scroll", followAnchor);
  }
  function copyPreviewed(dr) {
    if (cellsOf([dr.data]).some(([row, k]) => isLarge(row[k]))) return wholeCells(cellsOf([dr.data]), () => copyPreviewed(dr));
    const row = Object.fromEntries(allGridColumns().filter((gc) => gc.col).map((gc) => [gc.key, cellValue(dr, gc.key)]).filter(([, v]) => v !== undefined));
    copyText(JSON.stringify(row, null, 2)).then(() => toast("Copied row as JSON"), () => toast("Clipboard is not available here", true));
  }
  function wireRowPanel() {
    const app = $("#app");
    const setWidth = (w) => app.style.setProperty("--panel-w", w + "px");
    if (store.get("panel-w", 0)) setWidth(store.get("panel-w", 0));
    wirePanelEditing();
    $("#preview-btn").onclick = () => togglePanelMode("row");
    $("#info-btn").onclick = () => togglePanelMode("table");
    $("#row-panel").addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || floatingAnchor) return;
      e.preventDefault();
      toggleRowPanel(false);
      $("#grid-wrap").focus({ preventScroll: true });
    });
    $("#panel-resizer").addEventListener("mousedown", (e) => {
      e.preventDefault();
      closeFloating();
      const move = (ev) => { const w = Math.round(Math.min(window.innerWidth / 2, Math.max(260, window.innerWidth - ev.clientX))); setWidth(w); store.set("panel-w", w); };
      const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); if (S.view === "table" && T()) layoutColumns(); };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  }
  /** A click on a header selects the column's loaded rows, for copying; Shift+click stretches it over more columns. */
  function selectColumn(c, extend) {
    const n = gridLayout ? gridLayout.drs.length : 0;
    if (c < 0 || !n) return;
    const from = extend && (S.anchor || S.focus) ? (S.anchor || S.focus).c : c;
    S.anchor = { r: n - 1, c: from };
    S.focus = { r: 0, c }; // the focus goes to the top row
    paintFocus();
    $("#grid-wrap").focus({ preventScroll: true });
  }
  function selectionRange() {
    if (!S.focus || !S.anchor) return null;
    return { r1: Math.min(S.focus.r, S.anchor.r), r2: Math.max(S.focus.r, S.anchor.r), c1: Math.min(S.focus.c, S.anchor.c), c2: Math.max(S.focus.c, S.anchor.c) };
  }

  /* ---------- column widths ---------- */
  const FIT_MIN = 70, FIT_MAX = 480;
  /**
   * Excel's AutoFit: make columns as wide as their header and the longest value loaded, within
   * limits so one long text does not push the rest away. Fits every column, or just `only`.
   */
  function fitColumns(only = null) {
    if (!T() || !S.rows.length && !S.newRows.length) return;
    closeFloating();
    const grid = $("#grid"), wrap = $("#grid-wrap");
    const at = [wrap.scrollLeft, wrap.scrollTop];
    const cols = gridColumns();
    // "the longest value loaded": put every loaded row in the page for the measurement, not just those in view
    if (gridLayout && gridLayout.table === S.table) renderWindow(0, gridLayout.drs.length);
    // let the browser lay the table out at its natural size and read that; nothing is painted in between
    const cells = [...grid.querySelectorAll("colgroup col")];
    cells.forEach((c) => (c.style.width = ""));
    grid.style.width = "max-content";
    grid.classList.add("measuring");
    const natural = [...grid.querySelectorAll("thead th")].slice(1).map((th) => th.getBoundingClientRect().width);
    grid.classList.remove("measuring");
    const widths = (S.widths[S.table] ||= {});
    cols.forEach((gc, i) => { if (!only || gc.key === only) widths[gc.key] = Math.min(FIT_MAX, Math.max(FIT_MIN, Math.ceil(natural[i]) + 1)); });
    store.setEntry(tablesKey("widths"), S.widths, S.table);
    wrap.scrollTo(...at);
    layoutColumns(); // also takes the rows out of view back out of the page
  }
  function resetWidths() {
    delete S.widths[S.table];
    store.setEntry(tablesKey("widths"), S.widths, S.table);
    layoutColumns();
  }
  let resizedAt = 0;
  function resizeHandle(key) {
    return el("span", {
      class: "resize",
      onclick: (e) => e.stopPropagation(),
      title: "Drag to resize, double-click to fit the values",
      ondblclick: (e) => { e.stopPropagation(); fitColumns(key); },
      onmousedown: (e) => {
        e.preventDefault();
        e.stopPropagation();
        const th = e.target.parentElement;
        const startX = e.clientX;
        const startW = th.getBoundingClientRect().width;
        const handle = e.target;
        handle.classList.add("dragging");
        const idx = [...th.parentElement.children].indexOf(th);
        const colEl = $("#grid colgroup").children[idx];
        let moved = false;
        const move = (ev) => {
          moved = true;
          const w = Math.max(70, Math.round(startW + ev.clientX - startX));
          colEl.style.width = w + "px";
          $("#grid").style.width = [...$("#grid colgroup").children].reduce((a, c) => a + parseFloat(c.style.width), 0) + "px";
          (S.widths[S.table] ||= {})[key] = w;
        };
        const up = () => {
          handle.classList.remove("dragging");
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          if (!moved) return; // a plain click: redrawing here would swallow a double-click
          resizedAt = Date.now(); // the click that ends a drag is not a click on the header
          store.setEntry(tablesKey("widths"), S.widths, S.table);
          if ((S.pinned[S.table] || []).length) layoutColumns();
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      },
    });
  }
  function togglePin(key) {
    const pins = S.pinned[S.table] || [];
    S.pinned[S.table] = pins.includes(key) ? pins.filter((k) => k !== key) : [...pins, key];
    store.setEntry(tablesKey("pinned"), S.pinned, S.table);
    S.focus = null;
    S.anchor = null;
    renderGrid();
  }

  /* ---------- selection ---------- */
  let lastToggled = null;
  function toggleRow(ri, shift) {
    if (shift && lastToggled !== null) {
      const [a, b] = [Math.min(lastToggled, ri), Math.max(lastToggled, ri)];
      for (let i = a; i <= b; i++) S.selected.add(i);
    } else if (S.selected.has(ri)) S.selected.delete(ri);
    else S.selected.add(ri);
    lastToggled = ri;
    renderToolbar();
    refreshSelection();
  }
  function toggleAll(on) {
    S.selected = new Set(on ? S.rows.map((_, i) => i) : []);
    renderToolbar();
    refreshSelection();
  }

  /* ---------- popover editors ---------- */
  function closeFloating() {
    if (floatingAnchor?.anchor.getAttribute("aria-expanded") === "true") floatingAnchor.anchor.setAttribute("aria-expanded", "false");
    floatingAnchor = null;
    $("#popover").classList.add("hidden");
    $("#popover").classList.remove("import");
    $("#popover").replaceChildren();
    $("#menu").classList.add("hidden");
    $("#menu").classList.remove("palette");
    $("#menu").replaceChildren();
    document.removeEventListener("mousedown", outsideClose, true);
  }
  function outsideClose(e) {
    if (e.target.closest("#popover, #menu")) return;
    // a press on the picker button that opened the menu: its click closes it (else the click would reopen it)
    const a = floatingAnchor?.anchor;
    if (a && a.getAttribute("aria-haspopup") === "listbox" && a.contains(e.target)) return;
    if (floatingOnClose) floatingOnClose();
    closeFloating();
  }
  let floatingOnClose = null;
  let floatingAnchor = null;
  function place(node, anchor, { width } = {}) {
    node.classList.remove("hidden");
    // a dialog needs a name: its heading, else what opened it
    if (node.getAttribute("role") === "dialog") {
      const head = node.querySelector("h1, h2, h3, .imp-head, legend");
      const label = (head && head.textContent.trim()) || anchor.getAttribute("aria-label") || anchor.title || anchor.textContent.trim();
      node.setAttribute("aria-label", (label || "Details").slice(0, 120));
    }
    if (width) node.style.width = width + "px";
    floatingAnchor = { node, anchor };
    position(node, anchor);
    setTimeout(() => document.addEventListener("mousedown", outsideClose, true), 0);
  }
  function position(node, anchor) {
    const a = anchor.getBoundingClientRect();
    const w = node.offsetWidth, h = node.offsetHeight;
    let left = Math.min(a.left, window.innerWidth - w - 8);
    let top = a.bottom + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, a.top - h - 4);
    node.style.left = Math.max(8, left) + "px";
    node.style.top = top + "px";
  }
  /** Keep an open editor attached to its cell while the grid scrolls; close it once the cell leaves the view. */
  function followAnchor() {
    if (!floatingAnchor || floatingAnchor.node.classList.contains("hidden")) return;
    const { node, anchor } = floatingAnchor;
    const a = anchor.getBoundingClientRect();
    const field = anchor.closest("#rp-body"); // the editor belongs to the row preview, not to the grid
    // menus opened from the toolbar (or the command palette) stay put while the grid scrolls
    if (!field && !anchor.closest("#grid-wrap")) return;
    const v = (field || $("#grid-wrap")).getBoundingClientRect();
    if (!anchor.isConnected || a.bottom < v.top + (field ? 0 : 40) || a.top > v.bottom || a.right < v.left || a.left > v.right) {
      if (floatingOnClose) floatingOnClose();
      closeFloating();
    } else position(node, anchor);
  }

  /**
   * Files of more than 100 KB come without their content, so that a page of them opens at once. Whatever needs it goes
   * through here: `then` runs at once if all of `cells` ([row, column name]…) are whole, and otherwise once they are.
   */
  function wholeCells(cells, then) {
    const missing = new Map();
    for (const [row, key] of cells) if (row && isLarge(row[key])) missing.set(row, [...(missing.get(row) || []), key]);
    if (!missing.size) return then();
    const table = S.table;
    const bytes = [...missing].reduce((n, [row, keys]) => n + keys.reduce((m, k) => m + row[k].$studioLarge, 0), 0);
    if (bytes > LARGE_MAX) { toast(`These files have ${mega(bytes)} together, too much to load at once`, true); return; }
    if (bytes > 2e6) toast(`Loading ${mega(bytes)}…`);
    return loadCells(missing).then(() => { if (S.table === table) return then(); }, (e) => toast(e.message, true));
  }
  /** Without a key they couldn't be asked for later. */
  const largeOver = (t) => (t.primaryKeys.length ? 100_000 : undefined);
  const LARGE_MAX = 100e6;
  const mega = (bytes) => `${(bytes / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`;
  async function loadCells(missing) {
    for (const [row, keys] of missing) {
      const { rows: [now] } = await call("query", { table: S.table, pageIndex: 0, pageSize: 1, filter: eqFilter(T().primaryKeys.map((k) => [k, row[k]])), withDeleted: true, count: false }, { quiet: true });
      if (!now) throw new Error("This row is no longer in the table");
      for (const k of keys) row[k] = now[k];
    }
  }
  /** Loaded cells of all columns of these rows, for wholeCells(). */
  const cellsOf = (rows) => rows.flatMap((row) => Object.keys(row || {}).map((k) => [row, k]));
  const rangeCells = () => { const out = []; forEachCellInSelection((d, g) => out.push([d.data, g.col.name])); return out; };
  function setCell(dr, key, value) {
    // the rows may have been loaded again, or the draft saved, since the editor was opened
    const draft = dr.kind === "new" && !savedDrafts.has(dr.data);
    if (!draft && S.rowsOf !== S.table) return;
    checkpoint();
    if (draft) { dr.data[key] = value; return; }
    const ri = placeOf(dr.kind === "new" ? savedDrafts.get(dr.data) : dr.data);
    if (ri < 0) return;
    const orig = S.rows[ri][key];
    const e = S.edits.get(ri) || {};
    const c = T().columns.find((x) => x.name === key);
    // JSON is compared by value: the editor shows it indented
    const text = c && holdsJson(c) ? (v) => JSON.stringify(exactValue(v)) : asText;
    const same = orig === null || orig === undefined ? value === null || value === undefined : value !== null && value !== undefined && text(orig) === text(value);
    if (same) delete e[key]; else e[key] = value;
    if (Object.keys(e).length) S.edits.set(ri, e); else S.edits.delete(ri);
  }
  /* ---------- review staged changes ---------- */
  /** Every staged change before it is saved: new rows, and each edited cell as old → new, each one revertible. */
  function openReview() {
    const t = T();
    if (!t || !hasPending()) { closeFloating(); return; }
    const pop = $("#popover");
    const colOf = (k) => t.columns.find((c) => c.name === k);
    const short = (v, c) => {
      if (v === null || v === undefined) return el("span", { class: "rv-null", text: v === null ? "NULL" : "default" });
      const s = c && c.group === "datetime" && !Number.isNaN(momentOf(v).getTime()) && c.type !== "date" ? localStamp(momentOf(v)) : asText(v, c);
      if (masked(c, v)) return maskNote();
      return el("span", { class: "rv-val", title: s.length > 120 ? s : null, text: s === "" ? "“”" : s.length > 120 ? s.slice(0, 120) + "…" : s });
    };
    const keyText = (row) => t.primaryKeys.map((k) => (t.primaryKeys.length > 1 ? `${k} ${asText(row[k])}` : asText(row[k]))).join(", ");
    const redraw = () => { render(); openReview(); };
    const items = [];
    S.newRows.forEach((row, ni) => {
      const set = Object.entries(row).filter(([, v]) => v !== undefined);
      items.push(el("div", { class: "rv-row rv-new" },
        el("div", { class: "rv-head" }, el("span", { class: "rv-tag", text: "new" }), el("span", { class: "rv-key", text: `Row ${ni + 1}` }),
          el("button", { type: "button", class: "icon-btn sm", title: "Remove this new row", "aria-label": `Remove new row ${ni + 1}`, onclick: () => { if (waitForSave()) return; S.newRows = S.newRows.filter((r) => r !== row); redraw(); } }, ico("x"))),
        set.length
          ? set.map(([k, v]) => el("div", { class: "rv-cell" }, el("span", { class: "rv-col", text: k }), short(v, colOf(k))))
          : el("div", { class: "rv-cell muted small", text: "No values typed: defaults (and empty text for required text columns)" })));
    });
    [...S.edits.entries()].sort((a, b) => a[0] - b[0]).forEach(([ri, changes]) => {
      const row = S.rows[ri];
      items.push(el("div", { class: "rv-row" },
        el("div", { class: "rv-head" }, el("span", { class: "rv-tag edit", text: "edit" }), el("span", { class: "rv-key", title: keyText(row), text: keyText(row) || `Row ${ri + 1}` })),
        Object.entries(changes).map(([k, v]) => el("div", { class: "rv-cell" },
          el("span", { class: "rv-col", text: k }), short(row[k], colOf(k)), el("span", { class: "rv-arrow", text: "→" }), short(v, colOf(k)),
          el("button", { type: "button", class: "icon-btn sm rv-revert", title: `Put ${k} back`, "aria-label": `Revert ${k} of ${keyText(row)}`, onclick: () => { setCell({ kind: "row", ri, data: row }, k, row[k]); redraw(); } }, ico("undo"))))));
    });
    const edits = [...S.edits.values()].reduce((n, c) => n + Object.keys(c).length, 0);
    const summary = [S.newRows.length ? plural(S.newRows.length, "new row") : null, edits ? `${plural(edits, "changed cell")} in ${plural(S.edits.size, "row")}` : null].filter(Boolean).join(" · ");
    pop.replaceChildren(
      el("div", { class: "pv-body review", role: "dialog", "aria-label": "Staged changes" },
        el("div", { class: "imp-head" }, `${titleOf(t)}: `, el("span", { class: "muted", text: summary })),
        el("div", { class: "rv-list" }, items)),
      el("div", { class: "pv-foot" },
        el("button", { type: "button", class: "btn primary", id: "review-save", onclick: () => { closeFloating(); save(); } }, `Save ${plural(pendingRows(), "row")}`),
        el("button", { type: "button", onclick: () => { if (waitForSave()) return; closeFloating(); resetPending(); render(); } }, "Discard all"),
        el("button", { type: "button", onclick: () => closeFloating() }, el("kbd", {}, "Esc"), "Close")));
    floatingOnClose = null;
    place(pop, $("#review-btn"), { width: Math.min(560, window.innerWidth - 16) });
    $("#review-save").focus();
  }
  function tzLabel() {
    const off = -new Date().getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const a = Math.abs(off);
    return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
  }
  /** A value for a date / datetime-local input: a timestamp in the zone times are shown in; a date as is. */
  function toLocalInput(v, withTime) {
    if (v === null || v === undefined || v === "") return "";
    const d = withTime ? momentOf(v) : new Date(typeof v === "string" && v.length === 10 ? v + "T00:00:00" : v);
    if (Number.isNaN(d.getTime())) return "";
    if (!withTime) return localStamp(d, false).slice(0, 10);
    return localStamp(d).replace(" ", "T");
  }

  /** Cell editor in a popover under the cell (Prisma Studio style). Enter saves, Esc cancels. */
  function beginEdit(r, ci, initialText) {
    const dr = rowAt(r);
    const gc = gridColumns()[ci];
    if (!dr || !gc || !cellEditable(dr, gc)) return;
    S.focus = { r, c: ci };
    S.anchor = null;
    paintFocus(); // scrolls the row into the page first: only rows in view have cells
    const td = document.querySelector(`#grid td[data-r="${r}"][data-c="${ci}"]`);
    if (!td) return;
    editValue(dr, gc, td, {
      initialText,
      refocus: () => $("#grid-wrap").focus({ preventScroll: true }),
      onTab: (by) => moveFocus(0, by),
    });
  }
  /**
   * The value editor, under `anchor`: a grid cell or a field of the row preview.
   * `refocus` puts the keyboard back where editing started, `onTab` moves on to the next value.
   */
  /** `onCommit(value)` replaces staging the value on `dr` (the bulk edit stages it on every selected row). */
  function editValue(dr, gc, anchor, options) {
    if (isLarge(cellValue(dr, gc.col.name))) return wholeCells([[dr.data, gc.col.name]], () => { if (anchor.isConnected) editValue(dr, gc, anchor, options); });
    const { initialText, width, refocus, onTab, onCommit } = options;
    const c = gc.col;
    const current = cellValue(dr, c.name);
    const pop = $("#popover");
    closeFloating();
    let done = false;
    /** `more`: the other columns of a key, [[name, value]…]. */
    const commit = (v, more = []) => { if (done) return; done = true; closeFloating(); if (onCommit) onCommit(v, more); else for (const [k, x] of [[c.name, v], ...more]) setCell(dr, k, x); render(); refocus(); };
    const cancel = () => { if (done) return; done = true; closeFloating(); refocus(); };
    floatingOnClose = null;
    const foot = (...extra) => el("div", { class: "pv-foot" },
      ...extra,
      el("button", { type: "button", onclick: cancel }, el("kbd", {}, "Esc"), "Cancel changes"),
      c.nullable ? el("button", { type: "button", onclick: () => commit(null) }, "Set NULL") : null,
      dr.kind === "new" && hasDefault(c) ? el("button", { type: "button", onclick: () => { done = true; closeFloating(); delete dr.data[c.name]; render(); refocus(); } }, "Use default") : null);

    if (c.group === "boolean" || c.group === "enum") {
      const opts = c.group === "boolean" ? [true, false] : c.enumValues;
      const cur = current === 1 ? true : current === 0 ? false : current;
      const buttons = opts.map((o) => el("button", { type: "button", class: o === cur ? "cur" : "", onclick: () => commit(o) }, String(o)));
      if (c.nullable) buttons.push(el("button", { type: "button", class: cur === null ? "cur" : "", onclick: () => commit(null) }, "NULL"));
      let idx = Math.max(0, buttons.findIndex((b) => b.classList.contains("cur")));
      const list = el("div", { class: "opt-list", role: "listbox", tabindex: "0", onkeydown: (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); buttons[idx].classList.remove("cur"); idx = (idx + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length; buttons[idx].classList.add("cur"); }
        else if (e.key === "Enter") { e.preventDefault(); buttons[idx].click(); }
        else if (e.key === "Escape") { e.preventDefault(); cancel(); }
      } }, buttons);
      pop.replaceChildren(el("div", { class: "pv-body" }, list), foot());
      place(pop, anchor, { width: width || Math.max(220, anchor.offsetWidth) });
      pop.setAttribute("aria-label", `Edit ${c.name}`);
      list.focus();
      return;
    }
    let input;
    let read;
    let saveBtn = null;
    let pick = null;
    const errLine = el("div", { class: "field-err", id: "field-err", "aria-live": "polite" });
    if (c.group === "datetime") {
      const dateOnly = c.type === "date";
      input = el("input", { type: dateOnly ? "date" : "datetime-local", step: "0.001", value: toLocalInput(current, !dateOnly), "aria-label": c.name });
      // a datetime-local value has no zone: read it in the zone it was shown in
      read = () => (input.value ? (dateOnly ? input.value : new Date(input.value + (showUtc ? "Z" : "")).toISOString()) : c.nullable ? null : "");
      pop.replaceChildren(el("div", { class: "pv-body" }, el("div", { class: "small", text: asText(current) || "NULL" }), input,
        el("div", { class: "note", text: dateOnly ? "" : `Editing in ${zoneText()}` }), errLine),
        foot(el("button", { type: "button", onclick: () => commit(dateOnly ? toLocalInput(new Date(), false) : new Date().toISOString()) }, "Now"), el("button", { type: "button", onclick: () => trySave() }, el("kbd", {}, "Enter"), "Save")));
    } else {
      const numeric = c.group === "numeric" && !c.isArray; // an int[] is edited as a list: [1, 2] or {1,2}
      input = numeric
        ? el("input", { type: "text", inputmode: "decimal", autocomplete: "off", spellcheck: "false", "aria-label": c.name, "aria-describedby": "field-err" })
        : el("textarea", { rows: c.group === "json" ? 8 : 1, spellcheck: "false", "aria-label": c.name, "aria-describedby": "field-err" });
      input.value = initialText ?? (c.group === "json" && typeof current === "string" ? prettyJson(current) : asText(current, c));
      // an emptied number means NULL when the column allows it
      read = () => (numeric || c.group === "json" ? (input.value.trim() === "" && c.nullable ? null : numeric ? input.value.trim() : input.value) : input.value);
      const auto = () => { if (!numeric && c.group !== "json") { input.style.height = "auto"; input.style.height = Math.min(300, input.scrollHeight + 2) + "px"; } };
      input.addEventListener("input", () => { auto(); if (errLine.textContent || c.group === "json" || numeric) validate(); });
      saveBtn = el("button", { type: "button", onclick: () => trySave() }, el("kbd", {}, c.group === "json" ? "Ctrl/Cmd+Enter" : "Enter"), "Save");
      if (c.fk && S.tables.get(c.fk.entity)) pick = fkPicker(c, input, dr, (row) => commit(row[c.fk.column], (c.fk.key || [])
        .filter((p) => p.column !== c.name && cellEditable(dr, { key: p.column, col: T().columns.find((x) => x.name === p.column) }))
        .map((p) => [p.column, row[p.references]])));
      const formatBtn = c.group === "json" ? el("button", { type: "button", title: "Indent the JSON (Shift+Alt+F)", onclick: () => formatInput() }, "Format") : null;
      // JSON stored as one quoted string, as Studio up to 2.2.2 did in json columns: offer the JSON inside
      // a list of an enum's values, or a SET: tick them, or type
      const listed = () => { const v = /^\s*\[/.test(input.value) ? jsonValue(input.value) : input.value.replace(/^\s*\{|\}\s*$/g, "").split(",").map((x) => x.trim()).filter(Boolean); return Array.isArray(v) ? v.map(String) : []; };
      const ticks = c.isArray && c.enumValues?.length && c.enumValues.length <= 100
        ? el("div", { class: "opt-ticks", role: "group", "aria-label": `Values of ${c.name}`, onkeydown: (e) => {
          e.stopPropagation();
          if (e.key === "Escape") { e.preventDefault(); cancel(); } else if (e.key === "Enter") { e.preventDefault(); trySave(); }
        } }, c.enumValues.map((v) => el("label", { class: "check" }, el("input", { type: "checkbox", value: v, onchange: (e) => {
          const now = listed();
          input.value = JSON.stringify(!e.target.checked ? now.filter((x) => x !== v) : c.type === "set" ? c.enumValues.filter((x) => x === v || now.includes(x)) : [...now, v]);
          auto();
        } }), v)))
        : null;
      const tick = () => ticks?.querySelectorAll("input").forEach((x) => { x.checked = listed().includes(x.value); });
      tick();
      input.addEventListener("input", tick);
      const inner = holdsJson(c) ? jsonValue(jsonValue(current)) : null;
      const unwrapBtn = inner !== null && typeof inner === "object" && typeof jsonValue(current) === "string"
        ? el("button", { type: "button", title: "The cell holds a string with JSON inside. Replace the string with that JSON.", onclick: () => { input.value = prettyJson(jsonValue(current)); validate(); input.focus(); } }, "Unwrap")
        : null;
      pop.replaceChildren(el("div", { class: "pv-body" }, input, ticks, errLine, pick ? pick.el : null),
        foot(saveBtn, formatBtn, unwrapBtn, numeric || c.group === "json" ? null : el("span", {}, el("kbd", {}, "Shift+Enter"), " newline")));
      setTimeout(auto, 0);
    }
    /** What is wrong with the typed value, shown under the field as you type ("" when it is fine). */
    function problem() {
      const raw = input.value.trim();
      if (c.group === "json") {
        if (!raw) return c.nullable || dr.kind === "new" ? "" : "Enter JSON, such as {} or []";
        if (!holdsJson(c)) return ""; // hstore has its own notation
        try { JSON.parse(raw); return ""; } catch (e) { return "Invalid JSON: " + e.message; }
      }
      // a date with a part missing reads as empty, which would be saved as NULL
      if (c.group === "datetime") return input.validity.badInput ? `Enter the whole date${c.type === "date" ? "" : " and time"}, or clear all of it` : "";
      if (c.group === "numeric" && !c.isArray && !c.hasTransformer) {
        if (!raw) return c.nullable || dr.kind === "new" ? "" : "Enter a number";
        if (!/^[-+]?(\d+(?:\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(raw)) return `“${raw}” is not a number`;
        if ((INT_TYPE.test(c.type) || INT_TYPE.test(c.dbType || "")) && !/^[-+]?\d+$/.test(raw)) return "Enter a whole number";
      }
      return "";
    }
    function validate() {
      const p = problem();
      errLine.textContent = p;
      input.setAttribute("aria-invalid", p ? "true" : "false");
      if (saveBtn) saveBtn.disabled = !!p;
      return !p;
    }
    /** Puts the caret where the JSON stops being valid. */
    function showJsonError() {
      if (c.group !== "json") return;
      try { JSON.parse(input.value); } catch (e) {
        const at = jsonErrorAt(input.value, e.message);
        if (at >= 0) input.setSelectionRange(at, at);
      }
    }
    function formatInput() {
      if (c.group !== "json" || !input.value.trim()) return;
      if (!validate()) { input.focus(); showJsonError(); return; }
      const next = formatJson(input.value.trim());
      if (next !== input.value) {
        // through execCommand when it works, so Ctrl+Z undoes the formatting
        input.focus();
        input.select();
        if (!document.execCommand?.("insertText", false, next)) input.value = next;
      }
      input.setSelectionRange(0, 0);
      input.scrollTop = 0;
      input.focus();
    }
    // Opening an editor and leaving it as it was changes nothing: not a time that is shown the same for
    // two instants (when the clocks go back), and not a new row's default.
    const start = input.value;
    let touched = false;
    input.addEventListener("input", () => { touched = true; if (c.group === "datetime" && errLine.textContent) validate(); });
    const trySave = (leaving = false) => {
      if (initialText === undefined && input.value === start && (!touched || (c.group === "datetime" && !input.validity.badInput))) return onCommit ? commit(current ?? read()) : cancel();
      if (!validate()) {
        if (leaving) toast(`${c.name} was not changed: ${problem()}`, true);
        else { input.focus(); showJsonError(); }
        return;
      }
      commit(read());
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); cancel(); }
      else if (pick && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); pick.move(e.key === "ArrowDown" ? 1 : -1); }
      else if (pick && pick.active() && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); pick.choose(); }
      else if (c.group === "json" && e.shiftKey && e.altKey && e.code === "KeyF") { e.preventDefault(); formatInput(); }
      else if (e.key === "Enter" && (c.group !== "json" ? !e.shiftKey : e.ctrlKey || e.metaKey)) { e.preventDefault(); trySave(); }
      else if (e.key === "Tab") { e.preventDefault(); trySave(); onTab(e.shiftKey ? -1 : 1); }
    });
    floatingOnClose = () => { if (!done) trySave(true); };
    place(pop, anchor, { width: width || Math.max(280, Math.min(460, anchor.offsetWidth + 80)) });
    pop.setAttribute("aria-label", `Edit ${c.name}`);
    input.focus();
    if (initialText !== undefined && input.setSelectionRange) input.setSelectionRange(input.value.length, input.value.length);
    else if (input.select) input.select();
  }
  /** The column that names a row of a table: name, title, label, email…, else its first text column. */
  function labelColumn(t) {
    const text = t.columns.filter((c) => c.group === "string" && !c.isPrimary && !c.isMasked && !c.fk);
    for (const re of [/^(name|title|label|display_?name|full_?name)$/i, /name$|title$/i, /^(email|username|login|slug|code|sku)$/i]) {
      const hit = text.find((c) => re.test(c.name));
      if (hit) return hit;
    }
    return text[0] || null;
  }
  /**
   * Rows of the referenced table under a foreign-key editor, found as you type (by the table's
   * search), so a key can be picked by what the row is called. Arrow keys move, Enter picks.
   */
  function fkPicker(c, input, dr, choose) {
    const current = cellValue(dr, c.name);
    const parts = c.fk.key || [{ column: c.name, references: c.fk.column }];
    const ref = S.tables.get(c.fk.entity);
    const label = labelColumn(ref);
    const list = el("div", { class: "opt-list fk-pick", role: "listbox", "aria-label": `Rows of ${ref.tableName}` });
    const status = el("div", { class: "note fk-note" });
    const box = el("div", { class: "fk-box" }, status, list);
    let rows = [];
    let idx = -1;
    let seq = 0;
    let timer = null;
    const paint = () => [...list.children].forEach((b, i) => { b.classList.toggle("cur", i === idx); b.setAttribute("aria-selected", String(i === idx)); });
    const load = async () => {
      const term = input.value.trim();
      const my = ++seq;
      status.textContent = "Searching…";
      let r;
      try {
        r = await call("query", { table: ref.id, pageIndex: 0, pageSize: 8, count: false, search: term && String(term) !== String(current ?? "") ? term : undefined });
      } catch (e) {
        if (my === seq) status.textContent = e.message;
        return;
      }
      if (my !== seq || !box.isConnected) return;
      rows = r.rows;
      idx = -1;
      list.replaceChildren(...rows.map((row) => {
        const key = parts.map((p) => asText(row[p.references])).join(" · ");
        const now = parts.every((p) => asText(row[p.references]) === asText(cellValue(dr, p.column)));
        const name = label ? row[label.name] : null;
        return el("button", { type: "button", role: "option", class: "fk-opt" + (now ? " now" : ""), title: parts.map((p) => `${ref.tableName}.${p.references} = ${asText(row[p.references])}`).join("\n"), onmousedown: (e) => e.preventDefault(), onclick: () => choose(row) },
          el("span", { class: "fk-key", text: key }),
          el("span", { class: "fk-label", text: name === null || name === undefined ? "" : String(name) }));
      }));
      status.textContent = rows.length ? `${ref.tableName}${label ? ` · ${label.name}` : ""} — ↑↓ to pick` : `No ${ref.tableName} rows match`;
    };
    input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 200); });
    setTimeout(load, 0);
    return {
      el: box,
      active: () => idx >= 0,
      move: (d) => { if (!rows.length) return; idx = idx < 0 ? (d > 0 ? 0 : rows.length - 1) : (idx + d + rows.length) % rows.length; paint(); list.children[idx].scrollIntoView({ block: "nearest" }); },
      choose: () => { if (idx >= 0) choose(rows[idx]); },
    };
  }
  const INT_TYPE = /^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|serial|smallserial|bigserial)$/;
  // re-indents the text without parsing it into values, so big numbers and \u escapes stay exactly as written
  function prettyJson(s) { try { JSON.parse(s); return formatJson(s); } catch { return s; } }
  /** Indents valid JSON text by two spaces, keeping every literal as it is. */
  function formatJson(text) {
    let out = "", ind = 0, inStr = false, esc = false;
    const nl = () => "\n" + "  ".repeat(ind);
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        out += ch;
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
      if (ch === '"') { inStr = true; out += ch; continue; }
      if (ch === "{" || ch === "[") {
        let j = i + 1;
        while (j < text.length && " \t\n\r".includes(text[j])) j++;
        if (text[j] === (ch === "{" ? "}" : "]")) { out += ch + text[j]; i = j; continue; } // {} and [] stay on one line
        ind++;
        out += ch + nl();
        continue;
      }
      if (ch === "}" || ch === "]") { ind--; out += nl() + ch; continue; }
      if (ch === ",") { out += "," + nl(); continue; }
      if (ch === ":") { out += ": "; continue; }
      out += ch;
    }
    return out;
  }
  /** Where JSON.parse stopped, from its message: "position 14" (Chrome) or "line 2 column 6" (Firefox). -1 if it doesn't say. */
  function jsonErrorAt(text, message) {
    const pos = /position (\d+)/.exec(message);
    if (pos) return Math.min(text.length, Number(pos[1]));
    const lc = /line (\d+) column (\d+)/.exec(message);
    if (!lc) return /unexpected end/i.test(message) ? text.length : -1;
    const lines = text.split("\n").slice(0, Number(lc[1]) - 1);
    return Math.min(text.length, lines.reduce((n, l) => n + l.length + 1, 0) + Number(lc[2]) - 1);
  }

  /* ---------- keyboard navigation, copy & paste ---------- */
  function moveFocus(dr, dc, extend = false) {
    const rows = rowCount();
    const cols = gridColumns().length;
    if (!rows || !cols) return;
    if (!S.focus) { S.focus = { r: 0, c: 0 }; paintFocus(); return; }
    if (extend) S.anchor ||= { ...S.focus }; else S.anchor = null;
    S.focus = { r: Math.min(rows - 1, Math.max(0, S.focus.r + dr)), c: Math.min(cols - 1, Math.max(0, S.focus.c + dc)) };
    paintFocus();
  }
  /** Ctrl/⌘+A: every loaded cell. The focus goes to the first cell, so the view goes back to the top-left. */
  function selectAllCells() {
    const rows = rowCount();
    const cols = gridColumns().length;
    if (!rows || !cols) return;
    S.anchor = { r: rows - 1, c: cols - 1 };
    S.focus = { r: 0, c: 0 };
    paintFocus();
  }
  /** Opens what a cell points to: the parent row of a foreign key, the child rows of a relation. */
  function followCell(dr, gc) {
    if (!dr || !gc) return;
    if (gc.rel) {
      if (dr.kind === "row") followRelation(gc.rel, dr.data);
      else toast("Save the row first: a new row has no related rows yet", true);
      return;
    }
    const c = gc.col;
    if (!c || !c.fk) { toast(`${c ? c.name : "This column"} doesn't reference another table`); return; }
    const v = cellValue(dr, c.name);
    if (v === null || v === undefined || v === "") { toast(`${c.name} is empty: it references no ${c.fk.entity} row`); return; }
    followFk(c, v, dr);
  }
  function onGridKey(e) {
    if (S.view !== "table" || !T()) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && letter(e) === "s") { if (hasPending()) { e.preventDefault(); save(); } return; }
    if (mod && !e.shiftKey && letter(e) === "z" && document.activeElement === $("#grid-wrap") && lastSave?.table === S.table && !hasPending()) { e.preventDefault(); undoLastSave(); return; }
    if (document.activeElement !== $("#grid-wrap")) return;
    const k = e.key;
    // undo / redo staged changes; with nothing to undo, Ctrl/Cmd+Z is left to other handlers
    if (mod && !e.altKey && letter(e) === "z" && !e.shiftKey && undoStack.length) { e.preventDefault(); undoStaged(); return; }
    if (mod && !e.altKey && ((letter(e) === "z" && e.shiftKey) || letter(e) === "y") && redoStack.length) { e.preventDefault(); redoStaged(); return; }
    // Ctrl/Cmd+D: fill down, as in spreadsheets (instead of the browser's bookmark)
    if (mod && !e.shiftKey && !e.altKey && letter(e) === "d") { e.preventDefault(); fillDown(); return; }
    if (k === " " && e.shiftKey && !mod) { e.preventDefault(); togglePanelMode("row"); return; }
    // Ctrl+Space selects the focused column, as in spreadsheets
    if (k === " " && e.ctrlKey && !e.shiftKey && !e.altKey && S.focus) { e.preventDefault(); selectColumn(S.focus.c, false); return; }
    const nav = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (nav[k]) { e.preventDefault(); moveFocus(mod ? nav[k][0] * 99999 : nav[k][0], mod ? nav[k][1] * 99999 : nav[k][1], e.shiftKey); return; }
    if (k === "Home") { e.preventDefault(); moveFocus(mod ? -99999 : 0, -99999, e.shiftKey); return; }
    if (k === "End") { e.preventDefault(); moveFocus(mod ? 99999 : 0, 99999, e.shiftKey); return; }
    if (k === "PageDown") { e.preventDefault(); moveFocus(15, 0, e.shiftKey); return; }
    if (k === "PageUp") { e.preventDefault(); moveFocus(-15, 0, e.shiftKey); return; }
    if (mod && !e.shiftKey && !e.altKey && letter(e) === "a") { e.preventDefault(); selectAllCells(); return; }
    if (k === "Escape") { S.focus = null; S.anchor = null; paintFocus(); return; }
    if (!S.focus) return;
    const dr = rowAt(S.focus.r);
    const gc = gridColumns()[S.focus.c];
    if (k === "ContextMenu" || (k === "F10" && e.shiftKey)) {
      e.preventDefault();
      const td = document.querySelector(`#grid td[data-r="${S.focus.r}"][data-c="${S.focus.c}"]`);
      if (td) openCellMenu(S.focus.r, S.focus.c, td);
      return;
    }
    // Ctrl/Cmd+Enter follows the cell's reference, like its arrow button
    if (k === "Enter" && mod) { e.preventDefault(); followCell(dr, gc); return; }
    if (k === "Enter" || k === "F2") { e.preventDefault(); beginEdit(S.focus.r, S.focus.c); return; }
    if (k === " " && !mod && gc && gc.col && gc.col.group === "boolean" && cellEditable(dr, gc)) {
      e.preventDefault();
      const cur = cellValue(dr, gc.col.name);
      setCell(dr, gc.col.name, !isTrue(cur));
      render();
      return;
    }
    if (k === "Delete" || k === "Backspace") {
      e.preventDefault();
      forEachCellInSelection((d, g) => { if (cellEditable(d, g)) setCell(d, g.col.name, g.col.nullable ? null : ""); });
      render();
      return;
    }
    // what the key types: a Khmer or Hindi one can be two characters, while names of keys (Enter, F5) are plain ASCII
    if ((k.length === 1 || /[^\x00-\x7f]/.test(k)) && !mod && !e.altKey && gc && gc.col && !["boolean", "enum", "datetime", "json"].includes(gc.col.group)) {
      e.preventDefault();
      beginEdit(S.focus.r, S.focus.c, k);
    }
  }
  function forEachCellInSelection(fn) {
    const rows = displayRows();
    const cols = gridColumns();
    const range = selectionRange() || (S.focus && { r1: S.focus.r, r2: S.focus.r, c1: S.focus.c, c2: S.focus.c });
    if (!range) return;
    for (let r = range.r1; r <= range.r2; r++) for (let c = range.c1; c <= range.c2; c++) if (rows[r] && cols[c] && cols[c].col) fn(rows[r], cols[c], r, c);
  }
  function rangeAsTsv() {
    const range = selectionRange() || (S.focus && { r1: S.focus.r, r2: S.focus.r, c1: S.focus.c, c2: S.focus.c });
    if (!range) return null;
    const rows = displayRows();
    const cols = gridColumns();
    const lines = [];
    for (let r = range.r1; r <= range.r2; r++) {
      const vals = [];
      for (let c = range.c1; c <= range.c2; c++) vals.push(cols[c].col ? cellValue(rows[r], cols[c].col.name) : null);
      // one cell alone is copied as it is, to paste anywhere
      if (range.r1 === range.r2 && vals.length === 1) return tsvEscape(asText(vals[0]));
      lines.push(vals.map((v) => tsvCell(v, asText(v))).join("\t"));
    }
    return lines.join("\n");
  }
  const rowsAsTsv = (objs) => objs.map((o) => dataColumns().map((c) => tsvCell(o[c.name])).join("\t")).join("\n");
  function onCopy(e) {
    if (S.view !== "table" || document.activeElement !== $("#grid-wrap")) return;
    const ticked = S.selected.size && !selectionRange() && (!S.focus || S.focus === S.tickedAt) ? selectedRowObjects() : [];
    const cells = ticked.length ? cellsOf([...S.selected].map((ri) => S.rows[ri])) : rangeCells();
    if (cells.some(([row, k]) => isLarge(row[k]))) {
      e.preventDefault();
      return wholeCells(cells, () => copyText(ticked.length ? rowsAsTsv(selectedRowObjects()) : rangeAsTsv()).then(() => toast("Copied"), () => toast("Clipboard is not available here", true)));
    }
    const text = ticked.length ? rowsAsTsv(ticked) : rangeAsTsv();
    if (text === null) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
    toast(ticked.length ? `Copied ${plural(ticked.length, "row")}` : "Copied");
  }
  /** Copies the top cell of each selected column into the selected cells below it, as staged edits. */
  function fillDown() {
    if (isReadOnly()) return;
    const range = selectionRange();
    if (!range || range.r2 === range.r1) { toast("Select the value and the cells below it (Shift+↓), then fill down"); return; }
    const rows = displayRows();
    const cols = gridColumns();
    const above = cols.slice(range.c1, range.c2 + 1).filter((g) => g.col && rows[range.r1]).map((g) => [rows[range.r1].data, g.col.name]);
    if (above.some(([row, k]) => isLarge(row[k]))) return wholeCells(above, fillDown);
    let n = 0;
    for (let c = range.c1; c <= range.c2; c++) {
      const gc = cols[c];
      const top = rows[range.r1];
      if (!gc || !gc.col || !top) continue;
      const v = cellValue(top, gc.col.name);
      if (v === undefined) continue; // an unset cell of a new row: nothing to copy
      for (let r = range.r1 + 1; r <= range.r2; r++) {
        const dr = rows[r];
        if (!dr || !cellEditable(dr, gc)) continue;
        setCell(dr, gc.col.name, v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v);
        n++;
      }
    }
    render();
    toast(n ? `Filled ${plural(n, "cell")} — review and save` : "Nothing to fill: those cells can't be edited");
  }
  /**
   * Pastes tab-separated text (from a spreadsheet, or "Copy as TSV") at the focused cell.
   * - A first line naming grid columns is a header: values then go to those columns by name.
   * - Pasted into a draft row, each line fills a draft row, adding drafts as needed, so a
   *   paste never spills into saved rows. Empty cells leave the draft's column unset, and with
   *   a header, generated and managed columns are skipped, so copied rows insert as new ones.
   * - Over saved rows, lines past the loaded rows are not pasted and the toast says so.
   */
  function onPaste(e) {
    if (S.view !== "table" || document.activeElement !== $("#grid-wrap") || !S.focus || isReadOnly()) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    let grid = parseTsv(text.replace(/\r?\n$/, ""));
    const cols = gridColumns();
    const byName = new Map(cols.filter((gc) => gc.col && !gc.joined).map((gc) => [gc.col.name, gc]));
    const header = grid.length > 1 && grid[0].length > 1 && grid[0].every((h) => byName.has(h)) ? grid[0].map((h) => byName.get(h)) : null;
    if (header) grid = grid.slice(1);
    const colAt = (dx) => (header ? header[dx] : cols[S.focus.c + dx]);
    const intoDrafts = rowAt(S.focus.r)?.kind === "new";
    if (intoDrafts) {
      const extra = S.focus.r + grid.length - S.newRows.length;
      if (extra > 0) S.newRows.splice(S.newRows.length, 0, ...Array.from({ length: extra }, () => ({})));
    }
    const rows = displayRows();
    let n = 0;
    let skipped = 0;
    const apply = (dr, gc, raw, quoted = false) => {
      if (!dr || !gc || !gc.col || !cellEditable(dr, gc)) return;
      if (dr.kind === "new" && ((raw === "" && !(quoted && gc.col.group === "string")) || (header && gc.col.isManaged))) { if (raw !== "") skipped++; return; }
      // a bare empty cell is a copied NULL; "" is empty text
      setCell(dr, gc.col.name, gc.col.nullable && (quoted ? raw === "" && gc.col.group !== "string" : raw === "NULL" || raw === "") ? null : raw);
      n++;
    };
    let dropped = 0;
    if (!header && grid.length === 1 && grid[0].length === 1 && selectionRange()) forEachCellInSelection((dr, gc) => apply(dr, gc, grid[0][0]));
    else grid.forEach((line, dy) => {
      const dr = rows[S.focus.r + dy];
      if (!dr || (intoDrafts && dr.kind !== "new")) { dropped++; return; }
      line.forEach((raw, dx) => apply(dr, colAt(dx), raw, wasQuoted(line, dx)));
    });
    render();
    const parts = [];
    if (n) parts.push(intoDrafts ? `Pasted ${plural(grid.length - dropped, "new row")}` : `Pasted into ${plural(n, "cell")}`);
    if (skipped) parts.push(`${plural(skipped, "generated value")} left to the database`);
    if (dropped) parts.push(`${plural(dropped, "line")} past the loaded rows not pasted`);
    if (parts.length) toast(parts.join(" · ") + (n ? " — review and save" : ""), !!dropped && !n);
  }

  /* ---------- copy as ---------- */
  const dataColumns = () => [...orderedColumns(T()), ...joinedColumns()];
  function selectedRowObjects() {
    const cols = dataColumns();
    return [...S.selected].sort((a, b) => a - b).map((ri) => Object.fromEntries(cols.map((c) => [c.name, cellValue({ kind: "row", ri, data: S.rows[ri] }, c.name) ?? null])));
  }
  /** INSERT statements for the selected rows, written by the server in the database's own dialect. */
  async function copyAsSql() {
    closeFloating();
    const keys = [...S.selected].sort((a, b) => a - b).map((ri) => pkOf(S.rows[ri]));
    let r;
    try {
      r = await call("rows-sql", { table: S.table, rows: keys });
    } catch (e) {
      toast(e.message, true);
      return;
    }
    copyText(r.sql).then(() => toast(`Copied ${plural(r.rows, "row")} as SQL INSERT`), () => toast("Clipboard is not available here", true));
  }
  function copyAs(format) {
    if (format === "sql") return copyAsSql();
    const cells = cellsOf([...S.selected].map((ri) => S.rows[ri]));
    if (cells.some(([row, k]) => isLarge(row[k]))) { closeFloating(); return wholeCells(cells, () => copyAs(format)); }
    const objs = selectedRowObjects();
    const cols = dataColumns().map((c) => c.name);
    let text;
    if (format === "json") {
      const json = T().columns.filter(holdsJson).map((c) => c.name);
      text = stringifyExact(objs.map((o) => ({ ...o, ...Object.fromEntries(json.filter((k) => k in o).map((k) => [k, exactValue(o[k])])) })), 2);
    }
    else if (format === "csv") text = toCsv(cols, objs);
    else if (format === "tsv") text = [cols.join("\t"), ...objs.map((o) => cols.map((c) => tsvCell(o[c])).join("\t"))].join("\n");
    else text = [`| ${cols.join(" | ")} |`, `| ${cols.map(() => "---").join(" | ")} |`, ...objs.map((o) => `| ${cols.map((c) => cellText(o[c]).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`)].join("\n");
    closeFloating();
    copyText(text).then(() => toast(`Copied ${plural(objs.length, "row")} as ${format.toUpperCase()}`), () => toast("Clipboard is not available here", true));
  }
  function openCopyMenu() {
    const m = $("#menu");
    m.replaceChildren(el("div", { class: "m-items", role: "menu", "aria-label": "Copy selected rows as" },
      [["csv", "CSV"], ["json", "JSON"], ["markdown", "Markdown"], ["tsv", "TSV (spreadsheet)"], ...(!isMongo() && T().primaryKeys.length ? [["sql", "SQL INSERT"]] : [])].map(([f, label]) => el("button", { class: "m-item", role: "menuitem", onclick: () => copyAs(f) }, ico("copy"), label))));
    place(m, $("#copy-btn"), { width: 220 });
  }

  /* ---------- edit selected rows ---------- */
  /** Pick a column, then one value (with that column's own editor) is staged on every selected row. */
  function bulkEdit() {
    if (isReadOnly() || !S.selected.size) return;
    const btn = $("#bulk-edit-btn");
    const rows = [...S.selected].sort((a, b) => a - b);
    const chosen = rows.map((ri) => S.rows[ri]); // the rows themselves: their places may change while this is open
    const sample = { kind: "row", ri: rows[0], data: S.rows[rows[0]] };
    const cols = allGridColumns().filter((gc) => gc.col && cellEditable(sample, gc) && !gc.col.isPrimary);
    openSearchMenu(btn, `Column to set in ${plural(rows.length, "row")}…`, cols.map((gc) => ({
      label: gc.col.name,
      hint: gc.col.dbType || gc.col.type,
      icon: gc.col.fk ? "link" : "db",
      onSelect: () => {
        const values = new Set(rows.map((ri) => { const v = cellValue({ kind: "row", ri, data: S.rows[ri] }, gc.col.name); return isLarge(v) ? ri : asText(v, gc.col); }));
        // one shared value is the starting point; mixed values start from the first row's
        editValue(sample, gc, btn, {
          width: 320,
          refocus: () => $("#grid-wrap").focus({ preventScroll: true }),
          onTab: () => undefined,
          onCommit: (v, more) => {
            for (const data of chosen) if (data) for (const [k, x] of [[gc.col.name, v], ...more]) setCell({ kind: "row", data }, k, x);
            toast(`${gc.col.name} staged in ${plural(rows.length, "row")}${values.size > 1 ? " (they had different values)" : ""}. Save to apply.`);
          },
        });
        $("#popover").prepend(el("div", { class: "bulk-head" }, el("b", { text: gc.col.name }), ` in ${plural(rows.length, "selected row")}`,
          el("span", { class: "muted", text: values.size > 1 ? ` · now ${values.size} different values` : "" })));
      },
    })));
  }

  /* ---------- compare two rows ---------- */
  /** The two selected rows column by column (staged edits included), with the differences marked. */
  function openCompare(onlyDiff = store.get("compare-only-diff", false)) {
    const t = T();
    const [a, b] = [...S.selected].sort((x, y) => x - y);
    if (b === undefined) return;
    const cells = cellsOf([S.rows[a], S.rows[b]]);
    if (cells.some(([row, k]) => isLarge(row[k]))) return wholeCells(cells, () => openCompare(onlyDiff));
    const pop = $("#popover");
    const cols = dataColumns();
    const val = (ri, c) => cellValue({ kind: "row", ri, data: S.rows[ri] }, c.name);
    const same = (x, y) => (x === null || x === undefined ? y === null || y === undefined : y !== null && y !== undefined && asText(x) === asText(y));
    const label = (ri) => t.primaryKeys.map((k) => `${k} = ${asText(S.rows[ri][k])}`).join(", ") || `Row ${ri + 1}`;
    const diffs = cols.filter((c) => !same(val(a, c), val(b, c)));
    const shown = onlyDiff ? diffs : cols;
    const show = (v, c) => (v === null || v === undefined ? el("span", { class: "cmp-null", text: "NULL" }) : masked(c, v) ? maskNote() : el("span", { class: "cmp-val", text: c.group === "datetime" && c.type !== "date" && !Number.isNaN(new Date(v).getTime()) ? localStamp(new Date(v)) : asText(v, c) }));
    const toggle = el("input", { type: "checkbox", id: "compare-only", checked: onlyDiff, onchange: (e) => { store.set("compare-only-diff", e.target.checked); openCompare(e.target.checked); } });
    pop.replaceChildren(el("div", { class: "pv-body compare", role: "dialog", "aria-label": "Compare two rows" },
      el("div", { class: "imp-head" }, `${titleOf(t)}: `, el("span", { class: "muted", id: "compare-summary", text: diffs.length ? `${plural(diffs.length, "column")} ${diffs.length === 1 ? "differs" : "differ"}` : "the rows are the same" })),
      el("label", { class: "check" }, toggle, " Only the columns that differ"),
      el("div", { class: "cmp-wrap" }, el("table", { class: "cmp", id: "compare-table" },
        el("thead", {}, el("tr", {}, el("th", { text: "column" }), el("th", { title: label(a), text: label(a) }), el("th", { title: label(b), text: label(b) }))),
        el("tbody", {}, shown.map((c) => el("tr", { class: diffs.includes(c) ? "diff" : "" },
          el("th", { scope: "row", title: c.dbType || c.type, text: c.name }), el("td", {}, show(val(a, c), c)), el("td", {}, show(val(b, c), c)))))))),
      el("div", { class: "pv-foot" }, el("button", { type: "button", onclick: () => closeFloating() }, el("kbd", {}, "Esc"), "Close")));
    floatingOnClose = null;
    place(pop, $("#compare-btn"), { width: Math.min(640, window.innerWidth - 16) });
    toggle.focus();
  }

  /* ---------- duplicate rows ---------- */
  /** Selected rows become draft rows. Keys, generated and managed columns are left to the database. */
  function duplicateSelected() {
    if (isReadOnly() || !S.selected.size) return;
    const skip = (c) => c.isPrimary || c.isGenerated || c.isManaged || c.isInsertable === false;
    const cols = T().columns.filter((c) => !skip(c));
    const cells = [...S.selected].flatMap((ri) => cols.map((c) => [S.rows[ri], c.name]));
    if (cells.some(([row, k]) => isLarge(row[k]))) return wholeCells(cells, duplicateSelected);
    const drafts = [...S.selected].sort((a, b) => a - b).map((ri) => {
      const dr = { kind: "row", ri, data: S.rows[ri] };
      const out = {};
      for (const c of cols) {
        const v = cellValue(dr, c.name);
        if (v !== undefined) out[c.name] = v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v;
      }
      return out;
    });
    checkpoint();
    S.newRows.unshift(...drafts);
    S.selected.clear();
    S.focus = { r: 0, c: 0 };
    S.anchor = null;
    render();
    $("#grid-wrap").scrollTo({ top: 0 });
    $("#grid-wrap").focus({ preventScroll: true });
    toast(`Duplicated ${plural(drafts.length, "row")} as drafts. Review them, then save.`);
  }

  /* ---------- show / hide columns ---------- */
  function setHidden(keys) {
    if (keys.length) S.hidden[S.table] = keys;
    else delete S.hidden[S.table];
    store.setEntry(tablesKey("hidden"), S.hidden, S.table);
    S.focus = null;
    S.anchor = null;
    renderToolbar();
    renderGrid();
  }
  function openColumnsMenu() {
    const all = allGridColumns();
    const m = $("#menu");
    const label = (gc) => (gc.col ? gc.col.name : gc.rel.name);
    // wide tables get a filter box; it survives redraws (and keeps focus) because only the list is rebuilt
    const find = all.length > 8 ? el("input", { type: "text", id: "columns-find", placeholder: "Find a column", "aria-label": "Find a column", autocomplete: "off", spellcheck: "false" }) : null;
    const listBox = el("div", { class: "m-list" });
    const head = el("div", { class: "m-group" });
    const actions = el("div", { class: "m-list" });
    const matches = () => {
      const q = find ? find.value.trim().toLowerCase() : "";
      return q ? all.filter((gc) => label(gc).toLowerCase().includes(q)) : all;
    };
    const draw = () => {
      const hidden = hiddenKeys().filter((k) => all.some((c) => c.key === k));
      const shown = matches();
      const filtered = shown.length < all.length;
      head.textContent = hidden.length ? `${hidden.length} of ${all.length} columns hidden` : "Columns";
      listBox.replaceChildren(...(shown.length ? shown.map((gc) => el("label", { class: "m-item m-check" },
          el("input", { type: "checkbox", checked: !hidden.includes(gc.key), "aria-label": `Show ${gc.col ? gc.col.name : gc.rel.name}`, onchange: (e) => {
            const next = e.target.checked ? hidden.filter((k) => k !== gc.key) : [...hidden, gc.key];
            if (next.length >= all.length) { e.target.checked = true; toast("At least one column has to stay visible", true); return; }
            setHidden(next);
            draw();
          } }),
          el("span", { text: gc.col ? gc.col.name : gc.rel.name }),
          el("span", { class: "hint", text: gc.joined ? `joined · ${gc.col.dbType || gc.col.type}` : gc.col ? (gc.col.dbType || gc.col.type) : `› ${gc.rel.target}` })))
        : [el("div", { class: "m-empty", text: "No column matches" })]));
      actions.replaceChildren(...[
        filtered && shown.length ? el("button", { class: "m-item", id: "columns-only", onclick: () => { setHidden(all.filter((gc) => !shown.includes(gc)).map((gc) => gc.key)); draw(); find.focus(); } }, ico("eye"), el("span", { text: `Show only ${shown.length === 1 ? "this column" : `these ${shown.length} columns`}` })) : null,
        el("button", { class: "m-item", disabled: !hidden.length, onclick: () => { setHidden([]); draw(); } }, ico("eye"), el("span", { text: "Show all columns" })),
        el("div", { class: "m-sep" }),
        el("div", { class: "m-group", text: Array.isArray(S.colOrder[S.table]) ? "Order: custom (dragged)" : "Order (or drag the headers)" }),
        el("div", { class: "m-list", role: "radiogroup", "aria-label": "Column order" }, [["az", "Key first, then A–Z"], ["entity", "As declared in the entity"]].map(([v, label]) => {
          const on = v === "entity" ? S.colOrder[S.table] === "entity" : S.colOrder[S.table] === undefined;
          return el("button", { class: "m-item", role: "radio", "aria-checked": String(on), onclick: () => { setColumnOrder(v === "entity" ? "entity" : null); draw(); } },
            el("span", { class: "m-radio", "aria-hidden": "true", text: on ? "●" : "○" }), el("span", { text: label }));
        })),
        el("button", { class: "m-item", disabled: !Object.keys(S.widths[S.table] || {}).length, onclick: () => { closeFloating(); resetWidths(); } }, ico("fitcols"), el("span", { text: "Reset column widths" })),
      ].filter(Boolean));
    };
    if (find) {
      find.addEventListener("input", draw);
      find.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || !find.value) return;
        e.preventDefault();
        e.stopPropagation(); // first Escape clears the box, the next closes the menu
        find.value = "";
        draw();
      });
    }
    m.replaceChildren(find ? el("div", { class: "m-search" }, ico("search"), find) : "", el("div", { class: "m-items" },
      head,
      canJoin() && joinableRelations(T()).length ? el("button", { class: "m-item", onclick: () => openJoinMenu() }, ico("link"), el("span", { text: "Join related columns…" }), el("span", { class: "hint", text: joinKeys().length ? `${joinKeys().length} joined` : "LEFT JOIN" })) : null,
      canJoin() && joinableRelations(T()).length ? el("div", { class: "m-sep" }) : null,
      listBox,
      el("div", { class: "m-sep" }),
      actions));
    draw();
    floatingOnClose = null;
    place(m, $("#columns-btn"), { width: 320 });
    if (find) find.focus();
  }

  /**
   * Pick columns of related rows to show beside each row (user LEFT JOIN role → role.name).
   * Relations expand into their table's columns, and into their own to-one relations,
   * up to three relations deep.
   */
  function openJoinMenu() {
    const t = T();
    const m = $("#menu");
    const open = new Set(joinedColumns().flatMap((c) => c.joined.steps.map((_, i, a) => a.slice(0, i + 1).join("."))));
    let query = "";
    const draw = () => {
      const keys = joinKeys();
      const q = query.trim().toLowerCase();
      const rows = [];
      const walk = (table, prefix, depth) => {
        for (const r of joinableRelations(table)) {
          const target = S.tables.get(r.target);
          if (!target) continue;
          const path = prefix ? `${prefix}.${r.name}` : r.name;
          const expanded = open.has(path) || !!q;
          const cols = orderedColumns(target).filter((c) => !q || `${path}.${c.name}`.toLowerCase().includes(q) || target.tableName.toLowerCase().includes(q));
          if (q && !cols.length && depth >= MAX_JOIN_DEPTH) continue;
          rows.push(el("button", { class: "m-item jn-rel", style: { paddingLeft: 10 + (depth - 1) * 16 + "px" }, "aria-expanded": String(expanded),
            onclick: () => { if (open.has(path)) open.delete(path); else open.add(path); draw(); } },
            ico("chevron", expanded ? "open" : ""), el("span", { text: path }),
            el("span", { class: "hint", text: `${r.kind === "many-to-one" ? "n:1" : "1:1"} › ${target.tableName}` })));
          if (!expanded) continue;
          for (const c of cols) {
            const key = `${path}.${c.name}`;
            const on = keys.includes(key);
            rows.push(el("label", { class: "m-item m-check", style: { paddingLeft: 26 + (depth - 1) * 16 + "px" } },
              el("input", { type: "checkbox", checked: on, "aria-label": `Show ${key}`, onchange: (e) => {
                if (e.target.checked && keys.length >= MAX_JOINED) { e.target.checked = false; toast(`At most ${MAX_JOINED} joined columns`, true); return; }
                setJoins(e.target.checked ? [...keys, key] : keys.filter((k) => k !== key));
                draw();
              } }),
              el("span", { text: c.name }),
              el("span", { class: "hint", text: c.dbType || c.type })));
          }
          if (depth < MAX_JOIN_DEPTH) walk(target, path, depth + 1);
        }
      };
      walk(t, "", 1);
      const search = el("input", { type: "text", class: "jn-search", placeholder: "Filter relations and columns", "aria-label": "Filter relations and columns", value: query, autocomplete: "off",
        oninput: (e) => { query = e.target.value; draw(); const s = m.querySelector(".jn-search"); s.focus(); s.setSelectionRange(s.value.length, s.value.length); } });
      m.replaceChildren(el("div", { class: "m-items jn" },
        el("button", { class: "m-item", onclick: () => openColumnsMenu() }, ico("prev"), el("span", { text: "Columns" })),
        el("div", { class: "m-group", text: "Join related columns", title: `${t.tableName} LEFT JOIN its many-to-one and one-to-one relations` }),
        search,
        rows.length ? rows : el("div", { class: "m-empty", text: q ? "Nothing matches" : `${t.tableName} has no many-to-one or one-to-one relations` }),
        el("div", { class: "m-sep" }),
        el("div", { class: "note jn-note", text: "Joined columns are read-only. Rows without a related row stay, showing NULL. Sort, filter and search work on them too." }),
        el("button", { class: "m-item", disabled: !keys.length, onclick: () => { setJoins([]); draw(); } }, ico("x"), el("span", { text: "Remove all joined columns" }))));
    };
    draw();
    floatingOnClose = null;
    place(m, $("#columns-btn"), { width: 360 });
  }

  /* ---------- saved views (filter, sort, search and hidden columns, per table) ---------- */
  const clone = (v) => JSON.parse(JSON.stringify(v));
  /** As stored now: another tab may have saved one. */
  const savedViews = () => (S.views = store.get(tablesKey("views"), S.views))[S.table] || [];
  const viewKey = (v) => JSON.stringify([v.filter || emptyGroup(), v.sort || [], v.search || "", [...(v.hidden || [])].sort(), [...(v.joins || [])].sort()]);
  const currentView = () => ({ filter: S.filter, sort: S.sort, search: S.search, hidden: hiddenKeys(), joins: joinKeys() });
  const activeView = () => { const k = viewKey(currentView()); return savedViews().find((v) => viewKey(v) === k) || null; };
  const isDefaultView = () => viewKey(currentView()) === viewKey({});
  function describeView(v) {
    const parts = [];
    const n = (v.filter && v.filter.filters.length) || 0;
    if (n) parts.push(plural(n, "filter"));
    if (v.sort && v.sort.length) parts.push("sorted");
    if (v.search) parts.push("search");
    if (v.joins && v.joins.length) parts.push(`${v.joins.length} joined`);
    if (v.hidden && v.hidden.length) parts.push(`${v.hidden.length} hidden`);
    return parts.join(" · ") || "all rows";
  }
  function storeViews(list) {
    if (list.length) S.views[S.table] = list;
    else delete S.views[S.table];
    store.setEntry(tablesKey("views"), S.views, S.table);
    renderToolbar();
  }
  /** Name the current view in a popover anchored to the Views button (Enter saves, Esc cancels). */
  function saveCurrentView() {
    const active = activeView();
    const pop = $("#popover");
    closeFloating();
    const input = el("input", { type: "text", value: active ? active.name : "", placeholder: "View name", "aria-label": "View name", maxlength: "80", autocomplete: "off" });
    const btn = el("button", { type: "button", class: "btn primary", id: "view-save" });
    const sync = () => {
      const name = input.value.trim();
      btn.textContent = savedViews().some((v) => v.name === name) ? "Replace view" : "Save view";
      btn.disabled = !name;
    };
    const submit = () => {
      const name = input.value.trim();
      if (!name) return;
      const list = savedViews().filter((v) => v.name !== name);
      list.push({ name, ...clone(currentView()) });
      list.sort((a, b) => a.name.localeCompare(b.name));
      closeFloating();
      storeViews(list);
      toast(`Saved view “${name}”`);
    };
    btn.onclick = submit;
    input.addEventListener("input", sync);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
      else if (e.key === "Escape") { e.preventDefault(); closeFloating(); }
    });
    pop.replaceChildren(
      el("div", { class: "pv-body" },
        el("div", { class: "imp-head", text: active ? `Update “${active.name}” or save a copy` : `Save this view of ${titleOf(T())}` }),
        input,
        el("div", { class: "note", text: `Keeps: ${describeView(currentView())}.` })),
      el("div", { class: "pv-foot" }, el("button", { type: "button", class: "btn", onclick: () => closeFloating() }, "Cancel"), btn));
    sync();
    floatingOnClose = null;
    place(pop, $("#views-btn"), { width: 320 });
    input.focus();
    input.select();
  }
  function applyView(v) {
    if (!confirmDiscard()) return;
    if (canJoin()) storeJoins(S.table, v.joins || []);
    const keys = new Set(allGridColumns().map((c) => c.key));
    const hidden = (v.hidden || []).filter((k) => keys.has(k));
    if (hidden.length) S.hidden[S.table] = hidden;
    else delete S.hidden[S.table];
    store.setEntry(tablesKey("hidden"), S.hidden, S.table);
    S.filter = clone(v.filter || emptyGroup());
    S.sort = clone(v.sort || []);
    S.search = v.search || "";
    S.page = 0;
    resetPending();
    pillsFromFilter();
    syncSearchUi();
    writeHash(true);
    renderFilterBar();
    load();
  }
  function openViewsMenu() {
    const m = $("#menu");
    const draw = () => {
      const list = savedViews();
      const active = activeView();
      m.replaceChildren(el("div", { class: "m-items" },
        el("div", { class: "m-group", text: list.length ? `Saved views · ${titleOf(T())}` : `No saved views for ${titleOf(T())} yet` }),
        list.map((v) => el("div", { class: "m-row" },
          el("button", { class: "m-item" + (v.name === active?.name ? " cur" : ""), title: `Apply “${v.name}”`, onclick: () => { closeFloating(); applyView(v); } },
            ico(v.name === active?.name ? "check" : "bookmark"), el("span", { text: v.name }), el("span", { class: "hint", text: describeView(v) })),
          el("button", { class: "icon-btn bare", title: `Delete view “${v.name}”`, "aria-label": `Delete view ${v.name}`, onclick: () => { storeViews(savedViews().filter((x) => x.name !== v.name)); draw(); } }, ico("x")))),
        el("div", { class: "m-sep" }),
        el("button", { class: "m-item", onclick: () => { closeFloating(); saveCurrentView(); } }, ico("plus"), el("span", { text: active ? `Update “${active.name}”…` : "Save current view…" })),
        el("button", { class: "m-item", disabled: isDefaultView(), onclick: () => { closeFloating(); applyView({}); } }, ico("x"), el("span", { text: "Reset to all rows and columns" }))));
    };
    draw();
    floatingOnClose = null;
    place(m, $("#views-btn"), { width: 340 });
  }

  /* ---------- more options (the Studio views) ---------- */
  function openMoreMenu() {
    const items = [
      ["table", "grid", "Tables", true],
      ["visualizer", "diagram", "Visualizer", true],
      ["objects", "cube", "Objects", S.caps.dbObjects],
      ["console", "terminal", "Console", true],
      ["sql", "code", isMongo() ? "Query" : "SQL", S.caps.sqlEditor],
      ["queries", "activity", "Queries", S.caps.insights],
    ].filter((i) => i[3]);
    $("#menu").replaceChildren(el("div", { class: "m-items tall", role: "menu" },
      el("div", { class: "m-group", text: "Studio" }),
      items.map(([view, icon, label]) => el("button", {
        class: "m-item" + (S.view === view ? " cur" : ""), role: "menuitem", "data-view": view, "aria-current": S.view === view ? "page" : null,
        onclick: () => { closeFloating(); setView(view); },
      }, ico(icon), el("span", { text: label }), S.view === view ? ico("check", "m-cur-ico") : null)),
      el("div", { class: "m-sep" }),
      el("button", { class: "m-item", role: "menuitem", id: "palette-item", onclick: () => { closeFloating(); openPalette(); } },
        ico("search"), el("span", { text: "Jump to…" }), el("kbd", { class: "m-kbd", text: `${MOD_KEY}+K` })),
      el("div", { class: "m-group", text: "Display" }),
      (() => {
        const on = $("#app").classList.contains("dense");
        return el("button", {
          class: "m-item", role: "menuitemcheckbox", "aria-checked": String(on), id: "dense-toggle",
          title: "Shorter rows in the table grid, to see more at once",
          onclick: () => { closeFloating(); setDenseRows(!on); },
        }, ico("grid"), el("span", { text: "Compact rows" }), on ? ico("check", "m-cur-ico") : null);
      })(),
      el("button", {
        class: "m-item", role: "menuitemcheckbox", "aria-checked": String(showUtc), id: "utc-toggle",
        title: showUtc ? "Times are shown and edited in UTC" : `Times are shown and edited in local time (${tzLabel()})`,
        onclick: () => { closeFloating(); setShowUtc(!showUtc); toast(showUtc ? "Times are shown in UTC" : `Times are shown in local time (${tzLabel()})`); },
      }, ico("clock"), el("span", { text: "Show times in UTC" }), showUtc ? ico("check", "m-cur-ico") : null),
      S.view === "table" && canHideDeleted() ? el("button", {
        class: "m-item", role: "menuitemcheckbox", "aria-checked": String(showsDeleted()), id: "deleted-toggle",
        onclick: () => { closeFloating(); setShowDeleted(!showsDeleted()); },
      }, ico("eye"), el("span", { text: "Show soft-deleted rows" }), showsDeleted() ? ico("check", "m-cur-ico") : null) : null,
      S.meta.readOnly ? null : el("button", {
        class: "m-item", role: "menuitemcheckbox", "aria-checked": String(isLocked()), id: "lock-toggle",
        title: "Make the tables read-only in this browser, so nothing is changed by accident",
        onclick: () => { closeFloating(); setLocked(!isLocked()); },
      }, ico("key"), el("span", { text: "Lock edits" }), isLocked() ? ico("check", "m-cur-ico") : el("span", { class: "hint", text: "this database" })),
      el("div", { class: "m-sep" }),
      el("button", { class: "m-item", role: "menuitem", id: "shortcuts-item", onclick: () => openShortcuts() }, ico("info"), el("span", { text: "Keyboard shortcuts" }), el("kbd", { class: "hint", text: "?" }))));
    floatingOnClose = null;
    place($("#menu"), $("#more-btn"), { width: 240 });
    ($("#menu .m-item.cur") || $("#menu .m-item"))?.focus();
  }

  /* ---------- keyboard shortcuts ---------- */
  /** [section, [[keys, what]]]: keys separated by " / " are alternatives, "+" joins a chord. */
  const SHORTCUTS = () => [
    ["General", [
      ["?", "Show this list"],
      [`${MOD_KEY}+K`, "Jump to a table, view or action"],
      ["Esc", "Close a menu, popover or panel"],
    ]],
    ["Table list", [
      ["↑ / ↓ / Home / End", "Move through the tables"],
      ["Shift+F10", "Open the table's menu"],
    ]],
    ["Table (click a cell first)", [
      ["Arrow keys", "Move between cells"],
      ["Shift+Arrow keys", "Select a range of cells"],
      [`${MOD_KEY}+Arrow keys`, "Jump to the first or last row or column"],
      ["Home / End", "First or last cell of the row"],
      [`${MOD_KEY}+Home / ${MOD_KEY}+End`, "First or last cell of the table"],
      ["PageUp / PageDown", "Move 15 rows"],
      [`${MOD_KEY}+A`, "Select every loaded cell"],
      ["Ctrl+Space", "Select the column"],
      ["Enter / F2", "Edit the cell"],
      ["Any letter or digit", "Start editing with it"],
      ["Space", "Switch a true/false cell"],
      ["Delete / Backspace", "Clear the selected cells (NULL where allowed)"],
      [`${MOD_KEY}+C / ${MOD_KEY}+V`, "Copy or paste cells as tab-separated text"],
      [`${MOD_KEY}+D`, "Fill the top value down the selected cells"],
      [`${MOD_KEY}+Z`, "Undo the last unsaved change, or the last save"],
      [`${MOD_KEY}+Shift+Z / ${MOD_KEY}+Y`, "Redo an unsaved change"],
      [`${MOD_KEY}+S`, "Save staged edits"],
      [`${MOD_KEY}+Enter`, "Open the row or rows the cell points at"],
      ["Shift+F10", "Open the cell's menu"],
      ["Shift+Space", "Open or close the row preview"],
      [`${MOD_KEY}+F / /`, "Search the table"],
      ["Esc", "Leave the cell"],
    ]],
    ["Editing a cell", [
      ["Enter", "Save the value"],
      ["Shift+Enter", "New line"],
      [`${MOD_KEY}+Enter`, "Save a JSON value"],
      ["Shift+Alt+F", "Indent a JSON value"],
      ["Tab / Shift+Tab", "Save and edit the next or previous cell"],
      ["Esc", "Cancel"],
    ]],
    [isMongo() ? "Query" : "SQL", [
      [`${MOD_KEY}+Enter`, "Run the editor's text, or only the selection"],
      ...(isMongo() ? [] : [
        [`${MOD_KEY}+Shift+Enter`, "Run the statement at the cursor"],
        ["Shift+Alt+F", "Format the text, or only the selection"],
      ]),
      [`${MOD_KEY}+S`, "Save the query under a name"],
      [`${MOD_KEY}+Shift+S`, "Download the text as a file"],
      [`${MOD_KEY}+F`, "Find and replace"],
    ]],
    ["Visualizer", [
      [`${MOD_KEY}+F`, "Find a table or column"],
      ["+ / -", "Zoom in or out"],
      ["0", "Fit the diagram"],
      ["Arrow keys", "Pan"],
      ["Esc", "Close the selected table's details"],
    ]],
    ["Objects", [
      ["↑ / ↓ / Home / End", "Move through the list"],
    ]],
  ];
  const keyCombo = (combo) => combo.split(" / ").flatMap((alt, i) => [
    i ? el("span", { class: "sc-or", text: "or" }) : null,
    ...alt.split(/\+(?=.)/).flatMap((k, j) => [j ? "+" : null, el("kbd", { text: k })]),
  ]).filter((x) => x !== null);
  function openShortcuts() {
    const d = $("#shortcuts");
    if (d.open) return;
    closeFloating();
    const back = document.activeElement;
    d.replaceChildren(
      el("div", { class: "sc-head" },
        el("h2", { id: "shortcuts-title", text: "Keyboard shortcuts" }),
        el("button", { class: "icon-btn bare", title: "Close", "aria-label": "Close", onclick: () => d.close() }, ico("x"))),
      el("div", { class: "sc-body", tabindex: "0", role: "group", "aria-labelledby": "shortcuts-title" }, SHORTCUTS().map(([title, rows]) => el("section", { class: "sc-sec" },
        el("h3", { text: title }),
        el("dl", {}, rows.flatMap(([keys, what]) => [el("dt", {}, keyCombo(keys)), el("dd", { text: what })]))))));
    d.onclose = () => { if (back && back.isConnected && back.focus) back.focus({ preventScroll: true }); };
    d.showModal();
    d.querySelector(".sc-head .icon-btn").focus();
  }
  /** "?" opens the list, unless the key is typed into a field or an editor. */
  function onHelpKey(e) {
    if (e.key !== "?" || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target;
    if (t.closest && t.closest("input, textarea, select, [contenteditable], .cm-editor, dialog")) return;
    if (floatingAnchor) return;
    e.preventDefault();
    openShortcuts();
  }

  /* ---------- command palette (Ctrl/⌘+K) ---------- */
  /** One search box for every table, Studio view, saved view of the open table and common action. */
  function openPalette() {
    if (!S.meta) return;
    const items = [];
    const schemas = new Set(S.meta.tables.map(schemaOf));
    const tables = [...S.meta.tables].sort((a, b) => a.tableName.localeCompare(b.tableName));
    for (const t of tables) {
      const where = schemas.size > 1 ? schemaOf(t) : "";
      items.push({ group: "Tables", label: t.tableName, hint: [where, t.readOnly ? "view" : t.id !== t.tableName ? t.id : ""].filter(Boolean).join(" · "), icon: "grid", onSelect: () => openTable(t.id) });
    }
    if (S.view === "table" && T()) {
      for (const v of savedViews()) items.push({ group: `Saved views of ${titleOf(T())}`, label: v.name, icon: "bookmark", onSelect: () => applyView(v) });
    }
    const views = [
      ["table", "grid", "Tables", true],
      ["visualizer", "diagram", "Visualizer", true],
      ["objects", "cube", "Objects", S.caps.dbObjects],
      ["console", "terminal", "Console", true],
      ["sql", "code", isMongo() ? "Query" : "SQL", S.caps.sqlEditor],
      ["queries", "activity", "Queries", S.caps.insights],
    ].filter((i) => i[3] && i[0] !== S.view);
    for (const [view, icon, label] of views) items.push({ group: "Go to", label, icon, onSelect: () => setView(view) });
    const inTable = S.view === "table" && T();
    const actions = [
      inTable && !isReadOnly() ? ["Insert row", "plus", () => insertRow()] : null,
      inTable ? ["Refresh table", "refresh", () => load()] : null,
      inTable ? ["Fit columns", "fitcols", () => fitColumns()] : null,
      inTable ? ["Table info", "info", () => togglePanelMode("table")] : null,
      ["Toggle dark theme", "moon", () => StudioTheme.toggle()],
    ].filter(Boolean);
    for (const [label, icon, run] of actions) items.push({ group: "Actions", label, icon, onSelect: run });
    const anchor = $("#palette-anchor");
    const width = Math.min(560, window.innerWidth - 16);
    anchor.style.left = Math.max(8, (window.innerWidth - width) / 2) + "px";
    openSearchMenu(anchor, "Jump to a table, view or action…", items, { width, rank: true });
    $("#menu").classList.add("palette");
    position($("#menu"), anchor);
  }
  function onPaletteKey(e) {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && letter(e) === "k") {
      e.preventDefault();
      if ($("#menu").classList.contains("palette") && !$("#menu").classList.contains("hidden")) closeFloating();
      else openPalette();
    }
  }

  /* ---------- export & import ---------- */
  const IMPORT_MAX_ROWS = 5000;
  /** The data columns the grid shows, in its order (pinned first); the export's "visible columns only". */
  const visibleDataColumns = () => gridColumns().filter((g) => g.col).map((g) => g.col.name);
  function openExportMenu() {
    const m = $("#menu");
    const some = S.filter.filters.length || S.search;
    const what = S.counting ? (some ? "the matching rows" : "all rows") : some ? plural(S.total, "matching row") : `all ${plural(S.total, "row")}`;
    const shown = visibleDataColumns().length;
    const hidden = dataColumns().length - shown;
    // offered only while columns are hidden; the choice is remembered
    const visibleOnly = hidden > 0 && store.get("export-visible", false);
    const item = (format, label, file, hint) =>
      el("button", { class: "m-item", onclick: () => { closeFloating(); exportTable(format, { visibleOnly }); } }, ico("download"), el("span", { text: label }), el("span", { class: "hint", text: hint || file }));
    m.replaceChildren(el("div", { class: "m-items" },
      el("div", { class: "m-group", text: `Export ${what}` }),
      item("csv", "CSV", `${titleOf(T())}.csv`),
      item("excel", "CSV for Excel", null, "keeps accents and emoji"),
      item("json", "JSON", `${titleOf(T())}.json`),
      hidden > 0 ? el("label", { class: "m-item m-check", title: `${plural(hidden, "column")} hidden in the grid` },
        el("input", { type: "checkbox", id: "export-visible", checked: visibleOnly, onchange: (e) => { store.set("export-visible", e.target.checked); openExportMenu(); } }),
        el("span", { text: `Only the ${plural(shown, "visible column")}` })) : null,
      isMongo() ? null : el("div", { class: "m-sep" }),
      isMongo() ? null : el("button", { class: "m-item", id: "find-code-item", onclick: showFindCode }, ico("code"), el("span", { text: "TypeORM find() code" }), el("span", { class: "hint", text: "this view" })),
      S.caps.sqlEditor && !isMongo() ? el("button", { class: "m-item", id: "open-view-sql", title: "The SELECT this page runs, with its values written in", onclick: () => { closeFloating(); openViewSql(); } }, ico("code"), el("span", { text: "Open this page's query in SQL" })) : null));
    floatingOnClose = null;
    place(m, $("#export-btn"), { width: 300 });
  }
  /* ---------- the open table as TypeORM code ---------- */
  /** What src/relative-date.ts makes of `today-7d` or `now+2h`: { date, day }, or null. `day`: the whole one it names, as YYYY-MM-DD. */
  function relativeMoment(text) {
    const m = /^\s*(now|today|yesterday|tomorrow)(?:\s*([+-])\s*(\d{1,6})\s*([a-z]+))?\s*$/i.exec(text);
    if (!m) return null;
    const date = new Date(), base = m[1].toLowerCase();
    if (showUtc) date.setMinutes(date.getMinutes() + date.getTimezoneOffset()); // its local fields are UTC's
    if (base !== "now") date.setHours(0, 0, 0, 0);
    if (base === "yesterday") date.setDate(date.getDate() - 1);
    if (base === "tomorrow") date.setDate(date.getDate() + 1);
    let day = base !== "now";
    if (m[2]) {
      const unit = /^(?:(min|mins|minutes?)|(h|hrs?|hours?)|(d|days?)|(w|wks?|weeks?)|(mo|mon|months?)|(y|yrs?|years?))$/i.exec(m[4]);
      if (!unit) return null;
      const n = Number(m[3]) * (m[2] === "-" ? -1 : 1);
      if (unit[1]) date.setMinutes(date.getMinutes() + n);
      else if (unit[2]) date.setHours(date.getHours() + n);
      else if (unit[3]) date.setDate(date.getDate() + n);
      else if (unit[4]) date.setDate(date.getDate() + 7 * n);
      else if (unit[5]) date.setMonth(date.getMonth() + n);
      else date.setFullYear(date.getFullYear() + n);
      if (unit[1] || unit[2]) day = false;
    }
    const ymd = localStamp(date, false).slice(0, 10);
    if (showUtc) date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return { date, day: day && ymd, on: ymd };
  }
  /**
   * The open table's filters, sort and page as a `repository.find()` call to paste into an app.
   * OR joiners become an array of `where` objects, two conditions on one column `And(...)`, and
   * foreign-key and joined columns nest under their relation. What `find()` can't express (SQL
   * clauses, search across columns) is listed as comments rather than left out silently.
   */
  function findCode() {
    const t = T();
    const ops = new Set();
    const notes = [];
    const relations = new Set();
    const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
    /** Property path of a filter/sort column: ["author", "id"] for a foreign key, ["author", "name"] for a joined column. */
    const pathOf = (name) => {
      const own = t.columns.find((c) => c.name === name);
      if (own) {
        if (own.fk && own.propertyPath === own.fk.relation) {
          const ref = S.tables.get(own.fk.entity)?.columns.find((x) => x.name === own.fk.column);
          return { col: own, path: [...own.fk.relation.split("."), ...(ref ? ref.propertyPath : own.fk.column).split(".")] };
        }
        return { col: own, path: own.propertyPath.split(".") };
      }
      const found = followPath(t, String(name));
      if (!found) return null;
      const c = found.col, parts = found.steps.join(".").split(".");
      relations.add(parts.join("."));
      // no related row reads as no value
      return { col: { ...c, nullable: true }, path: [...parts, ...c.propertyPath.split(".")] };
    };
    const lit = (c, v) => {
      if (v === null || v === undefined) return "null";
      const s = String(v).trim();
      if (c.hasTransformer) {
        // the entity's value, as the rows on the page show it
        const like = S.rows.map((r) => r[c.name]).find((x) => x !== null && x !== undefined);
        const kind = typeof like === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(like) ? "date" : typeof like;
        if (kind === "boolean" && /^(true|false)$/i.test(s)) return s.toLowerCase();
        if (kind === "date" && !Number.isNaN(momentOf(s).getTime())) return `new Date("${momentOf(s).toISOString()}")`;
        if (kind === "object" || kind === "number") { try { return JSON.stringify(JSON.parse(s)); } catch { /* as text */ } }
        if (kind !== "undefined") return JSON.stringify(String(v));
        // no value on the page to go by: what the text looks like
        if (/^(true|false)$/i.test(s)) return s.toLowerCase();
        if (/^\d{4}-\d\d-\d\d(T[\d:.]+Z)?$/.test(s)) return `new Date("${momentOf(s).toISOString()}")`;
        if (/^[[{]/.test(s) && typeof jsonValue(s) === "object") return JSON.stringify(jsonValue(s));
      }
      // an array of PostgreSQL's
      if (c.isArray && /postgres|cockroach/.test(drv) && c.type !== "simple-array" && s.startsWith("[")) {
        const list = jsonValue(s);
        const kind = c.itemGroup || c.group;
        const each = (x) => (Array.isArray(x) ? `[${x.map(each).join(", ")}]` : kind === "datetime" && c.type !== "date" && typeof x === "string" ? `new Date(${JSON.stringify(x)})` : JSON.stringify(x));
        if (Array.isArray(list)) return each(list);
      }
      if (c.group === "numeric" && /^-?\d+(\.\d+)?$/.test(s) && !/bigint|int8|decimal|numeric|money/.test(`${c.type} ${c.dbType || ""}`) && (s.includes(".") || Number.isSafeInteger(Number(s)))) return String(Number(s));
      if (c.group === "boolean") return String(v === true || s === "true" || s === "1");
      if (c.group === "datetime") return moment(c, s).at;
      if (/^(simple-array|set)$/.test(c.type)) {
        const list = s.startsWith("[") ? jsonValue(s) : null;
        return JSON.stringify(Array.isArray(list) ? list.join(",") : s); // as it is stored
      }
      const clock = c.group === "time" && /mssql/.test(drv) && /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/.exec(s);
      if (clock) return `new Date(1970, 0, 1, ${clock.slice(1, clock[4] ? 5 : 4).map((x, i) => Number(i === 3 ? x.padEnd(3, "0") : x || 0)).join(", ")})`; // SQL Server's driver refuses text
      return JSON.stringify(String(v));
    };
    const use = (op, inner) => { ops.add(op); return `${op}(${inner})`; };
    const drv = S.meta.driver || "";
    /**
     * A filter's date as code: `at`, and `end` where it stands for a span, as it does in the table: a day, or the
     * millisecond of a moment that the database keeps more finely.
     */
    const moment = (c, s) => {
      const rel = relativeMoment(s);
      if (rel) notes.push(`"${s}" is written as the date it means now`);
      const date = rel ? rel.date : momentOf(s);
      if (Number.isNaN(date.getTime())) return { at: JSON.stringify(s) };
      if (c.type === "date") return { at: JSON.stringify(rel ? rel.on : s.slice(0, 10)) };
      const day = rel ? rel.day : /^\d{4}-\d{2}-\d{2}$/.test(s) && s;
      if (day) {
        const next = new Date(`${day}T12:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        // with its offset: the application may run in another zone
        const midnight = (d) => {
          if (showUtc) return `new Date("${d}T00:00:00Z")`;
          const [y, m, on] = d.split("-").map(Number);
          const at = new Date(2000, 0, 1);
          at.setFullYear(y, m - 1, on);
          const off = -at.getTimezoneOffset();
          const two = (n) => String(Math.trunc(n)).padStart(2, "0");
          const text = `${d}T${two(at.getHours())}:${two(at.getMinutes())}:00${off < 0 ? "-" : "+"}${two(Math.abs(off) / 60)}:${two(Math.abs(off) % 60)}`;
          return `new Date("${new Date(text).getTime() === at.getTime() ? text : at.toISOString()}")`;
        };
        return { at: midnight(day), end: midnight(next.toISOString().slice(0, 10)) };
      }
      const code = (d) => `new Date("${d.toISOString()}")`;
      const finer = /postgres|cockroach|mysql|mariadb/.test(drv) || (/mssql/.test(drv) && /^(datetime2|datetimeoffset)$/.test(c.type));
      return finer ? { at: code(date), end: code(new Date(date.getTime() + 1)) } : { at: code(date) };
    };
    /** A comparison with one value. */
    const compare = (operator, c, v) => {
      const { at, end } = c.group === "datetime" && v !== null && v !== undefined && !c.isArray ? moment(c, String(v).trim()) : { at: lit(c, v) };
      switch (operator) {
        case "=": return end ? use("And", `${use("MoreThanOrEqual", at)}, ${use("LessThan", end)}`) : at;
        case "!=": return end ? use("Or", `${use("LessThan", at)}, ${use("MoreThanOrEqual", end)}`) : use("Not", at);
        case ">": return end ? use("MoreThanOrEqual", end) : use("MoreThan", at);
        case ">=": return use("MoreThanOrEqual", at);
        case "<": return use("LessThan", at);
        default: return end ? use("LessThan", end) : use("LessThanOrEqual", at);
      }
    };
    /** A plain value as an operator, which And() and Or() need. */
    const operator = (expr) => (/^[A-Z]\w*\(/.test(expr) ? expr : use("Equal", expr));
    /** "not in" and "not contains" show the rows without a value too. */
    const orEmpty = (c, expr) => (c.nullable ? use("Or", `${use("IsNull", "")}, ${expr}`) : expr);
    /** Text that can be compared with "": an enum or a uuid can't. */
    const isText = (c) => c.group === "string" && !c.isArray && /char|text|string|clob|simple-array/.test(c.type);
    // PostgreSQL and MySQL escape LIKE wildcards with a backslash by default, SQL Server with
    // brackets; SQLite has no default escape character, so there they stay wildcards.
    const likeEsc = (v) => {
      const s = String(v ?? "");
      if (/mssql/.test(drv)) return s.replace(/[%_[]/g, (ch) => `[${ch}]`);
      if (/sqlite|sqljs|capacitor|cordova|expo|nativescript|react-native/.test(drv)) {
        if (/[%_]/.test(s)) notes.push(`On SQLite, % and _ in "${s}" match any characters (LIKE has no default escape)`);
        return s;
      }
      return s.replace(/[\\%_]/g, (ch) => "\\" + ch);
    };
    /** One column filter as a FindOperator expression (or a plain value for "="). */
    const operand = (f, c) => {
      const v = f.value;
      switch (f.operator) {
        case "=": case "!=": case ">": case ">=": case "<": case "<=": return compare(f.operator, c, v);
        case "is empty": return isText(c) ? use("Or", `${use("IsNull", "")}, ${use("Equal", '""')}`) : use("IsNull", "");
        case "is not empty": return use("Not", isText(c) ? '""' : use("IsNull", ""));
        case "between": {
          const [lo, hi] = (Array.isArray(v) ? v : String(v ?? "").split(/\.\.|,/)).map((x) => (x === null || x === undefined || String(x).trim() === "" ? null : x));
          const ends = [lo === null ? null : compare(">=", c, lo), hi === null || hi === undefined ? null : compare("<=", c, hi)].filter(Boolean);
          return ends.length > 1 ? use("And", ends.join(", ")) : ends[0] || null;
        }
        case "is null": return use("IsNull", "");
        case "is not null": return use("Not", use("IsNull", ""));
        case "contains": return use("ILike", JSON.stringify(`%${likeEsc(v)}%`));
        case "not contains": return orEmpty(c, use("Not", use("ILike", JSON.stringify(`%${likeEsc(v)}%`))));
        case "starts with": return use("ILike", JSON.stringify(`${likeEsc(v)}%`));
        case "ends with": return use("ILike", JSON.stringify(`%${likeEsc(v)}`));
        case "like": return use("Like", JSON.stringify(String(v ?? "")));
        case "in":
        case "not in": {
          const list = Array.isArray(v) ? v : String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
          const not = f.operator === "not in";
          if (c.group === "datetime" && list.some((x) => moment(c, String(x).trim()).end)) {
            const each = list.map((x) => operator(compare(not ? "!=" : "=", c, x))).join(", ");
            return not ? orEmpty(c, list.length > 1 ? use("And", each) : each) : list.length > 1 ? use("Or", each) : each;
          }
          const any = use("In", `[${list.map((x) => lit(c, x)).join(", ")}]`);
          return not && list.length ? orEmpty(c, use("Not", any)) : not ? null : any;
        }
        default: return null;
      }
    };
    /** A filter tree as OR-ed lists of AND-ed column filters (SQL precedence: AND before OR), or null if too big. */
    const dnf = (g) => {
      let out = [];
      let run = [[]];
      const items = g.filters.filter((f) => !(f.kind === "FilterGroup" && !f.filters.length) && !(f.kind === "SqlFilter" && !f.sql.trim()) && !(f.kind === "ColumnFilter" && !f.operator));
      items.forEach((f, i) => {
        let alts;
        if (f.kind === "ColumnFilter") alts = [[f]];
        else if (f.kind === "SqlFilter") { notes.push(`SQL filter not included: ${f.sql.replace(/\s+/g, " ")}`); alts = [[]]; }
        else alts = dnf(f) || [[]];
        run = run.flatMap((a) => alts.map((b) => [...a, ...b]));
        if (i === items.length - 1 || f.after === "or") { out = out.concat(run); run = [[]]; }
      });
      return out.length > 24 ? (notes.push("Filter too complex for find(); only part of it is shown"), out.slice(0, 24)) : out;
    };
    const indent = (txt, n) => txt.replace(/\n/g, "\n" + " ".repeat(n));
    /** Nested object literal from [path, expression] pairs. */
    const objLit = (pairs, depth = 1) => {
      const tree = new Map();
      for (const [path, expr] of pairs) {
        let node = tree;
        path.slice(0, -1).forEach((p) => { if (!(node.get(p) instanceof Map)) node.set(p, new Map()); node = node.get(p); });
        const last = path[path.length - 1];
        const prev = node.get(last);
        node.set(last, prev === undefined ? [expr] : prev instanceof Map ? prev : [...prev, expr]);
      }
      const render = (node) => `{ ${[...node].map(([k, v]) => `${key(k)}: ${v instanceof Map ? render(v) : v.length > 1 ? use("And", v.map(operator).join(", ")) : v[0]}`).join(", ")} }`;
      return render(tree);
    };
    const conj = dnf(S.filter).map((list) => list.map((f) => {
      const p = pathOf(f.column);
      // Studio casts what the database can't compare, which find() can't: PostgreSQL has no ILIKE for anything
      // but text and no = for json, xml and most shapes, SQL Server compares nothing with text, ntext and xml (a simple-array is ntext there),
      // and in MySQL no FLOAT equals 386.56 and no JSON equals text
      const uncast = p && !/null$/.test(f.operator) && (/postgres|cockroach/.test(drv)
        ? (/contains|with$|^like$/.test(f.operator) && !isText(p.col)) || (!/empty$/.test(f.operator) && /^(json|xml|point|line|lseg|box|path|polygon|circle)$/.test(p.col.type))
        : /mssql/.test(drv) ? /^(text|ntext|xml|simple-array|simple-json)$/.test(p.col.type)
        : /mysql|mariadb/.test(drv) && /^(float|json)$/.test(p.col.type) && /=|in$|^between$/.test(f.operator));
      // PostgreSQL refuses 1.5 for an integer, and SQL Server rounds what has more digits than its column
      const more = p && /postgres|cockroach|mssql/.test(drv) && (INT_TYPE.test(p.col.type) || INT_TYPE.test(p.col.dbType || "") || (drv === "mssql" && p.col.scale != null))
        && [f.value].flat().some((v) => (/^-?\d*\.(\d*[1-9])0*$/.exec(String(v ?? "").trim())?.[1].length ?? 0) > (p.col.scale ?? 0));
      const expr = p && !uncast && !more ? operand(f, p.col) : null;
      if (expr === null) { notes.push(`Filter on ${f.column} not included`); return null; }
      return [p.path, expr];
    }).filter(Boolean)).filter((l) => l.length);
    const lines = [];
    if (conj.length === 1) lines.push(`where: ${objLit(conj[0])},`);
    else if (conj.length > 1) lines.push(`where: [\n${conj.map((l) => "  " + objLit(l) + ",").join("\n")}\n],`);
    const order = S.sort.map((s) => { const p = pathOf(s.column); return p && [p.path, JSON.stringify(s.direction.toUpperCase())]; }).filter(Boolean);
    if (order.length) lines.push(`order: ${objLit(order)},`);
    if (relations.size) {
      // { boss: { address: { city: true } } } joins boss as well
      const last = [...relations].filter((r) => ![...relations].some((x) => x.startsWith(`${r}.`)));
      lines.push(`relations: ${objLit(last.map((r) => [r.split("."), "true"]))},`);
    }
    if (S.search) notes.push(`Search "${S.search}" not included: it matches any text column, which find() can't express in one condition`);
    const page = S.infinite ? 0 : S.page;
    if (page) lines.push(`skip: ${page * S.size},`);
    lines.push(`take: ${S.size},`);
    if (showsDeleted()) lines.push("withDeleted: true,");
    const entity = /^[A-Za-z_$][\w$]*$/.test(t.id) ? t.id : JSON.stringify(t.id);
    const head = ops.size ? `import { ${[...ops].sort().join(", ")} } from "typeorm";\n\n` : "";
    const comments = notes.length ? [...new Set(notes)].map((n) => `// ${n.replace(/[\r\n\u2028\u2029]+/g, " ")}`).join("\n") + "\n" : "";
    return `${head}${comments}const rows = await dataSource.getRepository(${entity}).find({\n  ${indent(lines.join("\n"), 2)}\n});\n`;
  }
  function showFindCode() {
    const code = findCode();
    const pop = $("#popover");
    closeFloating();
    const copy = el("button", { type: "button", class: "btn primary", id: "find-code-copy", onclick: () => copyText(code).then(() => { toast("Copied the find() call"); closeFloating(); }, () => toast("Clipboard is not available here", true)) }, ico("copy"), "Copy");
    pop.replaceChildren(el("div", { class: "pv-body find-code" },
      el("div", { class: "imp-head" }, "TypeORM ", el("code", { text: "find()" }), " for this view"),
      el("pre", { class: "code", id: "find-code", text: code }),
      el("p", { class: "note", text: "The filters, sort order and page of the table as they are now. Unsaved edits are not part of it." })),
      el("div", { class: "pv-foot" }, copy, el("button", { type: "button", onclick: () => closeFloating() }, el("kbd", {}, "Esc"), "Close")));
    floatingOnClose = null;
    place(pop, $("#export-btn"), { width: Math.min(560, window.innerWidth - 16) });
    copy.focus();
  }
  /** The table view's query (this page) in the SQL view, to change and run by hand. */
  async function openViewSql() {
    try {
      const joins = joinKeys();
      const r = await call("view-sql", { table: S.table, pageIndex: S.infinite ? 0 : S.page, pageSize: S.infinite ? Math.max(S.size, S.rows.length) : S.size, withDeleted: showsDeleted() || undefined, sortOrder: S.sort, filter: S.filter, search: S.search || undefined, joins: joins.length ? joins : undefined });
      await openSqlWith(r.sql + ";");
    } catch (e) {
      toast(e.message, true);
    }
  }
  function pickImportFile() {
    if (isReadOnly()) return;
    const f = $("#import-file");
    f.value = "";
    f.click();
  }
  /** Downloads every row of the current view (filters, search and sort applied), with all columns. */
  async function exportTable(format, { visibleOnly = false } = {}) {
    const t = T();
    const btn = $("#export-btn");
    btn.disabled = true;
    // now: another table may be open by the time the rows are here
    const names = visibleOnly ? visibleDataColumns() : dataColumns().map((c) => c.name);
    const unsaved = hasPending();
    try {
      const joins = joinKeys();
      const r = await call("export", { table: t.id, withDeleted: showsDeleted() || undefined, sortOrder: S.sort, filter: S.filter, search: S.search || undefined, joins: joins.length ? joins : undefined });
      if (format !== "json") jsonAsText(t, r.rows);
      const cols = names.filter((c) => r.columns.includes(c));
      const objs = r.rows.map((row) => Object.fromEntries(cols.map((c) => [c, row[c] ?? null])));
      if (format === "json") download(`${titleOf(t)}.json`, stringifyExact(objs.map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, isSentJson(v) ? exactValue(v) : v]))), 2), "application/json");
      // Excel reads a CSV without a byte-order mark in the system's legacy code page, which garbles é, ß, 日本…
      else if (format === "excel") download(`${titleOf(t)}.csv`, "\uFEFF" + toCsv(cols, objs, true), "text/csv;charset=utf-8");
      else download(`${titleOf(t)}.csv`, toCsv(cols, objs, true), "text/csv");
      if (r.truncated) toast(`Exported the first ${r.rows.length.toLocaleString()} of ${r.total.toLocaleString()} rows, the export limit. Add filters to export the rest.`, true);
      else toast(`Exported ${plural(r.rows.length, "row")}${visibleOnly ? ` × ${plural(cols.length, "column")}` : ""} as ${format === "excel" ? "CSV for Excel" : format.toUpperCase()}${unsaved ? " (unsaved edits not included)" : ""}`);
    } catch (e) {
      toast(e.message, true);
    } finally {
      btn.disabled = false;
    }
  }
  /**
   * A text file as text. Excel and SQL Server's tools write UTF-16 or the system's old code page as readily as
   * UTF-8, and reading those as UTF-8 would turn é into a mark that says nothing. `legacy`: a code page was assumed.
   */
  async function readTextFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const as = (name, fatal) => new TextDecoder(name, { fatal }).decode(bytes); // leaves out a byte-order mark
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: as("utf-16le") };
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: as("utf-16be") };
    // UTF-16 without the mark: every other byte of plain letters is zero
    const start = bytes.subarray(0, 200), zeros = [0, 1].map((odd) => start.filter((b, i) => i % 2 === odd && b === 0).length);
    if (start.length >= 4 && Math.max(...zeros) > start.length * 0.3 && Math.min(...zeros) === 0) return { text: as(zeros[1] ? "utf-16le" : "utf-16be") };
    try {
      return { text: as("utf-8", true) };
    } catch {
      return { text: as("windows-1252"), legacy: true };
    }
  }
  const SEPARATORS = { ",": "commas", ";": "semicolons", "\t": "tabs", "|": "vertical bars" };
  /** What stands between the cells: Excel writes semicolons where the decimal sign is a comma. The one whose headers are this table's columns. */
  function separatorOf(text, name) {
    const usual = /\.tsv$/i.test(name) ? "\t" : ",";
    const score = (sep) => {
      const headers = parseDelimited(text.slice(0, 20000), sep)[0] || [];
      return [headers.filter((h) => importColumn(T(), h.trim())).length, sep === usual ? 1 : 0, headers.length];
    };
    const better = (a, b) => { const i = a.findIndex((x, k) => x !== b[k]); return i >= 0 && a[i] > b[i]; };
    let best = usual, top = score(usual);
    for (const sep of Object.keys(SEPARATORS)) { const s = score(sep); if (better(s, top)) { best = sep; top = s; } }
    return best;
  }
  /** Reads a CSV/TSV (header row first) or a JSON array of objects into { headers, records, json }. */
  function parseImport(text, name) {
    text = text.replace(/^﻿/, "");
    const head = text.trimStart()[0];
    if (/\.json$/i.test(name) || head === "[" || head === "{") {
      const data = parseExact(text);
      const records = Array.isArray(data) ? data : [data];
      if (!records.every((x) => x && typeof x === "object" && !Array.isArray(x))) throw new Error("expected a JSON array of objects");
      return { headers: [...new Set(records.flatMap((x) => Object.keys(x)))], records, json: true };
    }
    // Excel's own hint, as a first line
    const said = /^"?sep=([,;|\t])"?[ \t]*\r?\n/i.exec(text);
    if (said) text = text.slice(said[0].length);
    const sep = said ? said[1] : separatorOf(text, name);
    const grid = parseDelimited(text, sep).filter((r) => r.some((cell, i) => cell !== "" || wasQuoted(r, i)));
    if (!grid.length) throw new Error("the file is empty");
    const headers = grid[0].map((h) => h.trim());
    // some programs quote every cell: then the quotes say nothing about the empty ones
    const telling = grid.slice(1).some((r) => r.some((cell, i) => cell !== "" && !wasQuoted(r, i)));
    const records = grid.slice(1).map((r) => {
      const rec = Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""]));
      if (telling) quotedCells.set(rec, new Set(headers.filter((h, i) => wasQuoted(r, i))));
      return rec;
    });
    return { headers, records, json: false };
  }
  /** A header matches a column by database name, then by entity property path (case-insensitive). */
  function importColumn(t, header) {
    const h = header.toLowerCase();
    return t.columns.find((c) => c.name.toLowerCase() === h) || t.columns.find((c) => c.propertyPath.toLowerCase() === h) || null;
  }
  /** A file value as a draft cell value; undefined leaves the column to its default. */
  function importValue(c, v, json, quoted = false) {
    if (v === undefined) return undefined;
    if (json && v !== null) {
      const exact = stringifyExact(v);
      if (exact !== JSON.stringify(v)) return exact; // digits that only text keeps
    }
    // in a JSON file a string is the value itself, unless it holds an object or a list written out as text
    if (json && holdsJson(c) && typeof v === "string") return typeof jsonValue(v) === "object" ? v : JSON.stringify(v);
    if (json) return v !== null && typeof v === "object" && c.group !== "json" && !c.isArray ? JSON.stringify(v) : v;
    if (v === "") return quoted && c.group === "string" && !c.isArray ? "" : undefined;
    if (v === "NULL" && c.nullable && !quoted) return null;
    return withoutFormulaMark(v);
  }
  async function onImportFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file || !T() || isReadOnly()) return;
    let parsed;
    try {
      const { text, legacy } = await readTextFile(file);
      if (text.includes("\u0000")) throw new Error("it is not a text file. Save a spreadsheet as CSV first");
      parsed = { ...parseImport(text, file.name), legacy };
    } catch (err) {
      toast(`Could not read ${file.name}: ${err.message}`, true);
      return;
    }
    if (!parsed.records.length) { toast(`${file.name} has no rows to import`, true); return; }
    if (parsed.records.length > IMPORT_MAX_ROWS) { toast(`${file.name} has ${parsed.records.length.toLocaleString()} rows. Import at most ${IMPORT_MAX_ROWS.toLocaleString()} at a time.`, true); return; }
    showImportDialog(file.name, parsed);
  }
  function showImportDialog(fileName, { headers, records, json, legacy }) {
    const t = T();
    const matched = [];
    const ignored = [];
    const unset = [];
    for (const h of headers) {
      const c = importColumn(t, h);
      if (c && !matched.some((m) => m.c === c)) matched.push({ h, c });
      else ignored.push(h);
    }
    if (!matched.length) { toast(`None of the columns in ${fileName} match ${titleOf(t)}. Use the column names as headers.`, true); return; }
    // values a new row can't have are left out: exports of the table hold them
    for (const m of matched.filter((x) => x.c.isInsertable === false)) { unset.push(m.h); matched.splice(matched.indexOf(m), 1); }
    const auto = matched.filter((m) => m.c.isGenerated || m.c.isManaged);
    const missing = t.columns.filter((c) => isRequired(c) && c.group !== "string" && !matched.some((m) => m.c === c));
    const keep = el("input", { type: "checkbox" });
    const pop = $("#popover");
    closeFloating();
    // a line of empty cells is no row; one whose only value is a key that the database fills in is
    const filled = records.filter((rec) => headers.some((h) => !ignored.includes(h) && (json ? rec[h] !== undefined : (rec[h] ?? "") !== "" || wasQuoted(rec, h))));
    const blank = records.length - filled.length;
    if (!filled.length) { toast(`Every row in ${fileName} is empty`, true); return; }
    const add = () => {
      const keepAuto = keep.checked;
      const drafts = [];
      for (const rec of filled) {
        const out = {};
        for (const { h, c } of matched) {
          if (!keepAuto && (c.isGenerated || c.isManaged)) continue;
          const v = importValue(c, rec[h], json, wasQuoted(rec, h));
          if (v !== undefined) out[c.name] = v;
        }
        drafts.push(out);
      }
      closeFloating();
      checkpoint();
      S.newRows = [...drafts, ...S.newRows];
      S.focus = { r: 0, c: 0 };
      S.anchor = null;
      render();
      $("#grid-wrap").scrollTo({ top: 0 });
      $("#grid-wrap").focus({ preventScroll: true });
      toast(`Added ${plural(drafts.length, "draft row")} from ${fileName}. Review them, then save.`);
    };
    pop.replaceChildren(el("div", { onkeydown: (e) => { if (e.key === "Escape") { e.preventDefault(); closeFloating(); } } },
      el("div", { class: "pv-body" },
        el("div", { class: "imp-head", text: `Import ${plural(filled.length, "row")} into ${titleOf(t)}` }),
        el("div", { class: "note", text: `From ${fileName}. ${matched.length} of ${headers.length} columns match:` }),
        el("div", { class: "imp-cols", text: matched.map((m) => m.c.name).join(", ") }),
        legacy ? el("div", { class: "imp-warn", text: "The file isn't UTF-8, so it was read as Western European (Windows-1252). If letters come out wrong, save it as “CSV UTF-8” and import that." }) : null,
        ignored.length ? el("div", { class: "imp-warn", text: `Ignored (no such column): ${ignored.join(", ")}` }) : null,
        unset.length ? el("div", { class: "imp-warn", text: `Left out (a new row can't set ${unset.length === 1 ? "it" : "them"}): ${unset.join(", ")}` }) : null,
        blank ? el("div", { class: "note", text: `${plural(blank, "empty row")} in the file ${blank === 1 ? "is" : "are"} left out.` }) : null,
        missing.length ? el("div", { class: "imp-warn", text: `Required but not in the file: ${missing.map((c) => c.name).join(", ")}. Fill them in before saving.` }) : null,
        auto.length ? el("label", { class: "check" }, keep, `Keep file values for ${auto.map((m) => m.c.name).join(", ")}`) : null,
        auto.length ? el("div", { class: "note", text: "Off: the database fills these in. On: Studio asks before it changes a row whose primary key is already in the table." }) : null,
        el("div", { class: "note", text: json ? "Rows are added as drafts. Nothing is written until you save." : "Empty cells use the column's default; NULL sets a nullable column to NULL. Rows are added as drafts. Nothing is written until you save." })),
      el("div", { class: "pv-foot" },
        el("button", { type: "button", class: "btn", onclick: () => closeFloating() }, "Cancel"),
        el("button", { type: "button", class: "btn primary", id: "import-confirm", onclick: add }, `Add ${plural(filled.length, "draft row")}`))));
    pop.classList.add("import");
    floatingOnClose = null;
    place(pop, $("#import-btn"), { width: 400 });
    $("#import-confirm").focus();
  }

  /* ---------- save / insert / delete ---------- */
  function insertRow() {
    if (isReadOnly()) return;
    checkpoint();
    S.newRows.unshift({});
    S.focus = { r: 0, c: 0 };
    S.anchor = null;
    render();
    $("#grid-wrap").scrollTo({ top: 0 });
    $("#grid-wrap").focus({ preventScroll: true });
  }
  /* ---------- sample rows ---------- */
  function openInsertMenu() {
    const m = $("#menu");
    m.replaceChildren(el("div", { class: "m-items", role: "menu" },
      el("button", { class: "m-item", role: "menuitem", onclick: () => { closeFloating(); insertRow(); } }, ico("plus"), el("span", { text: "Insert a row" })),
      el("button", { class: "m-item", role: "menuitem", id: "sample-item", onclick: openSampleRows }, ico("dice"), el("span", { text: "Generate sample rows…" }))));
    floatingOnClose = null;
    place(m, $("#insert-more"), { width: 240 });
    $("#menu .m-item")?.focus();
  }
  function openSampleRows() {
    const t = T();
    const pop = $("#popover");
    closeFloating();
    const count = el("input", { type: "number", id: "sample-count", min: "1", max: "500", value: "10", class: "field", "aria-label": "Number of rows" });
    const nullable = el("input", { type: "checkbox", id: "sample-nullable", checked: true });
    const go = el("button", { type: "button", class: "btn primary", id: "sample-go", onclick: async () => {
      const n = Math.max(1, Math.min(500, Math.floor(Number(count.value) || 0)));
      go.disabled = true;
      try {
        const rows = await sampleRows(t, n, nullable.checked);
        if (T() !== t) return; // another table was opened meanwhile
        closeFloating();
        checkpoint();
        S.newRows.unshift(...rows);
        S.focus = { r: 0, c: 0 };
        render();
        $("#grid-wrap").scrollTo({ top: 0 });
        toast(`Created ${plural(n, "draft row")} with sample values. Review them, then save.`);
      } catch (e) {
        go.disabled = false;
        toast(e.message, true);
      }
    } }, "Create draft rows");
    count.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); go.click(); } });
    pop.replaceChildren(el("div", { class: "pv-body sample" },
      el("div", { class: "imp-head" }, `Sample rows for ${titleOf(t)}`),
      el("label", { class: "sample-line" }, "Rows", count),
      el("label", { class: "check" }, nullable, " Fill nullable columns too"),
      el("p", { class: "note", text: "Values follow each column's type and name (emails, names, dates, enum values…). Foreign keys use rows that exist. Keys, generated and managed columns are left to the database. Nothing is written until you save." })),
      el("div", { class: "pv-foot" }, go, el("button", { type: "button", onclick: () => closeFloating() }, el("kbd", {}, "Esc"), "Cancel")));
    floatingOnClose = null;
    place(pop, $("#insert-more"), { width: 360 });
    count.select();
  }
  /** n rows of plausible values: by column name first (email, name, url…), then by type. */
  async function sampleRows(t, n, fillNullable) {
    const FIRST = ["Ada", "Alan", "Grace", "Edsger", "Barbara", "Donald", "Linus", "Margaret", "Ken", "Radia", "Frances", "John"];
    const LAST = ["Lovelace", "Turing", "Hopper", "Dijkstra", "Liskov", "Knuth", "Torvalds", "Hamilton", "Thompson", "Perlman", "Allen", "Backus"];
    const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua".split(" ");
    const pick = (a) => a[Math.floor(Math.random() * a.length)];
    const int = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
    const words = (k) => Array.from({ length: k }, () => pick(WORDS)).join(" ");
    const tag = () => Math.random().toString(36).slice(2, 7);
    const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => { const r = Math.random() * 16 | 0; return (ch === "x" ? r : (r & 3) | 8).toString(16); }));
    const skip = (c) => c.isInsertable === false || (c.isPrimary && c.isGenerated) || c.isManaged || c.group === "binary" || (!fillNullable && c.nullable && !c.isPrimary);
    const cols = t.columns.filter((c) => !skip(c));
    // existing keys of each referenced table, for foreign keys
    const refKeys = {};
    const refRows = {};
    for (const c of cols.filter((x) => x.fk)) {
      if (refKeys[c.name]) continue;
      const r = await call("query", { table: c.fk.entity, pageIndex: 0, pageSize: 200, count: false });
      refRows[c.name] = r.rows;
      refKeys[c.name] = r.rows.map((row) => row[c.fk.column]).filter((v) => v !== null && v !== undefined);
      if (!refKeys[c.name].length && !c.nullable) throw new Error(`${c.fk.entity} has no rows for ${c.name} to point to. Add one first.`);
    }
    // a transformer shows a type of its own: its columns get values that other rows have, unless those are text
    const shown = {};
    if (cols.some((c) => c.hasTransformer)) {
      const { rows } = await call("query", { table: t.id, pageIndex: 0, pageSize: 200, count: false });
      for (const c of cols.filter((x) => x.hasTransformer)) shown[c.name] = rows.map((r) => r[c.name]).filter((v) => v !== null && v !== undefined);
    }
    const fit = (c, s) => (c.length && /^\d+$/.test(c.length) ? String(s).slice(0, Number(c.length)) : s);
    // A one-to-one key can point at each row once: leave a nullable one empty, and give a
    // required one keys in turn (rows already linked can still collide on save).
    const oneToOne = (c) => (t.relations.find((r) => r.name === c.fk.relation) || {}).kind === "one-to-one";
    /** Types with a notation of their own; null for the others. */
    const special = (c, i) => {
      const pg = /postgres|cockroach/.test(S.meta.driver || "");
      const day = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
      const n = int(1, 90);
      if (pg) {
        const range = /^(int4|int8|num|date|ts|tstz)(multi)?range$/.exec(c.type);
        if (range) {
          const [lo, hi] = /int|num/.test(range[1]) ? [n, n + 10] : [day(n), day(n + 10)];
          return range[2] ? `{[${lo},${hi})}` : `[${lo},${hi})`;
        }
        const shape = { point: `(${n},${i})`, circle: `<(${n},${i}),2>`, box: `(${n + 2},${i + 2}),(${n},${i})`, line: `{1,-1,${n}}`, lseg: `[(0,0),(${n},${i})]`, path: `[(0,0),(${n},${i})]`, polygon: `((0,0),(${n},0),(${n},${n}))` }[c.type];
        if (shape) return shape;
        if (/^(bit|varbit|bit varying)$/.test(c.type)) return Array.from({ length: Number(c.length) || 1 }, () => int(0, 1)).join("");
      } else {
        const shape = { linestring: `LINESTRING(0 0, ${n} ${n})`, polygon: `POLYGON((0 0, ${n} 0, ${n} ${n}, 0 0))`, multipoint: `MULTIPOINT(0 0, ${n} ${n})`, multilinestring: `MULTILINESTRING((0 0, ${n} ${n}))`, multipolygon: `MULTIPOLYGON(((0 0, ${n} 0, ${n} ${n}, 0 0)))`, geometrycollection: `GEOMETRYCOLLECTION(POINT(${n} ${n}))` }[c.type];
        if (shape) return shape;
      }
      const hex = () => int(0, 255).toString(16).padStart(2, "0");
      switch (c.type) {
        case "year": return String(int(1990, 2030));
        case "interval": return `${n} days`;
        case "inet": case "inet4": return `10.${int(0, 255)}.${int(0, 255)}.${n}`;
        case "inet6": return `2001:db8::${n}`;
        case "cidr": return `10.${int(0, 255)}.${int(0, 255)}.0/24`;
        case "macaddr": return ["02", hex(), hex(), hex(), hex(), hex()].join(":");
        case "macaddr8": return ["02", hex(), hex(), "ff", "fe", hex(), hex(), hex()].join(":");
        case "xml": return `<sample n="${i + 1}"/>`;
        case "hierarchyid": return `/${n}/${i + 1}/`;
        default: return null;
      }
    };
    // the columns of one key take their values from the same row
    let keyRows = {};
    const keyRow = (c) => (keyRows[c.fk.key.map((p) => p.column).join()] ||= refRows[c.name].length ? pick(refRows[c.name]) : null);
    const value = (c, i) => {
      if (c.hasTransformer) {
        if (!shown[c.name].length && c.nullable) return null;
        const like = shown[c.name].length ? pick(shown[c.name]) : "";
        if (typeof like !== "string") return typeof like === "object" ? JSON.stringify(like) : String(like);
      }
      if (c.fk && oneToOne(c)) return c.nullable ? null : c.fk.key ? refRows[c.name][i % refRows[c.name].length]?.[c.fk.column] : refKeys[c.name][i % refKeys[c.name].length];
      if (c.fk?.key) return keyRow(c)?.[c.fk.column] ?? null;
      if (c.fk) return refKeys[c.name].length ? pick(refKeys[c.name]) : null;
      if (c.type === "set") return c.enumValues.length ? JSON.stringify(c.enumValues.filter((v, n) => n === i % c.enumValues.length || Math.random() < 0.3)) : undefined;
      if (c.isArray && c.type !== "array") {
        const items = [i, i + 1].map((n) => value({ ...c, type: c.type === "simple-array" ? "text" : c.type, group: c.itemGroup || c.group, isArray: false }, n));
        if (items.some((v) => v === null || v === undefined)) return undefined;
        return JSON.stringify(c.group === "json" ? items.map((v) => JSON.parse(v)) : items);
      }
      if (c.group === "enum") return c.enumValues.length ? pick(c.enumValues) : null;
      if (c.group === "boolean") return Math.random() < 0.5;
      const clock = () => [int(0, 23), int(0, 59), int(0, 59)].map(pad2).join(":");
      if (c.group === "time") return clock();
      const own = special(c, i);
      if (own !== null) return own;
      if (c.group === "datetime") {
        const d = new Date(Date.now() - int(0, 365 * 24 * 3600) * 1000);
        return c.type === "date" ? d.toISOString().slice(0, 10) : d.toISOString();
      }
      if (c.group === "numeric") {
        const exact = /decimal|numeric/.test(`${c.type} ${c.dbType || ""}`) && c.precision;
        const places = exact ? Math.min(c.scale ?? 0, 2) : 2;
        // decimal(4,2) takes nothing above 99.99
        const most = exact ? Math.min(1000, 10 ** (c.precision - (c.scale ?? 0))) : 1000;
        if (/decimal|numeric|money|float|double|real/.test(`${c.type} ${c.dbType || ""}`)) return (Math.floor(Math.random() * most * 10 ** places) / 10 ** places).toFixed(places);
        const tiny = /^tinyint/.test(c.type);
        return String(c.isPrimary ? (tiny ? 1 + i : /^(smallint|int2)$/.test(c.type) ? int(1, 32000) : Date.now() % 1e6 * 100 + i) : int(0, tiny ? 100 : 1000));
      }
      if (/^(geometry|geography|point)$/.test(c.type)) { // sample points on dry land, whatever the column takes
        const [lon, lat] = pick([[-0.12, 51.5], [139.69, 35.68], [36.82, -1.29], [-79.38, 43.65], [10.75, 59.91]]);
        if (c.group === "json") return JSON.stringify({ type: "Point", coordinates: [lon, lat] });
        return `POINT(${lon} ${lat})`;
      }
      if (c.group === "json") return c.isArray || c.type === "array" ? JSON.stringify([words(1), words(1)]) : JSON.stringify({ sample: true, n: i + 1 });
      // MongoDB references carry no relation metadata, and a made-up id would point nowhere: leave them unset
      if (c.type === "objectid") return undefined;
      if (c.isArray) return [words(1), words(1)].join(",");
      if (/uuid|uniqueidentifier/.test(`${c.type} ${c.dbType || ""}`)) return uuid();
      if (c.group === "raw" && c.type !== "tsvector" && !isMongo()) return undefined; // a type of its own, which words don't fit
      const name = c.name.toLowerCase();
      const first = pick(FIRST), last = pick(LAST);
      if (/e-?mail/.test(name)) return fit(c, `${first}.${last}.${tag()}@example.com`.toLowerCase());
      if (/^(first_?name|given_?name)$/.test(name)) return fit(c, first);
      if (/^(last_?name|family_?name|surname)$/.test(name)) return fit(c, last);
      if (/(^|_)(full_?)?name$|^display_?name$|^author$/.test(name)) return fit(c, `${first} ${last}`);
      if (/user_?name|login|handle/.test(name)) return fit(c, `${first}${tag()}`.toLowerCase());
      if (/url|website|link|homepage/.test(name)) return fit(c, `https://example.com/${tag()}`);
      if (/phone|mobile|tel/.test(name)) return fit(c, `+1 555 01${String(int(0, 99)).padStart(2, "0")}`);
      if (/slug/.test(name)) return fit(c, `${words(2).replace(/ /g, "-")}-${tag()}`);
      if (/colou?r/.test(name)) return fit(c, pick(["red", "green", "blue", "orange", "purple"]));
      if (/city/.test(name)) return fit(c, pick(["Lisbon", "Osaka", "Nairobi", "Toronto", "Oslo"]));
      if (/country/.test(name)) return fit(c, pick(["Portugal", "Japan", "Kenya", "Canada", "Norway"]));
      if (/title|label|subject|headline/.test(name)) return fit(c, `${words(3).replace(/^./, (ch) => ch.toUpperCase())} ${i + 1}`);
      if (/body|content|description|bio|notes?|text|summary|comment|message/.test(name)) return fit(c, words(12).replace(/^./, (ch) => ch.toUpperCase()) + ".");
      if (/code|sku|key|token/.test(name)) return fit(c, `${tag().toUpperCase()}-${i + 1}`);
      return fit(c, `${words(2)} ${tag()}`);
    };
    // keys made of foreign keys (junction tables) must not repeat within the batch
    const seen = new Set();
    const pkOf = (row) => JSON.stringify(t.primaryKeys.map((k) => String(row[k])));
    // in a junction table, also keep clear of the pairs that already exist (the first 500)
    if (t.kind === "junction") for (const row of (await call("query", { table: t.id, pageIndex: 0, pageSize: 500, count: false })).rows) seen.add(pkOf(row));
    return Array.from({ length: n }, (_, i) => {
      let row;
      for (let tries = 0; tries < 30; tries++) {
        keyRows = {};
        row = Object.fromEntries(cols.map((c) => [c.name, value(c, i)]));
        const type = cols.find((c) => c.entities);
        if (type) {
          // a row of the entity shown, or of one that extends it, with that entity's columns only
          const [all, ...kinds] = type.enumValues;
          row[type.name] = type.entities[all] === t.id ? pick(kinds) : kinds.find((k) => type.entities[k] === t.id);
          const its = S.tables.get(type.entities[row[type.name]]);
          if (its) for (const k of Object.keys(row)) if (!its.columns.some((c) => c.name === k)) delete row[k];
        }
        if (!t.primaryKeys.length || t.primaryKeys.some((k) => !(k in row)) || !seen.has(pkOf(row))) break;
      }
      seen.add(pkOf(row));
      return row;
    });
  }
  function removeDraft(ni) {
    if (waitForSave()) return;
    checkpoint();
    S.newRows.splice(ni, 1);
    S.focus = null;
    render();
  }
  /**
   * What the last save changed, to put back: each edited row's earlier values (found by its key
   * after the save) and the keys of inserted rows. Kept until the next save, or until the table changes.
   */
  let lastSave = null;
  async function save() {
    if (saving || !hasPending()) return; // Ctrl+S once more: what was typed since stays for the next save
    saving = true;
    let saved;
    try {
      saved = await saveStaged();
    } finally {
      saving = false;
    }
    // counting a big table takes a while: nothing has to wait for that
    if (saved && S.table === saved && S.view === "table") await load({ keep: true });
  }
  /**
   * Send what is staged now. What is typed while the server works is not part of it, and stays
   * staged: a new row by itself, a change to a row that is being saved as an edit of the saved row.
   * Gives the table whose rows changed, or nothing when they were not saved.
   */
  async function saveStaged() {
    const t = T();
    const sent = snapshot();
    const drafts = [...S.newRows];
    const started = resets;
    const here = () => resets === started; // false once other rows have been asked for
    const differs = (a, b) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);
    fkLabels.clear(); // a saved row may be one that a label shows
    const btn = $("#save-btn");
    btn.disabled = true;
    const undo = { table: t.id, revert: [], inserted: [] };
    const before = new Map([...sent.edits.keys()].map((ri) => [ri, S.rows[ri]]));
    let undoable = t.primaryKeys.length > 0;
    try {
      // like Prisma Studio: untouched required text columns are inserted as empty strings
      const rows = sent.newRows.map((row) => {
        const out = { ...row };
        for (const c of t.columns) if (!(c.name in out) && isRequired(c) && c.group === "string" && !c.fk) out[c.name] = "";
        return out;
      });
      // with the values the edited cells had when loaded, so the server can refuse a save over someone else's change
      const json = new Set(t.columns.filter(holdsJson).map((c) => c.name));
      const updates = [...sent.edits.entries()].map(([ri, changes]) => ({
        row: Object.fromEntries(t.primaryKeys.map((k) => [k, before.get(ri)[k]])),
        changes,
        // JSON by its text, so that every digit counts
        original: Object.fromEntries(Object.keys(changes).map((k) => { const v = before.get(ri)[k]; return [k, (json.has(k) && typeof v === "string" ? { $json: v } : isHeavy(v) ? { $studioLarge: binarySize(v.$binary) } : v) ?? null]; })),
      }));
      for (const [ri, changes] of sent.edits) {
        const old = before.get(ri);
        undo.revert.push({
          row: Object.fromEntries(t.primaryKeys.map((k) => [k, k in changes ? changes[k] : old[k]])),
          changes: Object.fromEntries(Object.keys(changes).map((k) => [k, old[k] ?? null])),
        });
        if (Object.keys(changes).some((k) => isLarge(old[k]) || isHeavy(old[k]))) undoable = false; // its content was never here, or is more than a request takes
      }
      // new rows and edits go together: if one of them can't be saved, none is, and all stay staged
      const request = { table: t.id, rows, updates, largeOver: largeOver(t) };
      let r;
      while (!r) {
        try {
          r = await call("save", request);
        } catch (e) {
          if (e.name === "RowExists" && !request.existing) {
            if (!confirm(`${e.message}\n\nChange the rows in the table to the values of your new rows? This can't be undone. Cancel keeps your new rows unsaved, so that you can give them another key.`)) throw e;
            request.existing = "update";
            undoable = false; // undoing an insert deletes the row, and these were there before
          } else if (e.name === "EditConflict" && request.updates === updates) {
            if (!confirm(`${e.message}\n\nOverwrite those changes with your values? Cancel keeps your edits unsaved: refresh to see the current values.`)) throw e;
            request.updates = updates.map(({ row, changes }) => ({ row, changes }));
          } else throw e;
        }
      }
      undo.inserted = r.inserted;
      // a moment with the digits after its milliseconds, which the grid doesn't show
      r.former?.forEach((x, i) => Object.assign(undo.revert[i].changes, x));
      // a trigger may have given the row another key, or on SQL Server an answer of its own that hides it
      if (undo.inserted.length !== rows.length || undo.inserted.some((x) => !x)) undoable = false;
      if (here()) {
        S.newRows = S.newRows.filter((d) => !drafts.includes(d));
        drafts.forEach((d, i) => {
          if (!r.inserted[i]) return;
          const [row] = jsonAsText(t, [{ ...r.inserted[i] }]);
          savedDrafts.set(d, row);
          for (const k of Object.keys(d)) if (differs(d[k], sent.newRows[i][k])) setCell({ kind: "new", data: d }, k, d[k]);
        });
        [...sent.edits].forEach(([ri, changes], i) => {
          const now = S.edits.get(ri) || {}, old = before.get(ri), left = {};
          for (const k of new Set([...Object.keys(now), ...Object.keys(changes)])) {
            if (!(k in now)) left[k] = old[k] ?? null; // typed back to what it was
            else if (!(k in changes) || differs(now[k], changes[k])) left[k] = now[k];
          }
          if (r.updated[i]) Object.assign(old, jsonAsText(t, [{ ...r.updated[i] }])[0]);
          if (Object.keys(left).length) S.edits.set(ri, left); else S.edits.delete(ri);
        });
        if (drafts.length && S.view === "table") render(); // saved, even if loading the rows again fails
      }
      // what undoing finds in the table, unless someone changes it first
      undo.revert.forEach((x, i) => { const now = r.updated[i]; if (now) x.original = Object.fromEntries(Object.keys(x.changes).map((k) => [k, now[k] ?? null])); });
      const n = rows.length + updates.length;
      const later = here() && hasPending();
      if (here() && !later) resetPending();
      else if (later) undoStack.length = redoStack.length = 0;
      lastSave = undoable ? undo : null;
      if (lastSave) toast(`Saved ${plural(n, "row")}`, false, { action: { label: "Undo", run: undoLastSave }, ms: 10000 });
      else toast(`Saved ${plural(n, "row")}`);
      if (later) toast("What you changed while it was saving is not saved yet");
      refreshRowSizes();
      return t.id;
    } catch (e) {
      const isNew = e.at?.in === "rows", at = e.at?.index;
      const draft = isNew ? S.newRows.indexOf(drafts[at]) : -1, edited = isNew ? -1 : [...sent.edits.keys()][at] ?? -1;
      // of one row there is nothing to say; it may also have gone while the server worked
      if (sent.newRows.length + sent.edits.size < 2 || !here() || (draft < 0 && edited < 0)) { toast(e.message, true); return; }
      toast(`${isNew ? `New row ${(draft + 1).toLocaleString()} of ${S.newRows.length.toLocaleString()}` : t.primaryKeys.map((k) => `${k} ${asText(before.get(edited)[k])}`).join(", ") || `Row ${edited + 1}`}: ${e.message}\nNothing was saved.`, true);
      if (S.view !== "table") return;
      const c = gridColumns().findIndex(({ key }) => ["()", "''", '""', "``", "[]"].some(([a, b]) => e.message.includes(a + key + b)));
      S.focus = { r: isNew ? draft : S.newRows.length + edited, c: Math.max(0, c) };
      S.anchor = null;
      paintFocus();
    } finally {
      btn.disabled = false;
    }
  }
  const pkOf = (row) => Object.fromEntries(T().primaryKeys.map((k) => [k, row[k]]));
  /** Put back what the last save changed: earlier values of edited cells, and no inserted rows. */
  async function undoLastSave() {
    const u = lastSave;
    if (!u || waitForSave()) return;
    if (u.table !== S.table || hasPending()) { toast(u.table !== S.table ? "Open that table again to undo its last save" : "Save or discard your edits first", true); return; }
    lastSave = null;
    $("#toast").querySelectorAll(".toast.with-action").forEach((x) => x.remove());
    try {
      // all of it in one transaction; changes made since the save are not undone with it, unless you say so
      const request = { table: u.table, updates: u.revert, deletes: u.inserted, asLoaded: true, largeOver: largeOver(T()) };
      for (let done = false; !done; ) {
        try {
          await call("save", request);
          done = true;
        } catch (e) {
          if (e.name !== "EditConflict") throw e;
          const why = e.message.replace("since you loaded", "after you saved");
          if (!confirm(`${why}\n\nUndo your save anyway? Those later changes are lost.`)) throw new Error(why);
          // each kind is asked about by itself
          if (e.message.startsWith("Not deleted")) Object.assign(request, { deletes: u.inserted.map(pkOf), asLoaded: false });
          else request.updates = u.revert.map(({ row, changes }) => ({ row, changes }));
        }
      }
      const n = u.revert.length + u.inserted.length;
      toast(`Undid the last save (${plural(n, "row")})`);
      await load({ keep: true });
    } catch (e) {
      toast(`Could not undo: ${e.message}`, true);
    }
  }
  async function deleteSelected() {
    if (isReadOnly() || waitForSave()) return;
    const n = S.selected.size;
    if (!n || !confirm(`Delete ${plural(n, "row")} from ${titleOf(T())}? This cannot be undone.`)) return;
    const table = S.table;
    const rows = [...S.selected].map((ri) => S.rows[ri]);
    saving = true;
    try {
      const r = await call("delete", { table, rows: rows.map(pkOf) });
      toast(`Deleted ${plural(r.affected, "row")}`);
      refreshRowSizes();
      if (S.table !== table) return;
      // only what was staged for these rows goes with them
      const gone = new Set(rows.map(placeKey));
      for (const ri of [...S.edits.keys()]) if (gone.has(placeKey(S.rows[ri]))) S.edits.delete(ri);
      for (const ri of [...S.selected]) if (gone.has(placeKey(S.rows[ri]))) S.selected.delete(ri);
      undoStack.length = redoStack.length = 0;
      S.focus = S.anchor = null;
    } catch (e) {
      return toast(e.message, true);
    } finally {
      saving = false;
    }
    await load({ keep: true });
  }

  /* ---------- sort / relations ---------- */
  /** Sets one column's place in the sort: dir "asc", "desc" or null (out of the sort). */
  function setSort(col, dir, additive) {
    if (!confirmDiscard()) return;
    const i = S.sort.findIndex((s) => s.column === col);
    if (additive) {
      const rest = S.sort.filter((s) => s.column !== col);
      if (dir) rest.splice(i < 0 ? rest.length : i, 0, { column: col, direction: dir });
      S.sort = rest;
    } else S.sort = dir ? [{ column: col, direction: dir }] : [];
    S.page = 0;
    resetPending();
    writeHash();
    load({ keepCount: true });
  }
  /** Right-click on a column header: sort, filter, pin, fit, hide, copy the name. */
  function openHeaderMenu(gc, th) {
    const c = gc.col;
    const name = gc.rel ? gc.rel.name : c.name;
    const si = c ? S.sort.findIndex((s) => s.column === c.name) : -1;
    const dir = si >= 0 ? S.sort[si].direction : null;
    const others = S.sort.some((s) => !c || s.column !== c.name);
    const item = (icon, label, fn, extra = {}) => el("button", { class: "m-item", role: "menuitem", ...extra, onclick: () => { closeFloating(); fn(); } }, ico(icon), label);
    const items = [el("div", { class: "m-group", text: gc.joined ? `${c.joined.path}.${c.joined.column}` : name })];
    if (c) {
      items.push(
        item("up", "Sort ascending", () => setSort(c.name, "asc"), { class: "m-item" + (dir === "asc" && S.sort.length === 1 ? " cur" : ""), "data-act": "sort-asc" }),
        item("down", "Sort descending", () => setSort(c.name, "desc"), { class: "m-item" + (dir === "desc" && S.sort.length === 1 ? " cur" : ""), "data-act": "sort-desc" }));
      if (others) items.push(item("plus", dir ? `Switch to ${dir === "asc" ? "descending" : "ascending"}, keep other sorts` : "Add to sort, ascending", () => setSort(c.name, dir === "asc" ? "desc" : "asc", true), { "data-act": "sort-add" }));
      if (dir) items.push(item("x", "Remove from sort", () => setSort(c.name, null, true), { "data-act": "sort-clear" }));
      items.push(el("div", { class: "m-sep" }),
        item("filter", "Filter by this column…", () => addPill({ kind: "ColumnFilter", id: uid(), column: c.name, operator: null, value: "", after: "and" }), { "data-act": "filter" }));
    }
    items.push(el("div", { class: "m-sep" }),
      item("pin", gc.pinned ? "Unpin column" : "Pin column", () => togglePin(gc.key), { "data-act": "pin" }),
      item("fit", "Fit width to values", () => fitColumns(gc.key), { "data-act": "fit" }),
      gc.joined
        ? item("x", "Remove joined column", () => setJoins(joinKeys().filter((k) => k !== c.name)), { "data-act": "unjoin" })
        : item("eye", "Hide column", () => setHidden([...hiddenKeys(), gc.key]), { "data-act": "hide" }),
      item("copy", "Copy name", () => copyText(gc.joined ? c.name : name).then(() => toast(`Copied “${gc.joined ? c.name : name}”`), () => toast("Clipboard is not available here", true)), { "data-act": "copy-name" }));
    const m = $("#menu");
    const list = el("div", { class: "m-items", role: "menu", "aria-label": `Column ${name}` }, items);
    list.addEventListener("keydown", (e) => {
      const all = [...list.querySelectorAll(".m-item")];
      const i = all.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length].focus(); }
      else if (e.key === "Home" || e.key === "End") { e.preventDefault(); all[e.key === "Home" ? 0 : all.length - 1].focus(); }
      else if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeFloating(); $("#grid-wrap").focus({ preventScroll: true }); }
    });
    m.replaceChildren(list);
    floatingOnClose = null;
    place(m, th, { width: 260 });
    m.querySelector(".m-item")?.focus();
  }
  function toggleSort(col, additive) {
    if (!confirmDiscard()) return;
    const i = S.sort.findIndex((s) => s.column === col);
    const next = i < 0 ? { column: col, direction: "asc" } : S.sort[i].direction === "asc" ? { column: col, direction: "desc" } : null;
    if (additive) {
      S.sort = S.sort.filter((s) => s.column !== col);
      if (next) S.sort.splice(i < 0 ? S.sort.length : i, 0, next);
    } else S.sort = next ? [next] : [];
    S.page = 0;
    resetPending();
    writeHash();
    load({ keepCount: true });
  }
  /** A link that opens the table filtered to this row (by primary key), with the row in the preview. */
  function rowLink(dr) {
    const t = T();
    const p = new URLSearchParams();
    if (S.schema) p.set("schema", S.schema);
    setTable(p, t);
    p.set("view", "table");
    p.set("filter", JSON.stringify(eqFilter(t.primaryKeys.map((k) => [k, cellText(dr.data[k])]))));
    p.set("row", "1");
    const url = new URL(location.href);
    url.searchParams.delete("token"); // never share the access token, even if it is still in the address
    url.hash = p.toString();
    return url.toString();
  }
  function copyRowLink(dr) {
    copyText(rowLink(dr)).then(() => toast("Copied a link to this row"), () => toast("Clipboard is not available here", true));
  }
  const eqFilter = (pairs) => ({ kind: "FilterGroup", id: "root", after: "and", filters: pairs.map(([column, value]) => ({ kind: "ColumnFilter", id: uid(), column, operator: "=", value: isBinary(value) ? binaryText(value) : value, after: "and" })) });
  /** The referenced columns and the values that a foreign-key cell looks for: all of a key of several columns, from its row. */
  const fkPairs = (c, value, dr) => (c.fk.key || [{ column: c.name, references: c.fk.column }])
    .map((p) => [p.references, p.column === c.name ? value : cellValue(dr, p.column)])
    .filter(([, v]) => v !== null && v !== undefined && v !== "");
  const fkWhere = (c, value, dr) => fkPairs(c, value, dr).map(([k, v]) => `${k} = ${masked(c, value) ? MASK : asText(v)}`).join(" and ");
  const followFk = (c, value, dr) => openTable(c.fk.entity, { filter: eqFilter(fkPairs(c, value, dr)) });
  /** The table and filter that list a row's related rows. */
  const relationTarget = (r, row) => r.junction
    ? { table: r.junction.entity, filter: eqFilter(r.junction.ownerColumns.map((p) => [p.column, row[p.referencedColumn]])) }
    : { table: r.target, filter: eqFilter(r.inverseJoinColumns.map((p) => [p.column, row[p.referencedColumn]])) };
  function followRelation(r, row) {
    const { table, filter } = relationTarget(r, row);
    openTable(table, { filter });
  }
  /* how many related rows each relation has, for the row preview; cleared whenever the grid loads */
  const relCounts = new Map();
  function relationCount(r, row) {
    const { table, filter } = relationTarget(r, row);
    const k = JSON.stringify([table, filter.filters.map((f) => [f.column, f.value])]);
    if (!relCounts.has(k)) {
      relCounts.set(k, call("query", { table, pageIndex: 0, pageSize: 1, filter }, { quiet: true }).then((res) => res.filteredRowCount, () => null));
    }
    return relCounts.get(k);
  }
  /**
   * What a foreign key points at, in words: the referenced row's name-like field ("name", "title",
   * "email"…, else its first other text field), e.g. "user: Donald Knuth". One quiet lookup per
   * value, cached until the tables are loaded again; null when there is nothing to show.
   */
  const fkLabels = new Map();
  function fkLabel(c, value, dr) {
    const t = S.tables.get(c.fk.entity);
    if (!t || value === null || value === undefined) return Promise.resolve(null);
    const pairs = fkPairs(c, value, dr);
    if (c.fk.key && pairs.length < c.fk.key.length) return Promise.resolve(null); // half a key points nowhere
    const key = `${c.fk.entity}|${JSON.stringify(pairs.map(([k, v]) => [k, asText(v)]))}`;
    if (!fkLabels.has(key)) {
      const pick = labelColumn(t);
      fkLabels.set(key, !pick || pairs.some(([k]) => k === pick.name) ? Promise.resolve(null) : call("query", { table: t.id, pageIndex: 0, pageSize: 1, count: false, filter: eqFilter(pairs) }, { quiet: true })
        .then((r) => {
          const row = r.rows[0];
          if (!row) return `${t.tableName}: no row with ${fkWhere(c, value, dr)}`;
          const v = row[pick.name];
          return v === null || v === undefined || v === "" ? null : `${t.tableName}: ${asText(v).slice(0, 120)}`;
        })
        .catch(() => null));
    }
    return fkLabels.get(key);
  }
  /** The link a table view with this filter has (as writeHash writes it), for opening it in a new tab. */
  function tableLink(id, filter) {
    const t = S.tables.get(id);
    if (!t) return "#";
    const p = new URLSearchParams();
    p.set("schema", schemaOf(t));
    setTable(p, t);
    p.set("view", "table");
    p.set("filter", JSON.stringify(filter));
    return "#" + p.toString();
  }
  const fkLink = (c, value, dr) => tableLink(c.fk.entity, eqFilter(fkPairs(c, value, dr)));
  const relationLink = (r, row) => { const { table, filter } = relationTarget(r, row); return tableLink(table, filter); };
  /** Ctrl/Cmd, Shift or a middle click on a link: the browser opens it elsewhere, Studio stays. */
  const newTabClick = (e) => e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1;

  /* ---------- filters: column menu + pills ---------- */
  const OPS = [
    { group: "Comparison", items: [["=", "Equal", "="], ["!=", "Not equal", "!="], [">", "Greater than", ">"], [">=", "Greater than or equal", ">="], ["<", "Less than", "<"], ["<=", "Less than or equal", "<="]] },
    { group: "Text", items: [["contains", "Contains", "ILIKE"], ["not contains", "Does not contain", "NOT ILIKE"], ["starts with", "Starts with", "x%"], ["ends with", "Ends with", "%x"], ["like", "Matches pattern", "LIKE"]] },
    { group: "List", items: [["in", "Is one of", "IN"], ["not in", "Is not one of", "NOT IN"], ["between", "Is between", "a..b"]] },
    { group: "Null checks", items: [["is null", "Is null", "IS"], ["is not null", "Is not null", "IS NOT"], ["is empty", "Is empty", "NULL or ''"], ["is not empty", "Is not empty", "has text"]] },
  ];
  const opLabel = (op) => { for (const g of OPS) for (const [v, l] of g.items) if (v === op) return l; return op; };
  const NO_VALUE = new Set(["is null", "is not null", "is empty", "is not empty"]);

  /** Searchable menu (used for columns and operators). items: [{label, hint, icon, group, onSelect}] */
  /** How well a label matches a search: exact, prefix, start of a word, anywhere (lower is better). */
  const matchRank = (label, q) => { const l = label.toLowerCase(); return l === q ? 0 : l.startsWith(q) ? 1 : new RegExp(`(^|[^a-z0-9])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(l) ? 2 : 3; };
  function openSearchMenu(anchor, placeholder, items, { width = 320, rank = false } = {}) {
    const m = $("#menu");
    const input = el("input", { type: "text", placeholder, "aria-label": placeholder });
    const list = el("div", { class: "m-items", role: "listbox", "aria-label": placeholder });
    let cur = 0;
    let visible = [];
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      visible = items.filter((it) => !q || it.label.toLowerCase().includes(q) || (it.hint || "").toLowerCase().includes(q));
      // best matches first within each group, groups in their own order
      if (rank && q) {
        const order = [...new Set(visible.map((it) => it.group))];
        visible = visible.map((it, i) => ({ it, i, g: order.indexOf(it.group), r: matchRank(it.label, q) }))
          .sort((a, b) => a.g - b.g || a.r - b.r || a.i - b.i).map((x) => x.it);
      }
      cur = Math.min(cur, Math.max(0, visible.length - 1));
      const nodes = [];
      let lastGroup = null;
      visible.forEach((it, i) => {
        if (it.group && it.group !== lastGroup) { nodes.push(el("div", { class: "m-group", text: it.group })); lastGroup = it.group; }
        if (it.sepBefore && i > 0) nodes.push(el("div", { class: "m-sep" }));
        nodes.push(el("button", { class: "m-item" + (i === cur ? " cur" : ""), role: "option", onmouseenter: () => { cur = i; mark(); }, onclick: () => { closeFloating(); it.onSelect(); } },
          it.icon ? ico(it.icon) : null, el("span", { text: it.label }), it.hint ? el("span", { class: "hint", text: it.hint }) : null));
      });
      list.replaceChildren(...(nodes.length ? nodes : [el("div", { class: "m-group", text: "No matches" })]));
    };
    const mark = () => list.querySelectorAll(".m-item").forEach((b, i) => b.classList.toggle("cur", i === cur));
    input.addEventListener("input", () => { cur = 0; draw(); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); cur = Math.min(visible.length - 1, cur + 1); mark(); list.querySelectorAll(".m-item")[cur]?.scrollIntoView({ block: "nearest" }); }
      else if (e.key === "ArrowUp") { e.preventDefault(); cur = Math.max(0, cur - 1); mark(); list.querySelectorAll(".m-item")[cur]?.scrollIntoView({ block: "nearest" }); }
      else if (e.key === "Enter") { e.preventDefault(); const it = visible[cur]; if (it) { closeFloating(); it.onSelect(); } }
      else if (e.key === "Escape") { e.preventDefault(); closeFloating(); }
    });
    m.replaceChildren(el("div", { class: "m-search" }, ico("search"), input), list);
    draw();
    floatingOnClose = null;
    place(m, anchor, { width });
    input.focus();
  }

  function openFilterMenu() {
    const t = T();
    if (!t) return;
    const items = [];
    if (!S.meta.readOnly) {
      items.push(isMongo()
        ? { label: "Mongo query document", hint: "Raw JSON", icon: "code", onSelect: () => addPill({ kind: "SqlFilter", id: uid(), sql: "", after: "and" }) }
        : { label: "SQL WHERE clause", hint: "Raw SQL", icon: "code", onSelect: () => addPill({ kind: "SqlFilter", id: uid(), sql: "", after: "and" }) });
    }
    orderedColumns(t).forEach((c, i) => items.push({ label: c.name, hint: c.dbType || c.type, icon: "db", sepBefore: i === 0 && items.length > 0, onSelect: () => addPill({ kind: "ColumnFilter", id: uid(), column: c.name, operator: null, value: "", after: "and" }) }));
    joinedColumns(t).forEach((c, i) => items.push({ label: c.name, hint: `joined · ${c.dbType || c.type}`, icon: "link", sepBefore: i === 0, onSelect: () => addPill({ kind: "ColumnFilter", id: uid(), column: c.name, operator: null, value: "", after: "and" }) }));
    openSearchMenu($("#filter-btn"), "Select column to filter…", items);
  }
  function addPill(p) {
    S.pills.push(p);
    renderFilterBar();
    if (p.kind === "ColumnFilter") openOperatorMenu(p);
    else focusPill(p);
  }
  /** Focus a pill's value box synchronously so fast typing is never lost. */
  function focusPill(p) {
    const input = document.querySelector(`.pill[data-id="${p.id}"] input`);
    if (input) { input.focus(); input.setSelectionRange?.(input.value.length, input.value.length); }
  }
  function openOperatorMenu(p) {
    const anchor = document.querySelector(`.pill[data-id="${p.id}"] .op`);
    if (!anchor) return;
    const items = [];
    for (const g of OPS) for (const [v, label, hint] of g.items) items.push({ label, hint, group: g.group, onSelect: () => { p.operator = v; p.dirty = true; renderFilterBar(); if (NO_VALUE.has(v)) applyPills(); else focusPill(p); } });
    openSearchMenu(anchor, "Select operator…", items);
  }
  /** Pills mirror the applied filter (flattened) plus drafts. */
  function pillsFromFilter() {
    const flat = [];
    const walk = (g) => g.filters.forEach((f) => (f.kind === "FilterGroup" ? walk(f) : flat.push({ ...f })));
    walk(S.filter);
    S.pills = flat;
  }
  function renderFilterBar() {
    const bar = $("#filter-bar");
    if (!S.pills.length) { bar.classList.add("hidden"); bar.replaceChildren(); renderToolbarFilterState(); return; }
    bar.classList.remove("hidden");
    const nodes = [];
    S.pills.forEach((p, i) => {
      if (i > 0) {
        const prev = S.pills[i - 1];
        nodes.push(el("button", { class: "pill", title: "Click to switch AND / OR", onclick: () => { prev.after = prev.after === "or" ? "and" : "or"; applyPills(); } }, el("span", { class: "join", text: prev.after || "and" })));
      }
      const remove = el("button", { class: "remove", title: "Remove filter", "aria-label": "Remove filter", onclick: () => { S.pills.splice(i, 1); applyPills(); } }, ico("x"));
      const apply = el("button", { class: "apply", title: "Apply filter (Enter)", "aria-label": "Apply filter", onclick: () => applyPills() }, ico("check"));
      if (p.kind === "SqlFilter") {
        const failed = !!S.loadError && !p.dirty && S.filter.filters.some((f) => f.id === p.id);
        nodes.push(el("div", { class: "pill" + (p.dirty ? " dirty" : "") + (failed ? " error" : ""), "data-id": p.id, title: failed ? S.loadError : null },
          el("span", { class: "col" }, ico(failed ? "err" : "code"), el("span", { text: isMongo() ? "QUERY" : "WHERE" })),
          el("input", { class: "val sqlv", type: "text", value: p.sql, placeholder: isMongo() ? "{ views: { $gt: 100 } }" : `"views" > 100`, "aria-label": isMongo() ? "Mongo query document" : "SQL WHERE clause", spellcheck: "false",
            oninput: (e) => { p.sql = e.target.value; p.dirty = true; e.target.closest(".pill").classList.add("dirty"); },
            onkeydown: (e) => { if (e.key === "Enter") applyPills(); } }),
          apply, remove));
      } else {
        const c = columnByName(p.column);
        // the values a boolean or enum column can hold, offered as suggestions under the value box
        const choices = !c || c.isArray ? [] : c.group === "boolean" ? ["true", "false"] : c.enumValues?.length ? c.enumValues.map(String) : [];
        if (choices.length && p.operator !== "in" && !(p.operator && NO_VALUE.has(p.operator))) nodes.push(el("datalist", { id: `vals-${p.id}` }, choices.map((v) => el("option", { value: v }))));
        nodes.push(el("div", { class: "pill" + (p.dirty ? " dirty" : ""), "data-id": p.id },
          el("span", { class: "col", title: p.column }, ico(T().columns.some((x) => x.name === p.column) ? "db" : "link"), el("span", { text: p.column })),
          el("button", { class: "op" + (p.operator ? "" : " unset"), onclick: () => openOperatorMenu(p) }, p.operator ? opLabel(p.operator) : "Select operator…"),
          p.operator && NO_VALUE.has(p.operator) ? null : el("input", {
            class: "val" + (c && c.group === "datetime" ? " date" : ""), type: "text", value: p.value ?? "",
            placeholder: p.operator === "in" || p.operator === "not in" ? (choices.length ? choices.slice(0, 3).join(", ") : "a, b, c") : p.operator === "between" ? (c && c.group === "datetime" ? "2026-01-01..2026-01-31" : "10..20  (or 10..  ..20)") : c && c.group === "datetime" ? (c.type === "date" ? "2026-01-31 or today-7d" : "2026-01-31T00:00:00Z or now-7d") : choices.length ? choices.slice(0, 3).join(" / ") + (choices.length > 3 ? " / …" : "") : "Empty",
            title: c && c.group === "datetime" ? "A date, or a relative one: now, today, yesterday, tomorrow, optionally ± an offset (today-7d, now-2h, today+1mo). Relative dates stay current in saved views and links." : null,
            "aria-label": `Value for ${p.column}`,
            list: choices.length && p.operator !== "in" ? `vals-${p.id}` : null,
            oninput: (e) => { p.value = e.target.value; p.dirty = true; e.target.closest(".pill").classList.add("dirty"); },
            onkeydown: (e) => { if (e.key === "Enter") applyPills(); },
          }),
          apply, remove));
      }
    });
    // with two or more filters, one click removes them all (search stays: it has its own clear button)
    if (S.pills.length > 1) nodes.push(el("button", { class: "pill-clear", id: "filters-clear", type: "button", title: "Remove every filter", onclick: () => { S.pills = []; applyPills(); $("#filter-btn").focus(); } }, ico("x"), "Clear all"));
    bar.replaceChildren(...nodes);
    renderToolbarFilterState();
  }
  /** Applied filters show as a count on the filter button (not a ring, which reads as keyboard focus). */
  function renderToolbarFilterState() {
    if (!T()) return;
    const count = (g) => g.filters.reduce((n, f) => n + (f.kind === "FilterGroup" ? count(f) : 1), 0);
    const n = count(S.filter);
    const badge = $("#filter-count");
    badge.textContent = n ? String(n) : "";
    badge.classList.toggle("hidden", !n);
    $("#filter-btn").classList.toggle("active", n > 0);
    $("#filter-btn").setAttribute("aria-label", n ? `Add filter, ${plural(n, "filter")} applied` : "Add filter");
  }
  function applyPills() {
    if (!confirmDiscard()) {
      // the rows stay as they are, and so do the filters on them; what is still being typed stays too
      const now = S.pills;
      pillsFromFilter();
      const on = S.pills;
      S.pills = [...on.map((f) => now.find((p) => p.id === f.id && p.dirty) || f), ...now.filter((p) => !on.some((f) => f.id === p.id))];
      return renderFilterBar();
    }
    // a pill is applied once it is complete; an empty value only makes sense for text columns
    const complete = (p) => {
      if (p.kind === "SqlFilter") return !!p.sql.trim();
      if (p.kind !== "ColumnFilter" || !p.operator) return false;
      if (NO_VALUE.has(p.operator) || String(p.value ?? "").trim() !== "") return true;
      const c = columnByName(p.column);
      return !!c && c.group === "string" && !["in", "not in", "like", "between"].includes(p.operator);
    };
    const ready = S.pills.filter(complete);
    S.filter = {
      kind: "FilterGroup", id: "root", after: "and",
      filters: ready.map((p) => (p.kind === "SqlFilter"
        ? { kind: "SqlFilter", id: p.id, sql: p.sql, after: p.after || "and" }
        : { kind: "ColumnFilter", id: p.id, column: p.column, operator: p.operator, value: NO_VALUE.has(p.operator) ? null : p.value, after: p.after || "and" })),
    };
    S.pills.forEach((p) => (p.dirty = false));
    S.page = 0;
    resetPending();
    writeHash();
    renderFilterBar();
    load();
  }

  /* ================================================================ */
  /* VISUALIZER                                                       */
  /* ================================================================ */
  const vz = { x: 40, y: 30, k: 1, positions: {}, fitted: false, sel: null, dragged: false };
  function enterVisualizer() {
    renderErd();
    loadDrift(false);
  }
  const ERD_GAP = 70; // space between rows of cards; relation lines turn in the middle of it
  function autoLayout(tables) {
    // rank = depth along foreign keys (referenced tables on top), like a top-down hierarchy.
    // In a circle (a user's team, a team's owner) the key that leads back is left out.
    const byId = new Map(tables.map((t) => [t.id, t]));
    const rank = new Map();
    const visiting = new Set();
    const rankOf = (id) => {
      if (rank.has(id)) return rank.get(id);
      visiting.add(id);
      const refs = [...new Set(byId.get(id).columns.filter((c) => c.fk && c.fk.entity !== id && byId.has(c.fk.entity)).map((c) => c.fk.entity))];
      const r = Math.max(-1, ...refs.filter((ref) => !visiting.has(ref)).map(rankOf)) + 1;
      visiting.delete(id);
      rank.set(id, r);
      return r;
    };
    tables.forEach((t) => rankOf(t.id));
    const rows = [];
    for (const t of tables) (rows[rank.get(t.id)] ||= []).push(t);
    const W = 200, GX = 60, GY = ERD_GAP;
    // Matches .erd in styles.css. The relations line wraps at about 28 characters.
    const height = (t) => 42 + t.columns.length * 20 + (t.relations.length ? 12 + 16 * Math.ceil(relText(t).length / 28) : 0);
    // a rank of many tables takes several rows, so that the whole is about as wide as a screen
    const wide = Math.max(8, Math.ceil(Math.sqrt((1.6 * tables.reduce((n, t) => n + height(t) + GY, 0)) / (W + GX))));
    const lines = rows.flatMap((rank) => {
      rank.sort((a, b) => a.tableName.localeCompare(b.tableName));
      const each = Math.ceil(rank.length / Math.ceil(rank.length / wide));
      return Array.from({ length: Math.ceil(rank.length / each) }, (_, i) => rank.slice(i * each, (i + 1) * each));
    });
    const maxPerRow = Math.max(...lines.map((r) => r.length));
    const pos = {};
    let y = 0;
    lines.forEach((row) => {
      const offset = ((maxPerRow - row.length) * (W + GX)) / 2;
      row.forEach((t, i) => (pos[t.id] = { x: offset + i * (W + GX), y }));
      y += Math.max(...row.map(height)) + GY;
    });
    return pos;
  }
  function renderErd() {
    const stage = $("#viz-stage");
    const tables = S.meta.tables.filter((t) => schemaOf(t) === S.schema);
    const auto = autoLayout(tables);
    stage.querySelectorAll(".erd").forEach((n) => n.remove());
    for (const t of tables) {
      const p = vz.positions[t.id] || auto[t.id];
      const cols = [...t.columns].sort((a, b) => (b.isPrimary - a.isPrimary));
      const card = el("div", { class: "erd", "data-id": t.id, style: { left: p.x + "px", top: p.y + "px" } },
        el("header", {}, el("span", { text: titleOf(t), title: titleOf(t) }), el("button", { class: "open", title: `Open ${titleOf(t)}`, "aria-label": `Open ${titleOf(t)}`, onclick: () => openTable(t.id) }, ico("open"))),
        cols.map((c) => el("div", { class: "row" + (c.isPrimary ? " pk" : "") + (c.fk ? " fk" : ""), "data-col": c.name, title: `${c.name} ${c.dbType || c.type}${c.fk ? `\n→ ${c.fk.entity}.${c.fk.column}` : ""}` },
          el("span", { class: "marks" }, c.nullable ? el("span", { class: "key nul", text: "?" }) : null, c.isPrimary ? el("span", { class: "key pk" }) : null, c.fk ? el("span", { class: "key fk" }) : null),
          el("span", { class: "n", text: c.name }),
          el("span", { class: "t" + ((c.dbType || c.type).length > 11 ? " long" : ""), text: c.dbType || c.type }))),
        t.relations.length ? el("div", { class: "rels", text: relText(t) }) : null);
      card.addEventListener("mouseenter", () => hl(t.id, true));
      card.addEventListener("mouseleave", () => hl(t.id, false));
      card.addEventListener("dblclick", () => openTable(t.id));
      // a click (not the end of a drag, nor the open button) shows the table's details
      card.addEventListener("pointerdown", () => (vz.dragged = false));
      card.addEventListener("click", (e) => { if (!vz.dragged && !e.target.closest("button")) selectErd(t.id); });
      dragCard(card, t.id);
      stage.append(card);
    }
    if (vz.sel && !tables.some((t) => t.id === vz.sel)) vz.sel = null;
    markFound();
    renderErdPanel();
    applyTransform();
    requestAnimationFrame(() => { if (!vz.fitted) { fitView(true); vz.fitted = true; } drawLines(); });
  }
  /* ---------- find a table or column in the diagram ---------- */
  const vzFind = { q: "", hits: [], at: -1 };
  /** Dims the cards that don't match the find box and marks the matching columns. */
  function markFound() {
    const q = vzFind.q.trim().toLowerCase();
    const tables = S.meta.tables.filter((t) => schemaOf(t) === S.schema);
    const has = (s) => String(s).toLowerCase().includes(q);
    vzFind.hits = q ? tables.filter((t) => has(t.tableName) || has(t.id) || t.columns.some((c) => has(c.name))).sort((a, b) => a.tableName.localeCompare(b.tableName)).map((t) => t.id) : [];
    const hits = new Set(vzFind.hits);
    document.querySelectorAll("#viz-stage .erd").forEach((card) => {
      card.classList.toggle("dim", !!q && !hits.has(card.dataset.id));
      card.classList.toggle("found", !!q && hits.has(card.dataset.id));
      card.querySelectorAll(".row").forEach((r) => r.classList.toggle("found", !!q && has(r.dataset.col)));
    });
    document.querySelectorAll("#viz-lines path, #viz-lines g").forEach((p) => p.classList.toggle("dim", !!q && !(hits.has(p.dataset.a) && hits.has(p.dataset.b))));
    const n = vzFind.hits.length;
    $("#viz-find-count").textContent = !q ? "" : n ? (vzFind.at >= 0 ? `${vzFind.at + 1} of ${n}` : plural(n, "table")) : "No match";
  }
  /** Enter: the next match (Shift: the previous one), selected and moved into view. */
  function stepFound(by) {
    if (!vzFind.hits.length) return;
    const cur = vzFind.hits.indexOf(vz.sel);
    vzFind.at = cur < 0 ? (by > 0 ? 0 : vzFind.hits.length - 1) : (cur + by + vzFind.hits.length) % vzFind.hits.length;
    selectErd(vzFind.hits[vzFind.at], true);
    markFound();
  }
  function wireVizFind() {
    const input = $("#viz-find");
    input.addEventListener("input", () => {
      vzFind.q = input.value;
      vzFind.at = -1;
      markFound();
      // one match: show it straight away
      if (vzFind.hits.length === 1) stepFound(1);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); stepFound(e.shiftKey ? -1 : 1); }
      else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (input.value) { input.value = ""; vzFind.q = ""; vzFind.at = -1; markFound(); }
        else $("#viz").focus();
      }
    });
    // Ctrl/Cmd + F finds in the diagram rather than in the page while the Visualizer is open
    document.addEventListener("keydown", (e) => {
      if (S.view !== "visualizer" || !(e.ctrlKey || e.metaKey) || letter(e) !== "f" || e.shiftKey || e.altKey) return;
      e.preventDefault();
      input.focus();
      input.select();
    });
  }
  function hl(id, on) {
    document.querySelectorAll("#viz-lines path").forEach((p) => { if (p.dataset.a === id || p.dataset.b === id) p.classList.toggle("hl", on); });
    document.querySelectorAll(`.erd[data-id="${CSS.escape(id)}"]`).forEach((c) => c.classList.toggle("hl", on));
  }
  function applyTransform() { $("#viz-stage").style.transform = `translate(${vz.x}px, ${vz.y}px) scale(${vz.k})`; }
  function fitView(readable = false) {
    const cards = [...document.querySelectorAll("#viz-stage .erd")];
    if (!cards.length) return;
    const minX = Math.min(...cards.map((c) => c.offsetLeft)), minY = Math.min(...cards.map((c) => c.offsetTop));
    const maxX = Math.max(...cards.map((c) => c.offsetLeft + c.offsetWidth)), maxY = Math.max(...cards.map((c) => c.offsetTop + c.offsetHeight));
    const box = $("#viz").getBoundingClientRect();
    const fit = Math.min(1.2, Math.max(0.25, Math.min((box.width - 80) / (maxX - minX || 1), (box.height - 80) / (maxY - minY || 1))));
    const k = readable ? Math.max(fit, 0.8) : fit;
    vz.k = k;
    vz.x = (box.width - (maxX - minX) * k) / 2 - minX * k;
    // when the diagram is taller than the view at a readable zoom, start at its top
    vz.y = k > fit && (maxY - minY) * k > box.height - 80 ? 40 - minY * k : (box.height - (maxY - minY) * k) / 2 - minY * k;
    applyTransform();
  }
  function zoomAt(factor, cx, cy) {
    const k = Math.min(2.5, Math.max(0.2, vz.k * factor));
    vz.x = cx - ((cx - vz.x) * k) / vz.k;
    vz.y = cy - ((cy - vz.y) * k) / vz.k;
    vz.k = k;
    applyTransform();
  }
  function drawLines() {
    if (S.view !== "visualizer") return;
    const svg = $("#viz-lines");
    const NS = "http://www.w3.org/2000/svg";
    // measured first and drawn at the end: measuring after each line would lay out the page as often
    const cards = new Map([...document.querySelectorAll("#viz-stage .erd")].map((n) => {
      const l = n.offsetLeft, t = n.offsetTop, w = n.offsetWidth;
      return [n.dataset.id, { l, r: l + w, t, b: t + n.offsetHeight, cx: l + w / 2, rows: new Map([...n.querySelectorAll(".row")].map((r) => [r.dataset.col, r])), head: n.querySelector("header") }];
    }));
    const anchor = (id, col) => {
      const card = cards.get(id);
      if (!card) return null;
      const row = card.rows.get(col) || card.head;
      return { ...card, y: card.t + row.offsetTop + row.offsetHeight / 2 };
    };
    // Labels must not cover a card or each other: take the first free spot along the line, starting from its middle.
    const taken = [...cards.values()];
    const labelSpot = (points, first) => {
      const spots = [first];
      for (const f of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        for (let i = 1; i < points.length; i++) {
          const [x1, y1] = points[i - 1], [x2, y2] = points[i];
          spots.push([x1 + (x2 - x1) * f, y1 + (y2 - y1) * f]);
        }
      }
      const boxOf = ([x, y]) => ({ l: x - 13, r: x + 13, t: y - 9, b: y + 9 });
      const free = (s) => { const q = boxOf(s); return !taken.some((o) => q.l < o.r && o.l < q.r && q.t < o.b && o.t < q.b); };
      const spot = spots.find(free) || first;
      taken.push(boxOf(spot));
      return spot;
    };
    const lines = [], labels = [];
    for (const t of S.meta.tables) {
      for (const c of t.columns) {
        if (!c.fk || (c.fk.key && c.fk.key[0].column !== c.name)) continue; // one line for a key of several columns
        const a = anchor(t.id, c.name), b = anchor(c.fk.entity, c.fk.column);
        if (!a || !b) continue;
        let d, lx, ly, points = [];
        if (t.id === c.fk.entity) {
          d = `M${a.r},${a.y} C${a.r + 40},${a.y} ${b.r + 40},${b.y} ${b.r},${b.y}`;
          lx = a.r + 30; ly = (a.y + b.y) / 2;
        } else if (a.t >= b.b || b.t >= a.b) {
          // vertical layout: leave from top/bottom edges with an orthogonal elbow
          const down = a.t >= b.b; // child below parent
          const y1 = down ? a.t : a.b, y2 = down ? b.b : b.t;
          // turn in the gap beside the lower card's row, where the layout puts no cards
          const low = Math.max(y1, y2), mid = Math.max((y1 + y2) / 2, low - ERD_GAP / 2);
          points = [[a.cx, y1], [a.cx, mid], [b.cx, mid], [b.cx, y2]];
          lx = (a.cx + b.cx) / 2; ly = mid;
        } else {
          const ltr = a.r < b.l;
          const x1 = ltr ? a.r : a.l, x2 = ltr ? b.l : b.r, mid = (x1 + x2) / 2;
          points = [[x1, a.y], [mid, a.y], [mid, b.y], [x2, b.y]];
          lx = mid; ly = (a.y + b.y) / 2;
        }
        if (points.length) d = "M" + points.map((p) => p.join(",")).join(" L");
        [lx, ly] = labelSpot(points, [lx, ly]);
        const path = document.createElementNS(NS, "path");
        path.setAttribute("d", d);
        path.dataset.a = t.id;
        path.dataset.b = c.fk.entity;
        if (vz.sel && (vz.sel === t.id || vz.sel === c.fk.entity)) path.classList.add("sel");
        const title = document.createElementNS(NS, "title");
        title.textContent = (c.fk.key || [{ column: c.name, references: c.fk.column }]).map((p) => `${titleOf(t)}.${p.column} → ${c.fk.entity}.${p.references}`).join("\n");
        path.append(title);
        lines.push(path);
        const rel = t.relations.find((r) => r.name === c.fk.relation);
        const label = rel && rel.kind === "one-to-one" ? "1:1" : rel && rel.kind === "many-to-many" ? "n:m" : "1:n";
        const g = document.createElementNS(NS, "g");
        g.dataset.a = t.id;
        g.dataset.b = c.fk.entity;
        g.setAttribute("class", "card-label");
        const rect = document.createElementNS(NS, "rect");
        rect.setAttribute("x", lx - 11); rect.setAttribute("y", ly - 7); rect.setAttribute("width", 22); rect.setAttribute("height", 14); rect.setAttribute("rx", 3);
        const text = document.createElementNS(NS, "text");
        text.setAttribute("x", lx); text.setAttribute("y", ly + 3); text.setAttribute("text-anchor", "middle");
        text.textContent = label;
        g.append(rect, text);
        labels.push(g);
      }
    }
    svg.replaceChildren(...lines, ...labels); // the labels above every line
    if (vzFind.q.trim()) markFound(); // the lines were redrawn: dim them again
  }
  function dragCard(card, id) {
    const header = card.querySelector("header");
    header.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      header.setPointerCapture(e.pointerId);
      const sx = e.clientX, sy = e.clientY, ox = card.offsetLeft, oy = card.offsetTop;
      vz.dragged = false;
      const move = (ev) => { if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 3) vz.dragged = true; card.style.left = ox + (ev.clientX - sx) / vz.k + "px"; card.style.top = oy + (ev.clientY - sy) / vz.k + "px"; drawLines(); };
      const up = () => {
        header.removeEventListener("pointermove", move);
        header.removeEventListener("pointerup", up);
        vz.positions[id] = { x: card.offsetLeft, y: card.offsetTop };
        store.setEntry(tablesKey("viz"), vz.positions, id);
      };
      header.addEventListener("pointermove", move);
      header.addEventListener("pointerup", up);
    });
  }
  /* ---------- export the diagram (SVG or PNG) ---------- */
  const xmlEsc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  /** Measures text written in `font`. */
  function textMeter(font) {
    const ctx = (textMeter.ctx ||= document.createElement("canvas").getContext("2d"));
    ctx.font = font;
    return ctx;
  }
  /** `text`, cut with an ellipsis if it is wider than `max` pixels in `font`. */
  function cutText(text, font, max) {
    const ctx = textMeter(font);
    if (ctx.measureText(text).width <= max) return text;
    const chars = [...text.slice(0, 500)]; // whole characters: half an emoji is none
    while (chars.length > 1 && ctx.measureText(chars.join("") + "…").width > max) chars.pop();
    return chars.join("") + "…";
  }
  /** Words of `text` in lines no wider than `max` pixels, measured in `font`. */
  function wrapText(text, font, max) {
    const ctx = textMeter(font);
    const lines = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
      const next = line ? line + " " + word : word;
      if (line && ctx.measureText(next).width > max) { lines.push(line); line = word; } else line = next;
    }
    if (line) lines.push(line);
    return lines;
  }
  /**
   * The diagram as a standalone SVG: cards are redrawn from their laid-out boxes and computed
   * colours (so the file looks like the screen, in the current theme), lines and labels are copied.
   */
  function diagramSvg() {
    const stage = $("#viz-stage");
    const cards = [...stage.querySelectorAll(".erd")];
    if (!cards.length) return null;
    const k = vz.k || 1;
    const css = (node) => getComputedStyle(node);
    const parts = [];
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    const grow = (x, y, w, h) => { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x + w); y2 = Math.max(y2, y + h); };
    const text = (str, x, y, node, extra = "") => {
      const c = css(node);
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" fill="${c.color}" font-size="${c.fontSize}" font-weight="${c.fontWeight}" dominant-baseline="central"${extra}>${xmlEsc(str)}</text>`;
    };
    // cut where the card cuts it
    const cut = (node) => {
      const c = css(node);
      return cutText(node.textContent, `${c.fontWeight} ${c.fontSize} ${c.fontFamily}`, node.getBoundingClientRect().width / k + 1);
    };
    // relation lines and their labels, already in the stage's coordinates
    const lines = $("#viz-lines");
    for (const p of lines.querySelectorAll("path")) {
      const c = css(p);
      parts.push(`<path d="${p.getAttribute("d")}" fill="none" stroke="${c.stroke}" stroke-width="${c.strokeWidth}" stroke-dasharray="${c.strokeDasharray === "none" ? "" : c.strokeDasharray}" opacity="${c.opacity}"/>`);
      const b = p.getBBox();
      grow(b.x, b.y, b.width, b.height);
    }
    for (const g of lines.querySelectorAll("g")) {
      for (const r of g.querySelectorAll("rect")) {
        const c = css(r);
        parts.push(`<rect x="${r.getAttribute("x")}" y="${r.getAttribute("y")}" width="${r.getAttribute("width")}" height="${r.getAttribute("height")}" rx="${r.getAttribute("rx") || 0}" fill="${c.fill}" stroke="${c.stroke}" stroke-width="${c.strokeWidth}"/>`);
      }
      for (const t of g.querySelectorAll("text")) {
        const c = css(t);
        parts.push(`<text x="${t.getAttribute("x")}" y="${t.getAttribute("y")}" fill="${c.fill}" font-size="${c.fontSize}" font-weight="${c.fontWeight}" text-anchor="${t.getAttribute("text-anchor") || c.textAnchor}" dominant-baseline="${t.getAttribute("dominant-baseline") || "auto"}">${xmlEsc(t.textContent)}</text>`);
      }
    }
    for (const card of cards) {
      const x = card.offsetLeft, y = card.offsetTop, w = card.offsetWidth, h = card.offsetHeight;
      grow(x, y, w, h);
      const box = card.getBoundingClientRect();
      // a child's box inside the card, in diagram units
      const at = (node) => { const r = node.getBoundingClientRect(); return { x: (r.left - box.left) / k, y: (r.top - box.top) / k, w: r.width / k, h: r.height / k }; };
      const c = css(card);
      const border = c.borderTopColor && c.borderTopWidth !== "0px" && c.borderTopColor !== "rgba(0, 0, 0, 0)" ? c.borderTopColor : css($("#viz")).color;
      const g = [`<g transform="translate(${x},${y})">`, `<rect width="${w}" height="${h}" rx="12" fill="${c.backgroundColor}" stroke="${border}" stroke-opacity="0.25"/>`];
      const head = card.querySelector("header");
      const hb = at(head);
      const hc = css(head);
      g.push(text(cut(head.querySelector("span")), 12, hb.y + hb.h / 2, head.querySelector("span")));
      g.push(`<line x1="0" x2="${w}" y1="${(hb.y + hb.h).toFixed(1)}" y2="${(hb.y + hb.h).toFixed(1)}" stroke="${hc.borderBottomColor}" stroke-dasharray="3 3"/>`);
      for (const row of card.querySelectorAll(".row")) {
        const rb = at(row);
        const cy = rb.y + rb.h / 2;
        for (const key of row.querySelectorAll(".key")) {
          const kb = at(key);
          const kc = css(key);
          g.push(`<circle cx="${(kb.x + kb.w / 2).toFixed(1)}" cy="${cy.toFixed(1)}" r="${(kb.w / 2).toFixed(1)}" fill="${kc.backgroundColor}"/>`);
          const mark = key.classList.contains("nul") ? "?" : key.classList.contains("pk") ? "P" : "F";
          g.push(`<text x="${(kb.x + kb.w / 2).toFixed(1)}" y="${cy.toFixed(1)}" fill="${kc.color}" font-size="9" font-weight="700" text-anchor="middle" dominant-baseline="central">${mark}</text>`);
        }
        const n = row.querySelector(".n"), t = row.querySelector(".t");
        g.push(text(cut(n), at(n).x, cy, n));
        g.push(text(cut(t), w - 10, cy, t, ' text-anchor="end"'));
      }
      const rels = card.querySelector(".rels");
      if (rels) {
        const rb = at(rels);
        const rc = css(rels);
        g.push(`<line x1="0" x2="${w}" y1="${rb.y.toFixed(1)}" y2="${rb.y.toFixed(1)}" stroke="${rc.borderTopColor}" stroke-dasharray="3 3"/>`);
        const lh = parseFloat(rc.lineHeight) || parseFloat(rc.fontSize) * 1.4;
        wrapText(rels.textContent, `${rc.fontWeight} ${rc.fontSize} ${rc.fontFamily}`, w - 20).forEach((l, i) => g.push(text(l, 10, rb.y + parseFloat(rc.paddingTop) + lh * (i + 0.5), rels)));
      }
      g.push("</g>");
      parts.push(g.join(""));
    }
    const pad = 24;
    const W = Math.ceil(x2 - x1 + pad * 2), H = Math.ceil(y2 - y1 + pad * 2);
    const bg = css($("#viz")).backgroundColor;
    const font = css(cards[0]).fontFamily.replace(/"/g, "'");
    return {
      width: W, height: H,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${(x1 - pad).toFixed(1)} ${(y1 - pad).toFixed(1)} ${W} ${H}" font-family="${xmlEsc(font)}">`
        + `<rect x="${(x1 - pad).toFixed(1)}" y="${(y1 - pad).toFixed(1)}" width="${W}" height="${H}" fill="${bg}"/>`
        + parts.join("") + "</svg>",
    };
  }
  const diagramName = (ext) => `${(S.meta.database || "diagram").split(/[\\/]/).pop().replace(/\.\w+$/, "")}${S.schema ? "-" + S.schema : ""}.${ext}`;
  async function exportDiagram(format) {
    const d = diagramSvg();
    if (!d) return toast("There's no table to export", true);
    if (format === "svg") { download(diagramName("svg"), d.svg, "image/svg+xml"); return toast("Exported the diagram as SVG"); }
    // PNG: the SVG drawn on a canvas at twice the size, for sharp text
    const img = new Image();
    try {
      // a data: URL, since Studio's Content-Security-Policy allows no blob: images
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("The diagram couldn't be drawn")); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(d.svg); });
      const scale = Math.min(2, 16000 / Math.max(d.width, d.height)); // browsers cap canvas size
      const canvas = el("canvas", { width: Math.round(d.width * scale), height: Math.round(d.height * scale) });
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("The diagram is too large for a PNG; export it as SVG");
      const a = el("a", { href: URL.createObjectURL(blob), download: diagramName("png") });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast("Exported the diagram as PNG");
    } catch (e) {
      toast(e.message, true);
    }
  }
  function openDiagramExportMenu() {
    const m = $("#menu");
    const btn = $("#viz-export");
    m.replaceChildren(el("div", { class: "m-items", role: "menu" },
      el("div", { class: "m-group", text: "Export the diagram" }),
      el("button", { class: "m-item", role: "menuitem", "data-format": "svg", onclick: () => { closeFloating(); exportDiagram("svg"); } }, ico("download"), el("span", { text: "SVG" }), el("span", { class: "hint", text: "vector, for docs" })),
      el("button", { class: "m-item", role: "menuitem", "data-format": "png", onclick: () => { closeFloating(); exportDiagram("png"); } }, ico("download"), el("span", { text: "PNG" }), el("span", { class: "hint", text: "image, 2×" }))));
    floatingOnClose = null;
    btn.setAttribute("aria-expanded", "true");
    place(m, btn, { width: 240 });
    m.querySelector(".m-item").focus();
  }
  function wireVisualizer() {
    $("#viz-export").onclick = openDiagramExportMenu;
    const viz = $("#viz");
    wireVizFind();
    viz.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".erd, .viz-zoom")) return;
      viz.setPointerCapture(e.pointerId);
      viz.classList.add("panning");
      const sx = e.clientX - vz.x, sy = e.clientY - vz.y, x0 = e.clientX, y0 = e.clientY;
      const move = (ev) => { vz.x = ev.clientX - sx; vz.y = ev.clientY - sy; applyTransform(); };
      const up = (ev) => {
        viz.classList.remove("panning"); viz.removeEventListener("pointermove", move); viz.removeEventListener("pointerup", up);
        // a click on the empty canvas (no pan) clears the selection
        if (vz.sel && Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) <= 3) selectErd(null);
      };
      viz.addEventListener("pointermove", move);
      viz.addEventListener("pointerup", up);
    });
    viz.addEventListener("wheel", (e) => {
      e.preventDefault();
      const b = viz.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - b.left, e.clientY - b.top);
    }, { passive: false });
    viz.addEventListener("keydown", (e) => {
      const b = viz.getBoundingClientRect();
      if (e.key === "+" || e.key === "=") zoomAt(1.2, b.width / 2, b.height / 2);
      else if (e.key === "-") zoomAt(1 / 1.2, b.width / 2, b.height / 2);
      else if (e.key === "0") fitView();
      else if (e.key === "Escape" && vz.sel) selectErd(null);
      else if (e.key.startsWith("Arrow")) { const d = 40; if (e.key === "ArrowLeft") vz.x += d; if (e.key === "ArrowRight") vz.x -= d; if (e.key === "ArrowUp") vz.y += d; if (e.key === "ArrowDown") vz.y -= d; applyTransform(); }
    });
    $("#zoom-in").onclick = () => { const b = viz.getBoundingClientRect(); zoomAt(1.2, b.width / 2, b.height / 2); };
    $("#zoom-out").onclick = () => { const b = viz.getBoundingClientRect(); zoomAt(1 / 1.2, b.width / 2, b.height / 2); };
    $("#zoom-fit").onclick = fitView;
    $("#drift-btn").onclick = () => {
      const p = $("#drift-panel");
      p.classList.toggle("hidden");
      if (!p.classList.contains("hidden")) { selectErd(null); loadDrift(true); }
    };
    $("#erd-panel").addEventListener("keydown", (e) => { if (e.key === "Escape") { selectErd(null); viz.focus(); } });
  }

  /* ---------- table details (side panel of the diagram) ---------- */
  /** Select a card (or none) and show its details beside the diagram. `reveal` pans it into view. */
  function selectErd(id, reveal = false) {
    vz.sel = id;
    if (id) $("#drift-panel").classList.add("hidden");
    renderErdPanel();
    if (id && reveal) revealErd(id);
  }
  function revealErd(id) {
    const card = $(`#viz-stage .erd[data-id="${CSS.escape(id)}"]`);
    if (!card) return;
    const box = $("#viz").getBoundingClientRect();
    vz.x = box.width / 2 - (card.offsetLeft + card.offsetWidth / 2) * vz.k;
    vz.y = Math.min(box.height / 2 - (card.offsetTop + card.offsetHeight / 2) * vz.k, 40 - card.offsetTop * vz.k);
    $("#viz-stage").classList.add("gliding");
    applyTransform();
    setTimeout(() => $("#viz-stage").classList.remove("gliding"), 260);
  }
  function renderErdPanel() {
    const panel = $("#erd-panel");
    document.querySelectorAll("#viz-stage .erd.sel").forEach((c) => c.classList.remove("sel"));
    document.querySelectorAll("#viz-lines path.sel").forEach((p) => p.classList.remove("sel"));
    const t = vz.sel && S.meta.tables.find((x) => x.id === vz.sel);
    panel.classList.toggle("hidden", !t);
    if (!t) return;
    $(`#viz-stage .erd[data-id="${CSS.escape(t.id)}"]`)?.classList.add("sel");
    document.querySelectorAll("#viz-lines path").forEach((p) => { if (p.dataset.a === t.id || p.dataset.b === t.id) p.classList.add("sel"); });

    const d = tableDetails(t, (id) => selectErd(id, true));
    $("#ep-head").replaceChildren(
      el("div", { class: "rp-title" },
        el("h2", { class: "rp-name", text: titleOf(t) }),
        el("span", { class: "muted small", text: d.subtitle })),
      el("button", { class: "btn ep-open", title: `Open ${titleOf(t)} in the table view`, onclick: () => openTable(t.id) }, ico("open"), "Open"),
      el("button", { class: "icon-btn sm", title: "Close (Esc)", "aria-label": "Close table details", onclick: () => { selectErd(null); $("#viz").focus(); } }, ico("x")));
    const body = $("#ep-body");
    const host = structureHost();
    body.replaceChildren(...d.sections, host);
    body.scrollTop = 0;
    loadStructure(t, host, () => vz.sel === t.id && host.isConnected);
  }
  /**
   * A table's columns, relations and incoming references, for the diagram's side panel and the
   * table view's info panel. `onJump(id)` runs when a related table is clicked.
   */
  function tableDetails(t, onJump, extra = []) {
    const byId = new Map(S.meta.tables.map((x) => [x.id, x]));
    const nameOf = (id) => (byId.has(id) ? titleOf(byId.get(id)) : id);
    const jump = (id, ...kids) => byId.has(id)
      ? el("button", { class: "ep-link", title: `Show ${nameOf(id)}`, onclick: () => onJump(id) }, ...kids)
      : el("span", { class: "ep-link off" }, ...kids);
    const kindLabel = { entity: "Table", view: "View", junction: "Junction table", closure: "Closure table" }[t.kind] || t.kind;
    const subtitle = [kindLabel, t.schema, plural(t.columns.length, "column"), ...extra].filter(Boolean).join(" · ");

    // one compact row per column, with the same key markers as the diagram cards (and the toolbar legend)
    const meta = (c) => [
      c.isGenerated && (c.generationStrategy ? `auto (${c.generationStrategy})` : "auto"),
      c.length && `length ${c.length}`,
      c.defaultValue && `default ${c.defaultValue}`,
      c.enumValues?.length && `enum: ${c.enumValues.join(", ")}`,
    ].filter(Boolean).join(" · ");
    const cols = orderedColumns(t).map((c) => {
      const m = meta(c);
      return el("li", { class: "ep-col" + (c.isPrimary ? " pk" : c.fk ? " fk" : "") },
        el("span", { class: "marks" },
          c.isPrimary ? el("span", { class: "key pk", title: "Primary key" }) : null,
          c.fk ? el("span", { class: "key fk", title: "Foreign key" }) : null,
          c.nullable ? el("span", { class: "key nul", title: "Nullable", text: "?" }) : null),
        el("div", { class: "ep-col-main" },
          el("span", { class: "ep-col-name", text: c.name }),
          c.comment ? el("span", { class: "ep-note", text: c.comment }) : null,
          m ? el("span", { class: "ep-meta", text: m, title: m }) : null,
          c.fk ? el("span", { class: "ep-ref" }, "→ ", jump(c.fk.entity, `${nameOf(c.fk.entity)}.${c.fk.column}`)) : null),
        el("span", { class: "ep-type", text: (c.dbType || c.type) + (c.isArray && c.type !== "set" ? "[]" : "") }));
    });

    const kindText = { "one-to-one": "1:1", "one-to-many": "1:n", "many-to-one": "n:1", "many-to-many": "n:m" };
    const rels = t.relations.map((r) => el("li", {},
      jump(r.target, el("span", { class: "ep-kind", text: kindText[r.kind] || r.kind }), el("span", { class: "ep-rel-name", text: r.name }), el("span", { class: "muted", text: nameOf(r.target) }), ico("arrow"))));

    const incoming = [];
    for (const o of S.meta.tables) for (const c of o.columns) if (c.fk && c.fk.entity === t.id && o.id !== t.id) incoming.push([o, c]);
    const refs = incoming.map(([o, c]) => el("li", {},
      jump(o.id, el("span", { class: "ep-rel-name", text: `${titleOf(o)}.${c.name}` }), el("span", { class: "muted", text: `→ ${c.fk.column}` }), ico("arrow"))));

    const section = (title, n, list) => el("section", { class: "ep-sec" },
      el("h3", {}, title, el("span", { class: "ep-count", text: String(n) })), list);
    // replaceChildren would print a null as the text "null": leave empty sections out
    const sections = [
      t.comment && el("p", { class: "ep-desc", text: t.comment }),
      section("Columns", t.columns.length, el("ul", { class: "ep-cols" }, cols)),
      rels.length && section("Relations", rels.length, el("ul", { class: "ep-list" }, rels)),
      refs.length && section("Referenced by", refs.length, el("ul", { class: "ep-list" }, refs)),
      !isMongo() && ddlSection(t),
    ].filter(Boolean);
    return { subtitle, sections };
  }
  /**
   * Indexes and constraints of a table, read from the database when its details open.
   * Fills `host` (a placeholder section) unless `stillShown()` says the panel moved on.
   */
  function loadStructure(t, host, stillShown) {
    call("table-structure", { table: t.id }).then((s) => {
      if (!stillShown()) return;
      const li = (name, detail, tags = [], note = null) => el("li", { class: "ep-struct" },
        el("div", { class: "ep-struct-main" },
          el("span", { class: "ep-rel-name", text: name }),
          tags.map((x) => el("span", { class: "ep-tag", text: x }))),
        detail ? el("code", { class: "ep-meta", text: detail, title: detail }) : null,
        note ? el("span", { class: "ep-meta", text: note, title: note }) : null);
      const age = (n) => { const [unit, name] = [[86400, "day"], [3600, "hour"], [60, "minute"]].find(([x]) => n && n % x === 0) ?? [1, "second"]; return plural(n / unit, name); };
      const idx = [];
      if (s.primaryKey.length) idx.push(li("Primary key", s.primaryKey.join(", "), ["primary"]));
      for (const i of s.indexes) idx.push(li(i.name || "(unnamed)", i.columns.join(", ") + (i.include ? ` include (${i.include.join(", ")})` : ""), [i.unique ? "unique" : null, i.kind].filter(Boolean), [i.where ? `where ${i.where}` : null, i.expireAfterSeconds === undefined ? null : `removes documents ${age(i.expireAfterSeconds)} after that time`].filter(Boolean).join("; ") || null));
      const cons = [
        ...s.uniques.map((u) => li(u.name || "(unnamed)", u.columns.join(", "), ["unique"])),
        ...s.checks.map((c) => li(c.name || "(unnamed)", c.expression, ["check"])),
        ...s.exclusions.map((x) => li(x.name || "(unnamed)", x.expression, ["exclude"])),
      ];
      const parts = [el("section", { class: "ep-sec", "data-sec": "indexes" },
        el("h3", {}, "Indexes", el("span", { class: "ep-count", text: String(idx.length) })),
        idx.length ? el("ul", { class: "ep-list ep-structs" }, idx) : el("p", { class: "note", text: s.note || "No indexes." }))];
      if (cons.length) parts.push(el("section", { class: "ep-sec", "data-sec": "constraints" },
        el("h3", {}, "Constraints", el("span", { class: "ep-count", text: String(cons.length) })),
        el("ul", { class: "ep-list ep-structs" }, cons)));
      host.replaceWith(...parts);
    }, (e) => {
      if (stillShown()) host.replaceChildren(el("h3", {}, "Indexes"), el("p", { class: "note error", text: e.message }));
    });
  }
  /** A placeholder section for loadStructure to fill. */
  const structureHost = () => el("section", { class: "ep-sec", "data-sec": "indexes" }, el("h3", {}, "Indexes"), el("p", { class: "note", text: "Reading indexes and constraints…" }));

  /** "CREATE TABLE" in the table details: what TypeORM would create from the entity, loaded when opened. */
  function ddlSection(t) {
    const body = el("div", { class: "ep-ddl" });
    const sec = el("details", { class: "ep-sec ep-ddl-sec" }, el("summary", {}, t.kind === "view" ? "CREATE VIEW" : "CREATE TABLE"), body);
    let loaded = false;
    sec.addEventListener("toggle", async () => {
      if (!sec.open || loaded) return;
      loaded = true;
      body.replaceChildren(el("p", { class: "note", text: "Building…" }));
      try {
        const r = await call("table-ddl", { table: t.id });
        const sql = r.statements.map((q) => prettyCreate(q) + ";").join("\n\n");
        body.replaceChildren(...[
          sql ? el("pre", { class: "ddl code", text: sql }) : null,
          r.note ? el("p", { class: "note", text: r.note }) : null,
          sql ? el("div", { class: "ep-ddl-actions" },
            el("button", { class: "btn", onclick: () => copyText(sql).then(() => toast("Copied SQL"), () => toast("Clipboard unavailable", true)) }, ico("copy"), "Copy"),
            S.caps.sqlEditor ? el("button", { class: "btn", onclick: () => openSqlWith(sql) }, ico("code"), "Open in SQL") : null) : null,
        ].filter(Boolean));
      } catch (e) {
        loaded = false;
        body.replaceChildren(el("p", { class: "note error", text: e.message }));
      }
    });
    return sec;
  }
  /** One column or constraint per line: CREATE TABLE "x" (\n  "a" int,\n  ...\n) */
  function prettyCreate(sql) {
    const open = sql.indexOf("(");
    if (!/^CREATE TABLE/i.test(sql) || open < 0) return sql;
    const parts = [];
    let depth = 0, quote = null, start = open + 1, end = -1;
    for (let i = open + 1; i < sql.length && end < 0; i++) {
      const ch = sql[i];
      if (quote) { if (ch === quote) quote = null; continue; }
      if (ch === "'" || ch === '"' || ch === "`" ) quote = ch;
      else if (ch === "[") quote = "]";
      else if (ch === "(") depth++;
      else if (ch === ")") { if (depth === 0) end = i; else depth--; }
      else if (ch === "," && depth === 0) { parts.push(sql.slice(start, i).trim()); start = i + 1; }
    }
    if (end < 0) return sql;
    parts.push(sql.slice(start, end).trim());
    return `${sql.slice(0, open).trimEnd()} (\n  ${parts.join(",\n  ")}\n)${sql.slice(end + 1)}`;
  }
  async function loadDrift(render) {
    const panel = $("#drift-panel");
    if (render) panel.replaceChildren(el("p", { class: "note", text: "Comparing entities with the database…" }));
    const [diff, mig] = await Promise.allSettled([call("schema-diff"), render ? call("migrations") : Promise.resolve(null)]);
    if (diff.status === "fulfilled") {
      const n = diff.value.up.length;
      $("#drift-badge").classList.toggle("hidden", diff.value.inSync);
      $("#drift-badge").textContent = String(n);
    }
    if (!render) return;
    const parts = [el("h2", { text: "Database vs. entities" })];
    if (diff.status === "fulfilled") {
      const d = diff.value;
      parts.push(el("p", {}, el("span", { class: "status-pill " + (d.inSync ? "ok" : "warn"), text: d.inSync ? "In sync" : `${plural(d.up.length, "pending change")}` }), " ",
        el("span", { class: "note", text: d.inSync ? "The database matches your entities." : "SQL that synchronize (or a generated migration) would run:" })));
      if (!d.inSync) {
        const sql = d.up.map((q) => q.query.trim() + ";").join("\n");
        parts.push(...d.up.map((q) => el("pre", { class: "ddl", text: q.query.trim() + ";" })));
        parts.push(el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
          el("button", { class: "btn", onclick: () => copyText(sql).then(() => toast("Copied SQL"), () => toast("Clipboard unavailable", true)) }, ico("copy"), "Copy SQL"),
          S.caps.sqlEditor ? el("button", { class: "btn", onclick: () => openSqlWith(sql) }, "Open in SQL") : null));
        parts.push(el("p", { class: "note", text: "`npx typeorm migration:generate -d <data-source> <Name>` turns this into a migration." }));
      }
    } else parts.push(el("p", { class: "err", text: diff.reason.message }));
    parts.push(el("h2", { text: "Migrations" }));
    if (mig.status === "fulfilled" && mig.value) {
      const m = mig.value;
      if (!m.configured) parts.push(el("p", { class: "note", text: "No migrations are registered on this DataSource." }));
      else {
        const pending = m.migrations.filter((x) => !x.executed).length;
        parts.push(el("p", {}, el("span", { class: "status-pill " + (pending ? "warn" : "ok"), text: pending ? `${pending} pending` : "All executed" })));
        parts.push(...m.migrations.map((x) => el("div", { class: "mig" }, el("span", { text: x.name }), el("span", { class: x.executed ? "note" : "err", text: x.executed ? "executed" : "pending" }))));
      }
    } else if (mig.status === "rejected") parts.push(el("p", { class: "err", text: mig.reason.message }));
    panel.replaceChildren(...parts);
  }

  /* ================================================================ */
  /* CONSOLE (log of Studio operations and the SQL they ran)          */
  /* ================================================================ */
  function renderConsole(append = false) {
    const box = $("#console");
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    const time = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const query = (q) => {
      const sqlBox = el("div", { class: "box clamp", text: q.sql });
      const toggle = el("button", { class: "op-toggle", "aria-expanded": "false", onclick: () => {
        const open = toggle.getAttribute("aria-expanded") !== "true";
        toggle.setAttribute("aria-expanded", String(open));
        sqlBox.classList.toggle("clamp", !open);
      } }, el("span", { class: "chev", text: "›" }), "SQL Query", q.error ? el("span", { class: "err", text: " · failed" }) : null);
      // a statement with no parameters runs as it is: it can open in the editor
      const canOpen = S.caps.sqlEditor && !(q.parameters && q.parameters.length);
      return el("div", { class: "op-q" },
        el("div", { class: "op-qhead" }, toggle,
          canOpen ? el("button", { class: "icon-btn bare op-open", title: isMongo() ? "Open in the Query view" : "Open in the SQL view", "aria-label": "Open in the editor", onclick: () => openSqlWith(q.sql) }, ico("code")) : null,
          el("button", { class: "icon-btn bare", title: "Copy SQL", "aria-label": "Copy SQL", onclick: () => copyText(q.sql).then(() => toast("Copied SQL"), () => toast("Clipboard unavailable", true)) }, ico("copy"))),
        sqlBox,
        el("div", { class: "lbl", text: "Parameters" }),
        el("div", { class: "box", text: JSON.stringify(q.parameters) }),
        el("div", { class: "meta", text: `${q.durationMs} ms${q.error ? " · " + q.error : ""}` }));
    };
    const card = (op) => el("div", { class: "op" + (op.ok ? "" : " err") },
      el("div", { class: "op-head" }, ico(op.ok ? "ok" : "err"), `${op.procedure}, ${time(op.at)}`, el("span", { class: "status", text: op.ok ? "Success" : "Error" })),
      op.error ? el("div", { class: "op-err", text: op.error }) : null,
      op.queries.map(query));
    const shown = consoleShown();
    const filtered = shown.length !== S.log.length || consoleFilter.errors || !!consoleFilter.q.trim();
    $("#console-count").textContent = filtered ? `${shown.length} of ${plural(S.log.length, "operation")}` : "";
    $("#console-download").disabled = !shown.length;
    if (!S.log.length) {
      box.replaceChildren(el("div", { class: "empty-note", text: "Operations Studio runs, and the SQL behind them, appear here." }));
      return;
    }
    if (!shown.length) {
      box.replaceChildren(el("div", { class: "empty-note", text: consoleFilter.errors && !consoleFilter.q.trim() ? "No operation has failed." : "No operation matches." }));
      return;
    }
    const last = S.log[S.log.length - 1];
    if (append && box.querySelector(".op")) { if (shown[shown.length - 1] === last) box.append(card(last)); }
    else box.replaceChildren(...shown.map(card));
    if (atBottom || !append) box.scrollTop = box.scrollHeight;
  }
  /* Console search: text in the procedure, error, SQL or parameters; "errors only" keeps failures. */
  const consoleFilter = { q: "", errors: false };
  const opFailed = (op) => !op.ok || op.queries.some((q) => q.error);
  function consoleShown() {
    const q = consoleFilter.q.trim().toLowerCase();
    return S.log.filter((op) => (!consoleFilter.errors || opFailed(op)) && (!q
      || op.procedure.toLowerCase().includes(q)
      || (op.error || "").toLowerCase().includes(q)
      || op.queries.some((x) => x.sql.toLowerCase().includes(q) || (x.error || "").toLowerCase().includes(q) || JSON.stringify(x.parameters ?? []).toLowerCase().includes(q))));
  }
  function wireConsole() {
    $("#console-search").addEventListener("input", debounce((e) => { consoleFilter.q = e.target.value; renderConsole(); }, 150));
    $("#console-search").addEventListener("keydown", (e) => {
      if (e.key === "Escape" && e.target.value) { e.preventDefault(); e.stopPropagation(); e.target.value = ""; consoleFilter.q = ""; renderConsole(); }
    });
    $("#console-errors").onclick = () => {
      consoleFilter.errors = !consoleFilter.errors;
      $("#console-errors").setAttribute("aria-pressed", String(consoleFilter.errors));
      renderConsole();
    };
    $("#console-download").onclick = () => {
      const ops = consoleShown().map((op) => ({ procedure: op.procedure, at: op.at.toISOString(), ok: op.ok, error: op.error, queries: op.queries }));
      if (!ops.length) return;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      download(`studio-console-${stamp}.json`, JSON.stringify(ops, null, 2), "application/json");
      toast(`Downloaded ${plural(ops.length, "operation")}`);
    };
  }

  /* ================================================================ */
  /* SQL                                                              */
  /* ================================================================ */
  let editor = null;
  let lastResult = null;
  /** The columns of `lastResult` in order, when the reply says. */
  let lastCols = null;
  /** Sort of the SQL result grid, done in the browser: { col, dir } or null for the statement's own order. */
  let sqlSort = null;
  /**
   * CodeMirror (~450 KB) is only needed by the SQL view, so it is fetched the first time that
   * view opens instead of being parsed on every page load. Resolves even if it fails to load
   * (the view then falls back to a plain textarea).
   */
  let cmLoading = null;
  const loadCodeMirror = () => (cmLoading ||= window.StudioCM ? Promise.resolve() : new Promise((resolve) => {
    const s = el("script", { src: "vendor/codemirror.js" });
    s.onload = s.onerror = () => resolve();
    document.head.append(s);
  }));
  let editorReady = null;
  /** Build the editor once; every caller that needs `editor` awaits this. */
  const ensureEditor = () => (editorReady ||= loadCodeMirror().then(createEditor));
  async function enterSql() {
    renderHistory();
    await ensureEditor();
    if (S.view === "sql") setTimeout(() => editor.focus(), 0);
  }
  function createEditor() {
    if (editor) return;
    const host = $("#sql-editor");
    const initial = store.get(draftKey(), isMongo() ? "db.getCollectionNames()" : "SELECT 1;");
    if (window.StudioCM) {
      editor = window.StudioCM.createSqlEditor(host, {
        doc: initial, dialect: "standard", onRun: runSql, onFormatError: formatFailed, sections: isMongo() ? null : sqlSections,
        lint: S.caps.sqlLint ? (sql) => call("sql-lint", { sql }).then((r) => r.diagnostics) : null,
      });
      labelEditor(editor, isMongo() ? "MongoDB command" : "SQL query");
      // the whole document goes to localStorage: once typing pauses, not on every key
      const saveDraft = () => store.set(draftKey(), editor.getValue());
      editor.view.dom.addEventListener("keyup", debounce(saveDraft, 400));
      editor.view.dom.addEventListener("focusout", saveDraft);
      editorSchema().then((s) => editor.setSchema(s.dialect, s.namespace)).catch(() => undefined);
      // Shift+Ctrl/Cmd+Enter: the statement under the cursor (capture phase, ahead of the editor's keymap)
      editor.view.dom.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && e.shiftKey && (e.ctrlKey || e.metaKey) && !e.altKey) { e.preventDefault(); e.stopPropagation(); runSql({ atCursor: true }); }
      }, true);
    } else {
      const ta = el("textarea", { spellcheck: "false", style: { width: "100%", height: "100%", border: "0", padding: "12px", background: "var(--bg)", fontFamily: "var(--sans)" } });
      ta.value = initial;
      ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runSql(); } });
      host.append(ta);
      $("#sql-format").classList.add("hidden"); // the formatter comes with the editor bundle
      editor = { getValue: () => ta.value, setValue: (v) => (ta.value = v), getSelection: () => ta.value.slice(ta.selectionStart, ta.selectionEnd), focus: () => ta.focus() };
    }
  }
  function formatFailed(e) {
    toast(`Can't format this SQL: ${String(e && e.message || e).split("\n")[0]}`, true);
  }
  function formatSqlEditor() {
    if (!editor || !editor.format) return;
    try { editor.format(); } catch (e) { formatFailed(e); }
    editor.focus();
  }
  /** A name for autocomplete, put in quotes where the database needs them: `user` and `order` are words of SQL. */
  const named = (label, type, children) => {
    const own = { label, type, apply: quoteIdent(label) };
    return children ? { self: own, children } : own;
  };
  const asWritten = (tables) =>
    Object.fromEntries(Object.entries(tables).map(([path, columns]) => [path, named(path.split(".").pop(), "type", columns.map((c) => named(c, "property")))]));
  /** What autocomplete knows: the entities' tables and columns, and the names of database objects. */
  async function editorSchema() {
    const schema = await call("sql-schema");
    if (!S.caps.dbObjects) return isMongo() ? schema : { ...schema, namespace: asWritten(schema.namespace) };
    if (!O.list) O.list = await call("db-objects").catch(() => null);
    const namespace = asWritten(schema.namespace);
    const part = (s) => s.replace(/[\\.]/g, "\\$&"); // a dot separates schema and name
    for (const o of O.list?.objects || []) {
      if (!["view", "materialized-view", "procedure", "function", "sequence", "synonym"].includes(o.type)) continue;
      const key = (o.schema && o.schema !== defaultSchemaName() ? part(o.schema) + "." : "") + part(o.name);
      namespace[key] ||= named(o.name, "type", []);
    }
    return { ...schema, namespace };
  }
  async function openSqlWith(sql) {
    if (!leaveObjects()) return;
    sqlFileName = null;
    // the editor's text is replaced: keep it in the history
    const draft = String(store.get(draftKey(), "")).trim();
    const kept = store.get(historyKey(), []);
    if (draft && draft !== sql.trim() && draft !== "SELECT 1;" && !kept.includes(draft)) store.set(historyKey(), [draft, ...kept].slice(0, 50));
    S.view = "sql";
    writeHash(true);
    showView();
    await ensureEditor();
    editor.setValue(sql);
    store.set(draftKey(), sql);
  }
  /** Named queries kept until deleted, apart from the history (which only keeps the last 50). */
  const savedKey = () => (isMongo() ? "mongo-saved" : "sql-saved");
  const savedQueries = () => store.get(savedKey(), []);
  const oneLine = (q) => q.replace(/\s+/g, " ").trim();
  /* ---------- SQL files: open, drop, download ---------- */
  const FILE_MAX = 5 * 1024 * 1024;
  let sqlFileName = null; // the file last opened, so a download keeps its name
  const sqlFileExt = () => (isMongo() ? ".js" : ".sql");
  function pickSqlFile() {
    const f = $("#sql-file");
    f.accept = isMongo() ? ".js,.txt,.json,text/javascript,text/plain" : ".sql,.txt,.ddl,application/sql,text/plain";
    f.value = "";
    f.click();
  }
  async function openSqlFile(file) {
    if (!file) return;
    if (file.size > FILE_MAX) { toast(`${file.name} is larger than 5 MB; open it with a database tool instead`, true); return; }
    const { text, legacy } = await readTextFile(file);
    if (text.includes("\u0000")) { toast(`${file.name} is not a text file`, true); return; }
    await openSqlWith(text);
    sqlFileName = file.name;
    toast(`Opened ${file.name}${legacy ? ". It isn't UTF-8, so it was read as Windows-1252: check accented letters" : ""}`, false, legacy ? { ms: 8000 } : {});
  }
  function saveSqlFile() {
    if (!editor) return;
    const name = sqlFileName || (isMongo() ? "query.js" : "query.sql");
    download(/\.\w+$/.test(name) ? name : name + sqlFileExt(), editor.getValue(), isMongo() ? "text/javascript" : "application/sql");
    toast(`Downloaded ${name}`);
  }
  function wireSqlFiles() {
    $("#sql-open").onclick = pickSqlFile;
    $("#sql-save").onclick = saveSqlFile;
    $("#sql-file").addEventListener("change", (e) => openSqlFile(e.target.files[0]));
    const view = $("#view-sql");
    const hasFile = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    // capture: the editor would otherwise take the drop
    view.addEventListener("dragover", (e) => { if (!hasFile(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; view.classList.add("dropping"); }, true);
    view.addEventListener("dragleave", (e) => { if (!view.contains(e.relatedTarget)) view.classList.remove("dropping"); });
    view.addEventListener("drop", (e) => {
      view.classList.remove("dropping");
      if (!hasFile(e)) return;
      e.preventDefault();
      e.stopPropagation();
      openSqlFile(e.dataTransfer.files[0]);
    }, true);
    document.addEventListener("keydown", (e) => {
      if (S.view !== "sql" || !(e.ctrlKey || e.metaKey) || e.altKey || letter(e) !== "s") return;
      e.preventDefault(); // not the browser's "Save page"
      if (e.shiftKey) saveSqlFile();
      else if (editor) saveQuery(editor.getValue().trim());
    });
  }
  function renderHistory() {
    const n = store.get(historyKey(), []).length + savedQueries().length;
    $("#sql-history-label").textContent = n ? `History (${n})` : "History";
  }
  async function useQuery(q) {
    closeFloating();
    await ensureEditor();
    editor.setValue(q);
    store.set(draftKey(), q);
    editor.focus();
  }
  /**
   * The History menu: saved queries first, then recent ones. Typing filters both (by name and
   * text); Up/Down move through them and Enter puts one in the editor. Each can be deleted.
   */
  function openHistoryMenu() {
    const btn = $("#sql-history");
    const m = $("#menu");
    const input = el("input", { type: "text", id: "sql-history-search", placeholder: "Search saved and recent queries", "aria-label": "Search saved and recent queries", autocomplete: "off" });
    // not a role="menu": each query has its own delete button beside it
    const list = el("div", { class: "m-items" });
    let cur = 0;
    let rows = [];
    const draw = () => {
      const q = input.value.trim().toLowerCase();
      const has = (...t) => !q || t.some((x) => x.toLowerCase().includes(q));
      const saved = savedQueries().filter((s) => has(s.name, s.sql));
      const recent = store.get(historyKey(), []).filter((x) => has(x));
      const total = savedQueries().length + store.get(historyKey(), []).length;
      rows = [];
      const row = (label, hint, icon, sql, title, onDelete, deleteLabel) => {
        const item = el("button", { class: "m-item", title, onmouseenter: () => { cur = rows.indexOf(item); mark(); }, onclick: () => useQuery(sql) },
          ico(icon), el("span", { text: label }), hint ? el("span", { class: "hint", text: hint }) : null);
        rows.push(item);
        return el("div", { class: "m-row" }, item,
          el("button", { class: "icon-btn bare", tabindex: "-1", title: deleteLabel, "aria-label": deleteLabel, onclick: () => { onDelete(); renderHistory(); draw(); input.focus(); } }, ico("x")));
      };
      const nodes = [];
      if (saved.length) {
        nodes.push(el("div", { class: "m-group", text: "Saved queries" }));
        for (const s of saved) nodes.push(row(s.name, oneLine(s.sql).slice(0, 60), "bookmark", s.sql, s.sql,
          () => store.set(savedKey(), savedQueries().filter((x) => x.name !== s.name)), `Delete saved query “${s.name}”`));
      }
      if (recent.length) {
        nodes.push(el("div", { class: "m-group", text: "Recent queries" }));
        for (const r of recent) nodes.push(row(oneLine(r).slice(0, 200), "", "code", r, r,
          () => store.set(historyKey(), store.get(historyKey(), []).filter((x) => x !== r)), "Remove from history"));
      }
      if (!nodes.length) nodes.push(el("div", { class: "m-group", text: total ? "No matches" : "No queries run yet" }));
      nodes.push(el("div", { class: "m-sep" }));
      const current = editor ? editor.getValue().trim() : "";
      nodes.push(el("button", { class: "m-item", id: "sql-save-query", disabled: !current, onclick: () => saveQuery(current) },
        ico("plus"), el("span", { text: "Save current query…" })));
      if (store.get(historyKey(), []).length) {
        nodes.push(el("button", { class: "m-item", onclick: () => { closeFloating(); store.set(historyKey(), []); renderHistory(); btn.focus(); } },
          ico("x"), el("span", { text: "Clear history" }), savedQueries().length ? el("span", { class: "hint", text: "saved queries stay" }) : null));
      }
      list.replaceChildren(...nodes);
      cur = Math.min(cur, Math.max(0, rows.length - 1));
      mark();
    };
    const mark = () => rows.forEach((b, i) => b.classList.toggle("cur", i === cur));
    const move = (d) => { if (!rows.length) return; cur = (cur + d + rows.length) % rows.length; mark(); rows[cur].scrollIntoView({ block: "nearest" }); };
    input.addEventListener("input", () => { cur = 0; draw(); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
      else if (e.key === "Enter") { e.preventDefault(); rows[cur]?.click(); }
      else if (e.key === "Escape") { e.preventDefault(); closeFloating(); btn.focus(); }
    });
    m.replaceChildren(el("div", { class: "m-search" }, ico("search"), input), list);
    draw();
    floatingOnClose = null;
    btn.setAttribute("aria-expanded", "true");
    place(m, btn, { width: 420 });
    input.focus();
  }
  /** Name the editor's query in a popover anchored to the History button (Enter saves, Esc cancels). */
  function saveQuery(sql) {
    if (!sql) return;
    closeFloating();
    const pop = $("#popover");
    const existing = savedQueries().find((s) => s.sql === sql);
    const input = el("input", { type: "text", id: "sql-save-name", value: existing ? existing.name : "", placeholder: "Query name", "aria-label": "Query name", maxlength: "80", autocomplete: "off" });
    const btn = el("button", { type: "button", class: "btn primary", id: "sql-save-confirm" });
    const sync = () => {
      const name = input.value.trim();
      btn.textContent = savedQueries().some((s) => s.name === name) ? "Replace" : "Save";
      btn.disabled = !name;
    };
    const submit = () => {
      const name = input.value.trim();
      if (!name) return;
      const list = savedQueries().filter((s) => s.name !== name && !(existing && s === existing));
      list.push({ name, sql });
      list.sort((a, b) => a.name.localeCompare(b.name));
      store.set(savedKey(), list);
      closeFloating();
      renderHistory();
      toast(`Saved query “${name}”`);
      editor?.focus();
    };
    btn.onclick = submit;
    input.addEventListener("input", sync);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
      else if (e.key === "Escape") { e.preventDefault(); closeFloating(); editor?.focus(); }
    });
    pop.replaceChildren(
      el("div", { class: "pv-body" },
        el("div", { class: "imp-head", text: existing ? `Rename “${existing.name}”` : "Save this query" }),
        input,
        el("pre", { class: "note sql-save-preview", text: sql.length > 400 ? sql.slice(0, 400) + "…" : sql })),
      el("div", { class: "pv-foot" }, el("button", { type: "button", class: "btn", onclick: () => { closeFloating(); editor?.focus(); } }, "Cancel"), btn));
    sync();
    floatingOnClose = null;
    place(pop, $("#sql-history"), { width: 360 });
    input.focus();
    input.select();
  }
  /**
   * The offset after the string, quoted name, comment or $tag$ body that starts at `i`, or `i` when
   * none does. The rules are the server's (src/sql-text.ts) and differ per database.
   */
  function skipSqlToken(sql, i) {
    const pg = /postgres|cockroach/.test(S.meta.driver), my = /mysql|mariadb/.test(S.meta.driver), ms = S.meta.driver === "mssql";
    const c = sql[i], next = sql[i + 1];
    const after = (end, from) => { const at = sql.indexOf(end, from); return at < 0 ? sql.length : at + end.length; };
    if (c === "-" && next === "-" && (!my || /^\s?$/.test(sql[i + 2] ?? ""))) return after("\n", i);
    if (c === "#" && my) return after("\n", i);
    if (c === "/" && next === "*") {
      if (!pg && !ms) return after("*/", i + 2);
      let depth = 1, j = i + 2;
      while (j < sql.length && depth) {
        const two = sql.slice(j, j + 2);
        depth += two === "/*" ? 1 : two === "*/" ? -1 : 0;
        j += two === "/*" || two === "*/" ? 2 : 1;
      }
      return j;
    }
    if (c === "'" || c === '"' || c === "`") {
      const escapes = my ? c !== "`" : pg && c === "'" && /(^|[^\w$])e$/i.test(sql.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c) { if (sql[j + 1] !== c) return j + 1; j += 2; }
        else j += escapes && sql[j] === "\\" ? 2 : 1;
      }
      return sql.length;
    }
    const q = S.meta.driver === "oracle" && /^q'\S$/i.test(sql.slice(i, i + 3)) && !/[\w$]/.test(sql[i - 1] ?? "") ? sql[i + 2] : "";
    if (q) return after(`${{ "[": "]", "(": ")", "{": "}", "<": ">" }[q] ?? q}'`, i + 3);
    if (c === "[" && /mssql|sqlite|sqljs/.test(S.meta.driver)) {
      let end = after("]", i + 1);
      while (ms && sql[end] === "]") end = after("]", end + 1); // ]] is a bracket in the name
      return end;
    }
    if (c === "$" && pg && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 70));
      if (tag) return after(tag[0], i + tag[0].length);
    }
    return i;
  }
  /**
   * The `:name` placeholders in a script, in order of first use: the same rules as the server's
   * namedParameters (not in strings, quoted names, comments, $$ blocks; not ::casts or x:y).
   */
  function sqlParamNames(sql) {
    const names = [];
    for (let i = 0; i < sql.length;) {
      const end = skipSqlToken(sql, i);
      if (end > i) i = end;
      else if (sql.startsWith("::", i)) i += 2;
      else {
        const m = sql[i] === ":" && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "") && !(S.meta.driver === "oracle" && /^:(new|old)\./i.test(sql.slice(i, i + 5))) ? /^:([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(i, i + 200)) : null;
        if (m && !names.includes(m[1])) names.push(m[1]);
        i += m ? m[0].length : 1;
      }
    }
    return names;
  }
  /** What a typed value is sent as: a number, NULL, or the text itself. */
  const paramValue = (s) => (/^-?\d+(\.\d+)?$/.test(s.trim()) && Number.isFinite(Number(s)) ? Number(s) : s === "NULL" ? null : s);
  /** A form under Run with one field per placeholder; values are remembered by name. */
  function openSqlParams(names) {
    const saved = store.get("sql-params", {});
    const pop = $("#popover");
    closeFloating();
    const inputs = names.map((n) => el("input", { type: "text", class: "sp-input", "data-name": n, value: saved[n] ?? "", "aria-label": `Value for :${n}`, spellcheck: "false" }));
    const go = () => {
      const values = {};
      const keep = { ...store.get("sql-params", {}) };
      inputs.forEach((inp) => { values[inp.dataset.name] = paramValue(inp.value); keep[inp.dataset.name] = inp.value; });
      store.set("sql-params", keep);
      closeFloating();
      editor.focus(); // back where the person was typing, so Ctrl/Cmd+Enter runs it again
      runSql({ params: values });
    };
    pop.replaceChildren(el("form", { class: "sql-params", onsubmit: (e) => { e.preventDefault(); go(); } },
      el("div", { class: "sp-title", text: names.length === 1 ? "Value for the query" : `Values for the query (${names.length})` }),
      ...names.map((n, k) => el("label", { class: "sp-row" }, el("code", { text: ":" + n }), inputs[k])),
      el("div", { class: "sp-hint muted small", text: "Sent as bound parameters, never pasted into the SQL. Numbers go as numbers, NULL as NULL, anything else as text." }),
      el("div", { class: "sp-actions" },
        el("button", { type: "button", class: "btn", onclick: () => { closeFloating(); $("#sql-run").focus(); } }, "Cancel"),
        el("button", { type: "submit", class: "btn primary" }, ico("play"), " Run"))));
    place(pop, $("#sql-run"), { width: 340 });
    setTimeout(() => (inputs.find((i) => !i.value) || inputs[0]).focus(), 0);
  }
  /** The text without comments, and with strings and quoted names emptied. */
  function sqlCode(text) {
    let out = "";
    for (let i = 0; i < text.length;) {
      const end = skipSqlToken(text, i);
      out += end === i ? text[i] : /^(--|#|\/\*(?!M?!))/.test(text.slice(i, i + 4)) ? " " : "''";
      i = Math.max(end, i + 1);
    }
    return out;
  }
  /** The kind of body the semicolons of a statement belong to, by its text up to the first of them, as on the server (bodyOf). */
  function sqlBodyOf(text) {
    const driver = S.meta.driver;
    if (/mysql|mariadb/.test(driver) || !/^\s*(create|alter|begin|declare|--|\/\*)/i.test(text)) return null;
    const code = sqlCode(text);
    if (driver === "oracle") return /^\s*(begin|declare|create\s+(or\s+replace\s+)?((non)?editionable\s+)?(procedure|function|trigger|package|type\s+body))\b/i.test(code) ? "batch" : null;
    if (driver === "mssql") return /^\s*(create|alter)\s+(or\s+alter\s+)?(proc|procedure|function|trigger)\b/i.test(code) ? "batch" : null;
    const body = /sqlite|sqljs/.test(driver) ? /^\s*create\s+(temp(orary)?\s+)?trigger\b/i.test(code) && /\bbegin\b/i.test(code)
      : /postgres|cockroach/.test(driver) && /^\s*create\b[\s\S]*\bbegin\s+atomic\b/i.test(code);
    return body ? "end" : null;
  }
  /**
   * The line at `i` that a database's own tools read, and that is no SQL: GO on SQL Server, a slash on Oracle,
   * DELIMITER on MySQL. As { length, delimiter }, or null.
   */
  function sqlToolLine(sql, i) {
    if (i !== 0 && sql[i - 1] !== "\n") return null;
    const line = sql.slice(i, i + 200), driver = S.meta.driver;
    const m = driver === "mssql" ? /^[ \t]*go(?:[ \t]+(\d+))?[ \t]*;?[ \t]*(?:--[^\n]*)?(?:\r?\n|$)/i.exec(line)
      : driver === "oracle" ? /^[ \t]*\/[ \t]*(?:\r?\n|$)/.exec(line)
      : /mysql|mariadb/.test(driver) ? /^[ \t]*delimiter[ \t]+(\S+)[^\n]*(?:\n|$)/i.exec(line) : null;
    return m && { length: m[0].length, delimiter: driver === "mssql" ? undefined : m[1] };
  }
  /** A script cut at those lines, for the formatter: { text, keep }, where `keep` is not to be laid out. */
  function sqlSections(sql) {
    const out = [];
    let start = 0, delimiter = ";";
    // the formatter ends statements at semicolons: what ends at $$ stays as it was typed
    const push = (end) => out.push(delimiter === ";" ? { text: sql.slice(start, end) } : { text: sql.slice(start, end).replace(/^\s*\n|\s+$/g, ""), keep: true });
    for (let i = 0; i < sql.length;) {
      const line = sqlToolLine(sql, i);
      if (!line) { i = Math.max(skipSqlToken(sql, i), i + 1); continue; }
      push(i);
      out.push({ text: sql.slice(i, i + line.length).trim(), keep: true });
      start = i += line.length;
      delimiter = line.delimiter || delimiter;
    }
    push(sql.length);
    return out;
  }
  /**
   * The statements of a script as { from, to }, split like the server does (splitStatements): at
   * semicolons, GO lines on SQL Server and / lines on Oracle, and what a DELIMITER line says on MySQL.
   */
  function sqlPieces(sql) {
    const out = [];
    let start = 0, delimiter = ";";
    let body, last = 0; // the statement's body, and the last semicolon in it
    const startAt = (next) => { start = last = next; body = undefined; };
    const push = (end, next) => { out.push({ from: start, to: end }); startAt(next); };
    for (let i = 0; i < sql.length;) {
      const line = sqlToolLine(sql, i);
      if (line && !line.delimiter) push(i, i + line.length);
      else if (line && !sqlCode(sql.slice(start, i)).trim()) { delimiter = line.delimiter; startAt(i + line.length); }
      if (start > i) { i = start; continue; }
      if (delimiter !== ";" && sql.startsWith(delimiter, i)) { push(i, i + delimiter.length); i = start; continue; }
      const end = skipSqlToken(sql, i);
      if (end === i && sql[i] === ";" && delimiter === ";") {
        if (body === undefined) body = sqlBodyOf(sql.slice(start, i));
        if (!body || (body === "end" && /(;|\batomic|\bbegin)\s*end\s*$/i.test(sqlCode(sql.slice(last, i))))) push(i, i + 1);
        else last = i;
      }
      i = Math.max(end, i + 1);
    }
    push(sql.length, sql.length);
    return out;
  }
  /**
   * The statement around offset `at`. A cursor after the last
   * semicolon (on a blank line or a comment) means the statement before it.
   * Returns { from, to } trimmed to the statement, or null.
   */
  function statementAt(text, at) {
    const pieces = sqlPieces(text);
    const meaningful = (p) => sqlCode(text.slice(p.from, p.to)).trim() !== "";
    // the piece holding the cursor; a cursor right after a semicolon, with nothing more on its
    // line, belongs to the statement that semicolon ends
    let k = pieces.findIndex((p) => at <= p.to); // on a GO or DELIMITER line: the next one
    if (k > 0 && at === pieces[k].from && /^[ \t]*(\r?\n|$)/.test(text.slice(at))) k--;
    while (k > 0 && !meaningful(pieces[k])) k--;
    if (k < 0 || !meaningful(pieces[k])) return null;
    let { from, to } = pieces[k];
    while (from < to && /\s/.test(text[from])) from++;
    while (to > from && /\s/.test(text[to - 1])) to--;
    return { from, to };
  }
  /** Show the Stop button while something runs that is named `runId`, until `over()`. */
  function offerStop() {
    const runId = uid(), stop = $("#sql-stop");
    // most are done before a button could be clicked
    const slow = S.caps.sqlStop ? setTimeout(() => stop.classList.remove("hidden"), 400) : null;
    stop.disabled = false;
    stop.onclick = async () => {
      stop.disabled = true;
      $("#sql-status").textContent = "Stopping…";
      await call("raw-cancel", { runId }).catch(() => undefined);
    };
    return { runId, over: () => { clearTimeout(slow); stop.classList.add("hidden"); } };
  }
  async function runSql({ atCursor = false, params = null } = {}) {
    if (!editor) return; // still loading
    if ($("#sql-run").disabled) return toast("Still running"); // Ctrl+Enter again would run it again
    const sel = editor.getSelection();
    let sql = (sel && sel.trim()) || editor.getValue().trim();
    let scope = sel && sel.trim() ? " · selection" : "";
    if (atCursor && !scope && editor.view && !isMongo()) {
      const text = editor.getValue();
      const range = statementAt(text, editor.view.state.selection.main.head);
      if (!range) return;
      sql = text.slice(range.from, range.to);
      // show what ran: select it, as if it had been selected by hand
      editor.view.dispatch({ selection: { anchor: range.from, head: range.to } });
      scope = " · statement at the cursor";
    }
    if (!sql) return;
    store.set(draftKey(), editor.getValue());
    if (!isMongo() && !params) {
      const names = sqlParamNames(sql);
      // the form runs this again with the values; a statement at the cursor is selected by now
      if (names.length) return openSqlParams(names);
    }
    $("#sql-status").textContent = "Running…";
    $("#sql-run").disabled = true;
    $("#sql-results").classList.add("hidden");
    $("#sql-plan").classList.add("hidden");
    $("#sql-grid").classList.remove("hidden");
    const { runId, over } = offerStop();
    try {
      const r = await call("raw", { sql, runId, ...(params ? { params } : {}) });
      const remember = () => {
        const h = store.get(historyKey(), []).filter((q) => q !== sql);
        h.unshift(sql);
        store.set(historyKey(), h.slice(0, 50));
        renderHistory();
      };
      if (r.note) toast(r.note);
      // a script of several statements: each one's result in turn
      if (r.results && r.results.length > 1) {
        showScriptResults(r, sel && sel.trim());
        remember();
        return;
      }
      lastResult = r.rows;
      lastCols = r.columns || null;
      sqlSort = null;
      renderSqlGrid();
      $("#sql-status").textContent = `${r.rows.length ? rowsOf(r) + (r.rows.length > 5000 ? " (showing 5,000)" : "") : "Done" + (r.rowCount ? ` · ${r.rowCount} affected` : "")} · ${r.durationMs} ms${scope}${params ? ` · ${plural(Object.keys(params).length, "parameter")}` : ""}`;
      $("#sql-export").disabled = !r.rows.length;
      $("#sql-export").title = r.rows.length ? "" : "The last statement returned no rows";
      const empty = $("#sql-empty");
      empty.classList.remove("error");
      empty.classList.toggle("hidden", r.rows.length > 0);
      empty.replaceChildren(r.rowCount ? `Done. ${plural(r.rowCount, "row")} affected.` : "The statement returned no rows.");
      syncSqlChart();
      const h = store.get(historyKey(), []).filter((q) => q !== sql);
      h.unshift(sql);
      store.set(historyKey(), h.slice(0, 50));
      renderHistory();
    } catch (e) {
      $("#sql-status").textContent = "";
      $("#sql-grid").replaceChildren();
      lastResult = null;
      syncSqlChart();
      $("#sql-export").disabled = true;
      const empty = $("#sql-empty");
      empty.classList.remove("hidden");
      empty.classList.add("error");
      if (e.message === "Stopped") empty.replaceChildren("Stopped. The statement didn't finish.");
      else empty.replaceChildren(el("div", { class: "err-title" }, ico("err"), isMongo() ? "The command failed" : "The query failed"), el("pre", { class: "err-msg", text: e.message }));
    } finally {
      over();
      $("#sql-run").disabled = false;
    }
  }
  /* ---------- chart of a SQL result ---------- */
  let sqlChartOn = false;
  const numOf = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const isStamp = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) && !Number.isNaN(Date.parse(v));
  /**
   * What a result can be drawn as, or null: up to 3 numeric columns (one shared y axis) against the
   * first other column. Dates or numbers along x make lines (dots when x repeats); text makes columns (60 at most).
   */
  function chartPlan(rows) {
    if (!rows || rows.length < 2 || rows.length > 2000) return null;
    const cols = columnsOf(rows, lastCols);
    const numeric = cols.filter((c) => rows.every((r) => r[c] === null || r[c] === undefined || numOf(r[c]) !== null) && rows.some((r) => numOf(r[c]) !== null));
    const x = cols.find((c) => !numeric.includes(c)) ?? (numeric.length > 1 ? numeric[0] : undefined);
    if (x === undefined) return null;
    const all = numeric.filter((c) => c !== x);
    if (!all.length) return null;
    const time = rows.every((r) => r[x] === null || isStamp(r[x])) && rows.some((r) => isStamp(r[x]));
    // ordered x: a line, unless x repeats (then each row is a dot); text x: columns
    const xs = rows.map((r) => r[x]).filter((v) => v !== null && v !== undefined).map(String);
    const kind = time || numeric.includes(x) ? (new Set(xs).size === xs.length ? "line" : "dots") : "bar";
    if (kind === "bar" && rows.length > 60) return null;
    return { x, series: all.slice(0, 3), dropped: all.length - 3, kind, time };
  }
  function niceTicks(lo, hi, n = 5) {
    if (lo === hi) { lo -= 1; hi += 1; }
    const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
    const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
    const out = [];
    // each by itself: added up, the steps from -0.3 to 0.3 miss the 0
    for (let i = Math.floor(lo / step); i * step <= hi + step * 1e-9; i++) out.push(+(i * step).toPrecision(12));
    if (out[out.length - 1] < hi) out.push(+(out[out.length - 1] + step).toPrecision(12));
    return out;
  }
  const shortNum = (v) => Math.abs(v) >= 1e13 ? v.toExponential(1).replace("e+", "e") : Math.abs(v) >= 1e9 ? +(v / 1e9).toPrecision(3) + "B" : Math.abs(v) >= 1e6 ? +(v / 1e6).toPrecision(3) + "M" : Math.abs(v) >= 1e4 ? +(v / 1e3).toPrecision(3) + "k" : String(+v.toPrecision(6));
  function renderSqlChart() {
    const box = $("#sql-chart");
    const plan = chartPlan(lastResult);
    if (!plan) { box.replaceChildren(); return; }
    const NS = "http://www.w3.org/2000/svg";
    const s = (tag, attrs = {}, ...kids) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, v);
      for (const k of kids.flat()) if (k) n.append(k);
      return n;
    };
    const tip = (text) => s("title", {}, text);
    const W = Math.max(320, $(".sql-grid-wrap").clientWidth - 34), H = Math.max(200, Math.min(380, $(".sql-grid-wrap").clientHeight - 80));
    const M = { l: 52, r: 16, t: 10, b: 34 };
    const iw = W - M.l - M.r, ih = H - M.t - M.b;
    const color = (i) => `var(--series-${i + 1})`;
    const xLabel = (v) => (v === null || v === undefined ? "NULL" : plan.time ? localStamp(new Date(v)) : asText(v));
    let rows = lastResult.filter((r) => plan.kind === "bar" || r[plan.x] !== null);
    const xv = (r) => (plan.time ? Date.parse(r[plan.x]) : numOf(r[plan.x]));
    if (plan.kind === "line") rows = [...rows].sort((a, b) => xv(a) - xv(b));
    const vals = rows.flatMap((r) => plan.series.map((c) => numOf(r[c]))).filter((v) => v !== null);
    const ticks = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals));
    const [y0, y1] = [ticks[0], ticks[ticks.length - 1]];
    const Y = (v) => M.t + ih - ((v - y0) / (y1 - y0)) * ih;
    const g = [s("g", { class: "grid" }, ticks.map((t) => s("line", { x1: M.l, x2: M.l + iw, y1: Y(t), y2: Y(t) })))];
    const axis = s("g", { class: "axis" }, ticks.map((t) => s("text", { x: M.l - 8, y: Y(t) + 4, "text-anchor": "end" }, shortNum(t))), s("line", { class: "base", x1: M.l, x2: M.l + iw, y1: Y(0), y2: Y(0) }));
    const font = `11px ${getComputedStyle(box).fontFamily}`; // that of .sql-chart .axis text
    const wide = (text) => textMeter(font).measureText(text).width;
    let end = -Infinity;
    /** A label under the chart: inside its edges, and left out if it would touch the one before it. */
    const under = (x, text) => {
      const half = wide(text) / 2, at = Math.max(half + 1, Math.min(W - half - 1, x));
      if (at - half < end + 6) return;
      end = at + half;
      axis.append(s("text", { class: "under", x: at, y: H - 12, "text-anchor": "middle" }, text));
    };
    const marks = [];
    if (plan.kind === "bar") {
      const band = iw / rows.length, n = plan.series.length;
      const bw = Math.max(2, Math.min(40, (band * 0.72 - (n - 1) * 2) / n));
      const names = rows.map((r) => xLabel(r[plan.x]).slice(0, 200));
      const every = Math.max(1, Math.ceil((Math.min(110, Math.max(...names.map(wide))) + 8) / band)); // up to 110 pixels for a name, or its band
      rows.forEach((r, i) => {
        const left = M.l + i * band + (band - (bw * n + (n - 1) * 2)) / 2;
        plan.series.forEach((c, k) => {
          const v = numOf(r[c]);
          if (v === null) return;
          const x = left + k * (bw + 2), top = Y(Math.max(v, 0)), bot = Y(Math.min(v, 0)), h = Math.max(1, bot - top), rad = Math.min(4, bw / 2, h);
          // the data end is rounded, the baseline end square
          const d = v >= 0
            ? `M${x},${bot}V${top + rad}Q${x},${top} ${x + rad},${top}H${x + bw - rad}Q${x + bw},${top} ${x + bw},${top + rad}V${bot}Z`
            : `M${x},${top}V${bot - rad}Q${x},${bot} ${x + rad},${bot}H${x + bw - rad}Q${x + bw},${bot} ${x + bw},${bot - rad}V${top}Z`;
          marks.push(s("path", { class: "c-bar", d, fill: color(k) }, tip(`${xLabel(r[plan.x])}\n${c}: ${asText(r[c])}`)));
        });
        if (i % every === 0) under(M.l + i * band + band / 2, cutText(names[i], font, every * band - 8));
      });
    } else {
      const xs = rows.map(xv);
      const [a, b] = [Math.min(...xs), Math.max(...xs)];
      const X = (v) => M.l + (b === a ? iw / 2 : ((v - a) / (b - a)) * iw);
      const day = 864e5;
      const when = (t) => (b - a < 2 * day ? localStamp(new Date(t)).slice(11, 16) : localStamp(new Date(t)).slice(0, 10));
      if (plan.time) {
        const gaps = Math.max(1, Math.min(4, Math.floor(iw / (wide(when(a)) + 24)))); // the last one is moved in from the edge
        for (let k = 0; k <= gaps; k++) under(X(a + ((b - a) * k) / gaps), when(a + ((b - a) * k) / gaps));
      } else for (const t of niceTicks(a, b, 5)) if (t >= a && t <= b) under(X(t), shortNum(t));
      plan.series.forEach((c, k) => {
        const pts = rows.map((r) => [X(xv(r)), numOf(r[c]), r]).filter((p) => p[1] !== null);
        if (plan.kind === "line") marks.push(s("path", { d: pts.map((p, i) => `${i ? "L" : "M"}${p[0]},${Y(p[1])}`).join(""), fill: "none", stroke: color(k), "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        for (const [px, v, r] of pts) {
          // a hit target bigger than the mark; the marker itself only when the points are few
          marks.push(s("circle", { class: "hit", cx: px, cy: Y(v), r: 8 }, tip(`${xLabel(r[plan.x])}\n${c}: ${asText(r[c])}`)));
          if (pts.length <= 60 || plan.kind === "dots") marks.push(s("circle", { class: "dot", cx: px, cy: Y(v), r: 4, fill: color(k), stroke: "var(--bg)", "stroke-width": 2, "pointer-events": "none" }));
        }
      });
    }
    const label = `${plan.series.join(", ")} by ${plan.x}`;
    box.replaceChildren(
      plan.series.length > 1 ? el("div", { class: "legend" }, plan.series.map((c, k) => el("span", {}, el("i", { style: { background: color(k) } }), c))) : el("div", { class: "legend" }, el("span", { text: label })),
      s("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${{ bar: "Column", line: "Line", dots: "Dot" }[plan.kind]} chart of ${label}. The table view has every value.` }, g, axis, marks),
      plan.dropped > 0 ? el("p", { class: "note", text: `Showing the first 3 numeric columns of ${plan.dropped + 3}.` }) : "");
  }
  /** The Chart button shows when the result can be drawn; the choice stays for the next results. */
  function syncSqlChart() {
    const can = !!chartPlan(lastResult);
    const on = can && sqlChartOn;
    $("#sql-chart-btn").classList.toggle("hidden", !can);
    $("#sql-chart-btn").setAttribute("aria-pressed", String(on));
    $("#sql-chart-btn").textContent = on ? "Table" : "Chart";
    $("#sql-chart-btn").title = on ? "Show the result as a table" : "Show the result as a chart";
    $("#sql-chart").classList.toggle("hidden", !on);
    $("#sql-grid").classList.toggle("hidden", on);
    if (on) renderSqlChart();
  }
  /** Every statement of a script: its rows, or how many it changed, or its error (which stopped the script). */
  function showScriptResults(r, selection) {
    const box = $("#sql-results");
    const shown = 1000;
    const firstLine = (s) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > 160 ? t.slice(0, 160) + "…" : t; };
    const withRows = r.results.filter((x) => x.rows.length);
    const kept = withRows[withRows.length - 1];
    lastResult = kept ? kept.rows : null;
    lastCols = kept ? columnsOf(kept.rows, kept.columns) : null;
    $("#sql-grid").replaceChildren();
    $("#sql-grid").classList.add("hidden");
    $("#sql-empty").classList.add("hidden");
    box.replaceChildren(...r.results.map((x, i) => {
      const cols = columnsOf(x.rows, x.columns);
      const count = x.error ? "failed" : x.rows.length ? rowsOf(x) + (x.rows.length > shown ? ` (showing ${shown.toLocaleString()})` : "") : x.rowCount ? `${plural(x.rowCount, "row")} affected` : "done";
      return el("section", { class: "sql-result-item" + (x.error ? " failed" : "") },
        el("div", { class: "sql-plan-head" },
          el("span", { class: "muted", text: `${i + 1}.` }),
          x.statement ? el("code", { text: firstLine(x.statement), title: x.statement }) : el("span", { text: `Result ${i + 1}` }),
          el("span", { class: "muted sql-result-count", text: `${count} · ${x.durationMs} ms` })),
        x.error ? el("pre", { class: "err-msg", text: x.error }) : null,
        cols.length ? el("div", { class: "sql-plan-rows" }, el("table", { class: "plain-grid" },
          el("thead", {}, el("tr", {}, cols.map((c) => el("th", { text: c })))),
          el("tbody", {}, x.rows.slice(0, shown).map((row) => el("tr", {}, cols.map((c) => el("td", { title: clip(asText(row[c]), 400) }, format(null, row[c])))))))) : null);
    }));
    box.classList.remove("hidden");
    const failedAt = r.results.findIndex((x) => x.error);
    $("#sql-status").textContent = `${plural(r.results.length, r.results[0].statement === null ? "result" : "statement")} · ${r.durationMs} ms${failedAt >= 0 ? ` · stopped at statement ${failedAt + 1}` : ""}${selection ? " · selection" : ""}`;
    $("#sql-export").disabled = !lastResult;
    $("#sql-export").title = lastResult ? "Exports the last result with rows" : "No statement returned rows";
  }
  /** Explain: each statement's plan in place of the results. Analyze runs them, in a transaction that is rolled back. */
  async function explainSql(analyze) {
    if (!editor) return;
    const sel = editor.getSelection();
    const sql = (sel && sel.trim()) || editor.getValue().trim();
    if (!sql) return;
    if (analyze && !confirm("Analyze runs each statement to measure it, in a transaction that is rolled back afterwards. Functions it calls can still have effects outside the transaction, such as sequence values. Analyze it?")) return;
    store.set(draftKey(), editor.getValue());
    const buttons = ["#sql-explain", "#sql-analyze", "#sql-run"].map((id) => $(id));
    buttons.forEach((b) => (b.disabled = true));
    $("#sql-status").textContent = analyze ? "Analyzing…" : "Explaining…";
    const box = $("#sql-plan");
    const { runId, over } = analyze ? offerStop() : {}; // a plan alone takes no time
    try {
      const { plans } = await call("sql-explain", { sql, analyze, runId });
      lastResult = null;
      $("#sql-export").disabled = true;
      $("#sql-export").title = "Explain has no rows to export";
      $("#sql-grid").replaceChildren();
      $("#sql-grid").classList.add("hidden");
      $("#sql-empty").classList.add("hidden");
      const firstLine = (s) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > 160 ? t.slice(0, 160) + "…" : t; };
      box.replaceChildren(...plans.map((p, i) => el("section", { class: "sql-plan-item" },
        el("div", { class: "sql-plan-head" }, plans.length > 1 ? el("span", { class: "muted", text: `${i + 1}.` }) : null, el("code", { text: firstLine(p.statement), title: p.statement })),
        p.error ? el("p", { class: "err sql-plan-err", text: p.error }) : null,
        p.note ? el("p", { class: "note", text: p.note }) : null,
        p.text !== null ? el("pre", { class: "sql-plan-text", text: p.text }) : null,
        p.rows ? (() => {
          const cols = [...new Set(p.rows.flatMap((x) => Object.keys(x)))];
          return el("div", { class: "sql-plan-rows" }, el("table", { class: "plain-grid sql-plan-table" },
            el("thead", {}, el("tr", {}, cols.map((c) => el("th", { text: c })))),
            el("tbody", {}, p.rows.map((row) => el("tr", {}, cols.map((c) => el("td", { title: clip(asText(row[c]), 400) }, format(null, row[c]))))))));
        })() : null)));
      box.classList.remove("hidden");
      const failed = plans.filter((p) => p.error).length;
      $("#sql-status").textContent = `${analyze ? "Analyzed" : "Plan of"} ${plural(plans.length, "statement")}${analyze ? ", then rolled back" : ""}${failed ? ` · ${failed} without a plan` : ""}${sel && sel.trim() ? " · selection" : ""}`;
    } catch (e) {
      $("#sql-status").textContent = "";
      box.classList.add("hidden");
      $("#sql-grid").replaceChildren();
      const empty = $("#sql-empty");
      empty.classList.remove("hidden");
      empty.classList.add("error");
      empty.replaceChildren(el("div", { class: "err-title" }, ico("err"), "Explain failed"), el("pre", { class: "err-msg", text: e.message }));
    } finally {
      over?.();
      buttons.forEach((b) => (b.disabled = false));
    }
  }
  const columnsOf = (rows, columns) => (columns && columns.length ? columns : [...new Set(rows.flatMap((x) => Object.keys(x)))]);
  const sqlCols = () => columnsOf(lastResult, lastCols);
  /** Numbers by value, other values by their text (numeric-aware), NULLs always last. */
  function compareValues(a, b) {
    const na = a === null || a === undefined, nb = b === null || b === undefined;
    if (na || nb) return na === nb ? 0 : na ? 1 : -1;
    const num = (v) => (typeof v === "number" || typeof v === "bigint" ? Number(v) : typeof v === "string" && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v.trim()) ? Number(v) : NaN);
    const x = num(a), y = num(b);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
    return cellText(a).localeCompare(cellText(b), undefined, { numeric: true, sensitivity: "base" });
  }
  /** The result rows in the grid's order (sorted when a header was clicked). */
  function sqlRows() {
    if (!sqlSort) return lastResult;
    const { col, dir } = sqlSort;
    const sign = dir === "asc" ? 1 : -1;
    return lastResult.map((row, i) => [row, i]).sort(([a, i], [b, j]) => {
      const nulls = (a[col] === null || a[col] === undefined) - (b[col] === null || b[col] === undefined);
      return nulls || sign * compareValues(a[col], b[col]) || i - j; // NULLs last either way, stable
    }).map(([row]) => row);
  }
  function renderSqlGrid() {
    const cols = sqlCols();
    const rows = sqlRows();
    $("#sql-grid").replaceChildren(
      el("thead", {}, el("tr", {}, cols.map((c) => {
        const dir = sqlSort && sqlSort.col === c ? sqlSort.dir : null;
        return el("th", { class: "sortable", tabindex: "0", "aria-sort": dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none", title: "Sort by this column (click again to reverse, a third time for the original order)",
          onclick: () => sortSqlBy(c), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sortSqlBy(c); } } },
          el("span", { text: c }), dir ? ico(dir === "asc" ? "up" : "down", "sorted") : null);
      }))),
      el("tbody", {}, rows.slice(0, 5000).map((row) => el("tr", {}, cols.map((c) => el("td", { title: clip(asText(row[c]), 400) }, format(null, row[c])))))));
  }
  function sortSqlBy(col) {
    const dir = !sqlSort || sqlSort.col !== col ? "asc" : sqlSort.dir === "asc" ? "desc" : null;
    sqlSort = dir ? { col, dir } : null;
    renderSqlGrid();
    $(`#sql-grid th:nth-child(${sqlCols().indexOf(col) + 1})`)?.focus();
  }
  /** Export the last result (in the grid's order) as a file or to the clipboard. */
  function exportSqlResult(format) {
    closeFloating();
    if (!lastResult || !lastResult.length) return;
    const cols = sqlCols();
    const rows = sqlRows().map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
    if (format === "csv") return download("query-result.csv", toCsv(cols, rows, true), "text/csv");
    if (format === "json") return download("query-result.json", JSON.stringify(rows, null, 2), "application/json");
    const text = format === "tsv"
      ? [cols.join("\t"), ...rows.map((o) => cols.map((c) => tsvCell(o[c])).join("\t"))].join("\n")
      : [`| ${cols.join(" | ")} |`, `| ${cols.map(() => "---").join(" | ")} |`, ...rows.map((o) => `| ${cols.map((c) => cellText(o[c]).replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`)].join("\n");
    copyText(text).then(() => toast(`Copied ${plural(rows.length, "row")} as ${format === "tsv" ? "TSV" : "Markdown"}`), () => toast("Clipboard is not available here", true));
  }
  function openSqlExportMenu() {
    if (!lastResult || !lastResult.length) return;
    const m = $("#menu");
    const item = (f, icon, label, hint) => el("button", { class: "m-item", role: "menuitem", onclick: () => exportSqlResult(f) }, ico(icon), el("span", { text: label }), hint ? el("span", { class: "hint", text: hint }) : null);
    m.replaceChildren(el("div", { class: "m-items" },
      el("div", { class: "m-group", text: `Export ${plural(lastResult.length, "row")}` }),
      item("csv", "download", "CSV", "query-result.csv"),
      item("json", "download", "JSON", "query-result.json"),
      el("div", { class: "m-sep" }),
      item("tsv", "copy", "Copy as TSV (spreadsheet)"),
      item("markdown", "copy", "Copy as Markdown")));
    floatingOnClose = null;
    place(m, $("#sql-export"), { width: 280 });
  }

  /* ================================================================ */
  /* OBJECTS (views, procedures, functions, triggers, assemblies…)     */
  /* ================================================================ */
  const OBJECT_TYPES = {
    view: ["View", "Views"],
    "materialized-view": ["Materialized view", "Materialized views"],
    procedure: ["Procedure", "Procedures"],
    function: ["Function", "Functions"],
    trigger: ["Trigger", "Triggers"],
    sequence: ["Sequence", "Sequences"],
    event: ["Event", "Events"],
    type: ["Type", "Types"],
    synonym: ["Synonym", "Synonyms"],
    assembly: ["Assembly", "Assemblies"],
    extension: ["Extension", "Extensions"],
  };
  const OBJECT_GROUP_ROWS = 200;
  const O = {
    list: null, // last db-objects result
    failed: null, // why the list couldn't be loaded
    type: null, // type filter
    schema: null, // schema filter
    detail: null, // the object shown on the right
    form: null, // { mode: "create" | "edit", type, initial } while the form is open
    editor: null,
    dialect: null,
    expanded: new Set(), // groups shown beyond OBJECT_GROUP_ROWS
    reqId: 0,
  };
  const objectKey = (o) => `${o.type}:${o.id}`;
  const objectTitle = (o) => `${o.schema ? o.schema + "." : ""}${o.name}${o.signature || ""}`;
  const objectFormDirty = () => !!O.form && !!O.editor && O.editor.getValue() !== O.form.initial;
  /** Asks before an unsaved statement is thrown away. */
  const confirmLeaveObject = () => !objectFormDirty() || confirm("You have an unsaved statement. Discard it?");
  /** The entity behind a view, or behind the table of a trigger. */
  function entityOf(o) {
    const name = o.type === "view" || o.type === "materialized-view" ? o.name : o.parent;
    return name ? S.meta.tables.find((t) => t.tableName === name && schemaOf(t) === (o.schema || defaultSchemaName())) : null;
  }

  async function enterObjects() {
    renderObjects();
    await loadObjects();
    if (S.view === "objects" && !O.form) await openObject(S.object);
  }
  async function loadObjects() {
    const id = ++O.reqId;
    $("#ob-refresh").disabled = true;
    try {
      const list = await call("db-objects");
      if (id !== O.reqId) return;
      O.list = list;
      O.failed = null;
      if (O.type && !list.types.includes(O.type)) O.type = null;
      if (O.schema && !list.objects.some((o) => o.schema === O.schema)) O.schema = null;
    } catch (e) {
      if (id !== O.reqId) return;
      O.failed = e.message;
    } finally {
      if (id === O.reqId) $("#ob-refresh").disabled = false;
    }
    renderObjects();
  }

  /** The objects matching the schema and search filters; the type filter is applied on top. */
  function matchingObjects() {
    const words = $("#ob-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return O.list.objects.filter((o) => {
      if (O.schema && o.schema !== O.schema) return false;
      const text = `${objectTitle(o)} ${o.parent || ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }
  function renderObjects() {
    const canEdit = !!S.caps.dbObjectsEdit;
    const schemas = O.list ? [...new Set(O.list.objects.map((o) => o.schema).filter(Boolean))] : [];
    $("#ob-new").classList.toggle("hidden", !canEdit);
    $("#ob-new").disabled = !O.list;
    $("#ob-schema").classList.toggle("hidden", schemas.length < 2);
    $("#ob-schema-label").textContent = O.schema || "All schemas";
    const box = $("#ob-list");
    if (!O.list) {
      $("#ob-types").replaceChildren();
      box.replaceChildren(O.failed
        ? el("div", { class: "ob-msg", role: "alert" }, el("p", { class: "err", text: `The objects couldn't be loaded: ${O.failed}` }), el("button", { class: "btn", onclick: enterObjects }, "Try again"))
        : el("div", { class: "ob-msg", text: "Loading…" }));
      return;
    }
    const found = matchingObjects();
    const count = (type) => found.reduce((n, o) => n + (o.type === type ? 1 : 0), 0);
    const chip = (type, label, n) => el("button", {
      class: "ob-chip" + (O.type === type ? " on" : ""), type: "button", "aria-pressed": String(O.type === type), "data-type": type || "all",
      onclick: () => { O.type = type; renderObjects(); },
    }, label, el("span", { class: "ep-count", text: String(n) }));
    $("#ob-types").replaceChildren(chip(null, "All", found.length), ...O.list.types.map((t) => chip(t, OBJECT_TYPES[t][1], count(t))));

    const parts = O.list.errors.map((e) => el("div", { class: "ob-msg err", role: "alert", text: `${OBJECT_TYPES[e.type][1]} couldn't be read: ${e.message}` }));
    if (O.list.truncated) parts.push(el("div", { class: "ob-msg", text: "This database has more objects than Studio lists, so some are missing." }));
    const selected = O.detail && O.form?.mode !== "create" ? objectKey(O.detail) : null;
    for (const type of O.list.types) {
      if (O.type && type !== O.type) continue;
      const group = found.filter((o) => o.type === type);
      if (!group.length) continue;
      const shown = O.expanded.has(type) ? group : group.slice(0, OBJECT_GROUP_ROWS);
      parts.push(el("section", { "aria-label": OBJECT_TYPES[type][1] },
        el("h2", { class: "ob-group", text: OBJECT_TYPES[type][1] }),
        shown.map((o) => el("button", {
          class: "ob-item" + (objectKey(o) === selected ? " on" : ""), type: "button", "data-key": objectKey(o), "aria-current": objectKey(o) === selected ? "true" : null,
          title: objectTitle(o), onclick: () => selectObject(o),
        },
          el("span", { class: "ob-name" }, o.name, o.signature ? el("span", { class: "muted", text: o.signature }) : null),
          el("span", { class: "ob-sub", text: [o.schema && schemas.length > 1 ? o.schema : null, o.parent ? `on ${o.parent}` : null, o.detail].filter(Boolean).join(" · ") }))),
        shown.length < group.length ? el("button", { class: "btn subtle ob-more", type: "button", onclick: () => { O.expanded.add(type); renderObjects(); } }, `Show ${group.length - shown.length} more`) : null));
    }
    if (!found.filter((o) => !O.type || o.type === O.type).length) {
      const filtered = O.type || O.schema || $("#ob-search").value.trim();
      parts.push(el("div", { class: "ob-msg" },
        O.list.objects.length && filtered ? "No objects match." : "This database has no views, procedures or other objects yet.",
        O.list.objects.length && filtered ? el("button", { class: "btn", type: "button", onclick: () => { O.type = O.schema = null; $("#ob-search").value = ""; renderObjects(); } }, "Clear filters") : null));
    }
    box.replaceChildren(...parts);
  }
  function openObjectSchemaMenu() {
    const counts = new Map();
    for (const o of O.list.objects) if (o.schema) counts.set(o.schema, (counts.get(o.schema) || 0) + 1);
    openPicker($("#ob-schema"), {
      title: "Schemas",
      current: O.schema || "",
      items: [{ value: "", label: "All schemas", icon: "db", badge: O.list.objects.length, badgeTitle: plural(O.list.objects.length, "object") },
        ...[...counts.keys()].sort().map((s) => ({ value: s, label: s, icon: "db", badge: counts.get(s), badgeTitle: plural(counts.get(s), "object") }))],
      onPick: (s) => { O.schema = s || null; renderObjects(); },
    });
  }

  /* ---------- details ---------- */
  function selectObject(o) {
    if (!confirmLeaveObject()) return;
    O.form = null;
    S.object = objectKey(o);
    writeHash(true);
    return openObject(S.object);
  }
  /** Show the object with this `type:id` key, or the empty state. */
  async function openObject(key) {
    closeObjectEditor();
    O.form = null;
    O.detail = null;
    if (!key) return renderObjectDetail();
    const at = key.indexOf(":");
    const [type, id] = [key.slice(0, at), key.slice(at + 1)];
    $("#ob-detail").replaceChildren(el("div", { class: "empty-note", text: "Loading…" }));
    $(".ob-body").classList.add("has-detail");
    try {
      const d = await call("db-object", { type, id });
      if (S.object !== key || O.form) return; // another one was opened meanwhile
      O.detail = d;
      renderObjects();
      renderObjectDetail();
    } catch (e) {
      if (S.object !== key || O.form) return;
      S.object = null;
      writeHash();
      renderObjects();
      renderObjectDetail(e.message);
    }
  }
  function closeObject() {
    if (!confirmLeaveObject()) return;
    S.object = null;
    writeHash(true);
    openObject(null);
    renderObjects();
  }
  function closeObjectEditor() {
    if (O.editor?.view) O.editor.view.destroy();
    O.editor = null;
  }
  /** CodeMirror's text box has no name of its own; it keeps attributes it did not set. */
  function labelEditor(ed, label) {
    ed.view.contentDOM.setAttribute("aria-label", label);
    return ed;
  }
  /** A CodeMirror editor, or a plain textarea if that failed to load. */
  async function objectEditor(host, doc, { readOnly = false, onRun, onChange } = {}) {
    const [schema] = await Promise.all([O.dialect ? null : editorSchema().catch(() => null), loadCodeMirror()]);
    if (schema) O.dialect = schema;
    if (!host.isConnected) return null;
    if (window.StudioCM) return labelEditor(window.StudioCM.createSqlEditor(host, { doc, dialect: O.dialect?.dialect, schema: O.dialect?.namespace, readOnly, onRun, onChange, onFormatError: formatFailed }), "SQL definition");
    const ta = el("textarea", { spellcheck: "false", readonly: readOnly, "aria-label": "SQL" });
    ta.value = doc;
    ta.addEventListener("input", () => onChange?.());
    host.append(ta);
    return { getValue: () => ta.value, setValue: (v) => { ta.value = v; onChange?.(); }, replace: (from, to, text) => { ta.setRangeText(text, from, to); onChange?.(); }, focus: () => ta.focus() };
  }
  const backButton = () => el("button", { class: "icon-btn bare ob-back", type: "button", "aria-label": "Back to the list", title: "Back to the list", onclick: closeObject }, ico("prev"));

  function renderObjectDetail(problem) {
    const box = $("#ob-detail");
    const d = O.detail;
    $(".ob-body").classList.toggle("has-detail", !!d || !!problem);
    if (!d) {
      box.replaceChildren(el("div", { class: "empty-note" + (problem ? " err" : ""), text: problem || "Select an object to see its definition." }));
      return;
    }
    const canEdit = !!S.caps.dbObjectsEdit;
    const entity = entityOf(d);
    const source = d.definition;
    const copy = () => copyText(source).then(() => toast("Copied definition"), () => toast("Clipboard unavailable", true));
    const host = el("div", { class: "ob-code", id: "ob-code" });
    const section = (title, ...body) => el("section", { class: "ep-sec" }, el("h3", {}, title), body);
    box.replaceChildren(
      el("header", { class: "ob-head" },
        backButton(),
        el("div", { class: "ob-title" },
          el("h2", { text: objectTitle(d), title: objectTitle(d) }),
          el("div", { class: "note" }, [OBJECT_TYPES[d.type][0], d.detail, d.parent ? `on ${d.parent}` : null].filter(Boolean).join(" · "),
            entity ? el("button", { class: "ob-link", type: "button", onclick: () => openTable(entity.id) }, `Open ${entity.tableName} data`) : null)),
        el("div", { class: "ob-actions" },
          source ? el("button", { class: "btn", type: "button", id: "ob-copy", onclick: copy }, ico("copy"), "Copy") : null,
          source && S.caps.sqlEditor ? el("button", { class: "btn", type: "button", id: "ob-sql", title: "Open the definition in the SQL view", onclick: () => openSqlWith(source) }, ico("code"), "Open in SQL") : null,
          canEdit && d.callSql ? el("button", { class: "btn primary", type: "button", id: "ob-run", "aria-expanded": "false", "aria-controls": "ob-run-box", onclick: toggleRunForm }, ico("play"), "Run…") : null,
          d.callSql && S.caps.sqlEditor ? el("button", { class: "btn", type: "button", id: "ob-call", title: "Write a statement that runs it in the SQL view, with the values of the Run form. Nothing runs until you press Run SQL.", onclick: () => insertCall(d) }, ico("code"), "Insert call") : null,
          canEdit && d.edit ? el("button", { class: "btn", type: "button", id: "ob-edit", onclick: editObject }, ico("edit"), "Edit") : null,
          canEdit ? el("button", { class: "btn ob-drop", type: "button", id: "ob-drop", "aria-haspopup": "dialog", onclick: openDropObject }, "Drop…") : null)),
      el("div", { class: "ob-scroll" },
        el("div", { id: "ob-run-box", class: "hidden" }),
        d.parameters.length || d.returns ? section("Parameters",
          el("ul", { class: "ep-cols" },
            d.parameters.map((p) => el("li", { class: "ob-param" },
              el("span", { class: "ep-kind", text: p.mode === "inout" ? "in/out" : p.mode }),
              el("span", { class: "ep-col-name", text: p.name || "(unnamed)" }),
              el("span", { class: "ep-type", text: p.type + (p.default === null ? "" : ` = ${p.default}`) }))),
            d.returns ? el("li", { class: "ob-param" }, el("span", { class: "ep-kind", text: "returns" }), el("span"), el("span", { class: "ep-type", text: d.returns })) : null)) : null,
        source || d.definitionNote ? section("Definition", d.definitionNote ? el("p", { class: "note", text: d.definitionNote }) : null, source ? host : null) : null,
        d.properties.length ? section("Properties", el("dl", { class: "ob-props" }, d.properties.flatMap((p) => {
        const date = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(p.value) ? new Date(p.value) : null;
        return [el("dt", { text: p.label }), el("dd", { text: date ? localStamp(date) : p.value, title: date ? `${p.value} (UTC)` : null })];
      }))) : null));
    if (source) objectEditor(host, source, { readOnly: true }).then((ed) => { if (ed && O.detail === d && !O.form) O.editor = ed; });
  }

  /* ---------- run a procedure or function ---------- */
  function toggleRunForm() {
    const box = $("#ob-run-box");
    const open = box.classList.toggle("hidden") === false;
    $("#ob-run").setAttribute("aria-expanded", String(open));
    if (!open) return;
    if (!box.firstChild) buildRunForm(box, O.detail);
    box.parentElement.scrollTo(0, 0);
    (box.querySelector("input") || box.querySelector(".btn")).focus();
  }
  /** A routine's last arguments are kept per browser, by name: an id can change when it is recreated. */
  const runKey = (d) => `${d.type}:${d.schema || ""}.${d.name}${d.signature || ""}`;
  /** What is wrong with a typed argument for its type ("" when it looks fine: the database has the last word). */
  function argumentProblem(type, raw) {
    const t = type.replace(/^VARIADIC /, "").trim().toLowerCase();
    const v = raw.trim();
    if (/\[\]$/.test(t)) return "";
    // words that PostgreSQL takes, its dates outside the years 1 to 9999, and MySQL's 0000-00-00
    const pg = /postgres|cockroach/.test(S.meta.driver);
    if (pg && /^(numeric|decimal|real|float|double)/.test(t) && /^([-+]?infinity|nan)$/i.test(v)) return "";
    if (pg && /^(date|timestamp)/.test(t) && (/^([-+]?infinity|now|today|yesterday|tomorrow|epoch)$/i.test(v) || /^\d{4,7}-\d\d-\d\d.*(\bBC)$|^\d{5,7}-\d\d-\d\d/i.test(v))) return "";
    if (/mysql|mariadb/.test(S.meta.driver) && /^(date|timestamp)/.test(t) && /^\d{4}-(00-\d\d|\d\d-00)( \d\d:\d\d(:\d\d(\.\d+)?)?)?$/.test(v)) return "";
    if (/^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8)\b/.test(t)) return /^[-+]?\d+$/.test(v) ? "" : "Enter a whole number";
    if (/^(numeric|decimal|dec|real|float|float4|float8|double|money|smallmoney)\b/.test(t)) return /^[-+]?(\d+(?:\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(v) ? "" : `“${raw}” is not a number`;
    if (/^(boolean|bool)$/.test(t)) return /^(true|false|t|f|yes|no|y|n|on|off|1|0)$/i.test(v) ? "" : "Enter true or false";
    if (t === "bit" || t === "bit(1)") return /^(true|false|1|0)$/i.test(v) ? "" : "Enter 1 or 0";
    if (t === "date") return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? "" : "Enter a date as YYYY-MM-DD";
    if (/^(timestamp|datetime|datetime2|smalldatetime|datetimeoffset)\b/.test(t)) return /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?\s*(Z|[+-]\d{2}(:?\d{2})?)?$/i.test(v) ? "" : "Enter a date and time as YYYY-MM-DD HH:MM:SS";
    if (/^(json|jsonb)$/.test(t)) { try { JSON.parse(v); return ""; } catch (e) { return "Invalid JSON: " + e.message; } }
    if (/^(uuid|uniqueidentifier)$/.test(t)) return /^\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?$/i.test(v) ? "" : "Enter a UUID";
    return "";
  }
  function buildRunForm(box, d) {
    const saved = store.get("run-args", {})[runKey(d)];
    const remembered = Array.isArray(saved) && saved.length === d.parameters.length ? saved : null;
    const inputs = d.parameters.map((p, i) => {
      if (p.mode === "out") return null; // nothing to fill in
      const textual = /char|text|json|xml|^n?varchar|enum|set\(/i.test(p.type);
      const initial = p.optional === true ? "default" : "null";
      const name = p.name || "(unnamed)";
      const how = el("select", { class: "field", "aria-label": `${name}: value, NULL or default` },
        el("option", { value: "value", text: "Value" }), el("option", { value: "null", text: "NULL" }), p.optional ? el("option", { value: "default", text: "Default" }) : null);
      const input = el("input", { class: "field", type: "text", autocomplete: "off", spellcheck: "false", "aria-label": name, "data-param": p.name });
      const err = el("div", { class: "field-err ob-arg-err", "aria-live": "polite" });
      const x = { p, name, how, input, err, problem: "" };
      const sync = () => {
        input.placeholder = how.value === "null" ? "NULL" : how.value === "default" ? (p.default === null ? "its default" : `default: ${p.default}`) : "empty text";
        input.classList.toggle("unset", how.value !== "value");
        x.problem = how.value === "value" ? argumentProblem(p.type, input.value) : "";
        err.textContent = x.problem && input.value ? x.problem : "";
        input.setAttribute("aria-invalid", x.problem ? "true" : "false");
        updateRunButton();
      };
      how.value = initial;
      const memo = remembered?.[i];
      if (memo && ["value", "null", "default"].includes(memo.how) && (memo.how !== "default" || p.optional)) {
        how.value = memo.how;
        if (memo.how === "value") input.value = String(memo.value ?? "");
      }
      how.onchange = () => { if (how.value !== "value") input.value = ""; sync(); if (how.value === "value") input.focus(); };
      // an empty number or date is no value, but an empty text is one
      input.oninput = () => { how.value = input.value || textual ? "value" : initial; sync(); };
      // Enter goes on to the next field: running is a button press, as it may change data
      input.onkeydown = (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        const next = fields[fields.indexOf(x) + 1];
        (next ? next.input : btn).focus();
      };
      x.sync = sync;
      return x;
    });
    const fields = inputs.filter(Boolean);
    const result = el("div", { id: "ob-run-result", "aria-live": "polite" });
    const btn = el("button", { class: "btn primary", type: "button", id: "ob-run-go", onclick: () => run() }, ico("play"), "Run");
    const cancel = el("button", { class: "btn hidden", type: "button", id: "ob-run-cancel", onclick: () => stop() }, "Cancel");
    const rollback = d.canRollback ? el("input", { type: "checkbox", id: "ob-run-rollback" }) : null;
    const note = el("span", { class: "note", id: "ob-run-note" });
    let running = null;
    function updateRunButton() {
      btn.disabled = !!running || fields.some((f) => f.problem);
      const back = rollback?.checked;
      note.textContent = back ? "Runs in a transaction that is rolled back at the end." : d.changesData ? "Runs on your database. What it changes is kept." : "Runs on your database. It can't change data.";
    }
    if (rollback) rollback.onchange = updateRunButton;
    const args = () => inputs.map((x) => (!x || x.how.value === "null" ? { value: null } : x.how.value === "default" ? { useDefault: true } : { value: x.input.value }));
    const stop = async () => {
      if (!running) return;
      cancel.disabled = true;
      await call("db-object-run-cancel", { runId: running }).catch(() => undefined);
    };
    const run = async () => {
      if (running || btn.disabled) return;
      const back = !!rollback?.checked;
      if (d.changesData && !back && !confirm(`Run ${objectTitle(d)}? It may change data, and what it changes is kept.${d.canRollback ? " Tick “Roll back when done” to try it without keeping anything." : ""}`)) return;
      running = uid();
      updateRunButton();
      cancel.disabled = false;
      cancel.classList.remove("hidden");
      result.replaceChildren(el("p", { class: "note", text: "Running…" }));
      const list = args();
      const all = store.get("run-args", {});
      delete all[runKey(d)];
      store.set("run-args", Object.fromEntries([...Object.entries(all), [runKey(d), inputs.map((x) => (x ? { how: x.how.value, value: x.input.value } : null))]].slice(-100)));
      try {
        renderRunResult(result, await call("db-object-run", { type: d.type, id: d.id, args: list, rollback: back, runId: running }));
      } catch (e) {
        result.replaceChildren(el("div", { class: "ob-error", role: "alert" }, ico("err"), el("pre", { text: e.message })));
      } finally {
        running = null;
        cancel.classList.add("hidden");
        updateRunButton();
      }
    };
    box.runArgs = args;
    box.replaceChildren(el("section", { class: "ep-sec" },
      el("h3", {}, "Run"),
      fields.length ? el("div", { class: "ob-args" }, fields.flatMap((x) => [
        el("div", { class: "ob-arg-name" }, el("span", { class: "ep-col-name", text: x.name }), el("span", { class: "ep-type", text: x.p.type })), x.input, x.how, x.err])) : el("p", { class: "note", text: "It takes no arguments." }),
      el("div", { class: "ob-run-bar" }, btn, cancel,
        rollback ? el("label", { class: "ob-run-rollback" }, rollback, "Roll back when done") : null,
        note),
      result));
    fields.forEach((x) => x.sync());
    updateRunButton();
  }
  /** Insert call: with the values typed into the run form, once it has been opened. */
  async function insertCall(d) {
    const box = $("#ob-run-box");
    if (!box?.runArgs) return openSqlWith(d.callSql);
    try {
      const { sql } = await call("db-object-call", { type: d.type, id: d.id, args: box.runArgs() });
      openSqlWith(sql);
    } catch (e) {
      toast(e.message, true);
    }
  }
  function renderRunResult(box, r) {
    const table = (rows) => {
      const cols = [...new Set(rows.flatMap((x) => Object.keys(x)))];
      return el("div", { class: "ob-result" }, el("table", { class: "plain-grid" },
        el("thead", {}, el("tr", {}, cols.map((c) => el("th", { text: c || "(no name)" })))),
        el("tbody", {}, rows.map((row) => el("tr", {}, cols.map((c) => el("td", { title: clip(asText(row[c]), 400) }, format(null, row[c]))))))));
    };
    const count = (set, i) => r.truncated?.[i] ? `first ${plural(set.length, "row")} (more not shown)` : plural(set.length, "row");
    const summary = [r.rolledBack ? "Done, then rolled back" : "Done", r.sets.length === 1 ? count(r.sets[0], 0) : null, r.affected ? `${plural(r.affected, "row")} ${r.rolledBack ? "changed" : "affected"}` : null, `${r.durationMs} ms`];
    box.replaceChildren(
      el("p", { class: "note", id: "ob-run-status", text: summary.filter(Boolean).join(" · ") }),
      ...(r.messages?.length ? [el("pre", { class: "ob-messages", id: "ob-run-messages", text: r.messages.join("\n") })] : []),
      ...(r.out.length ? [el("dl", { class: "ob-props" }, r.out.flatMap((o) => [el("dt", { text: o.name }), el("dd", {}, format(null, o.value))]))] : []),
      ...r.sets.flatMap((set, i) => [
        r.sets.length > 1 ? el("p", { class: "note", text: `Result ${i + 1} · ${count(set, i)}` }) : null,
        set.length ? table(set) : null,
      ]).filter(Boolean));
  }

  /* ---------- create & edit ---------- */
  const IDENT = '(?:"(?:[^"]|"")+"|\\[(?:[^\\]]|\\]\\])+\\]|`(?:[^`]|``)+`|[\\w$]+)';
  const unquote = (s) => (/^"/.test(s) ? s.slice(1, -1).replace(/""/g, '"') : /^`/.test(s) ? s.slice(1, -1).replace(/``/g, "`") : /^\[/.test(s) ? s.slice(1, -1).replace(/\]\]/g, "]") : s);
  /** Words that SQLite, PostgreSQL, MySQL, MariaDB or SQL Server doesn't take as the bare name of a table or column. */
  const SQL_WORDS = new Set((
    "accessible add all alter analyse analyze and any array as asc asensitive asymmetric authorization autoincrement backup before begin between bigint " +
    "binary blob both break browse bulk by call cascade case cast change char character check checkpoint close clustered coalesce collate collation column " +
    "commit compute concurrently condition constraint contains containstable continue convert create cross cube cume_dist current current_catalog " +
    "current_date current_role current_schema current_time current_timestamp current_user cursor database databases day_hour day_microsecond day_minute " +
    "day_second dbcc deallocate dec decimal declare default deferrable delayed delete delete_domain_id dense_rank deny desc describe deterministic distinct " +
    "distinctrow distributed div do do_domain_ids double drop dual each else elseif empty enclosed end errlvl escape escaped except exec execute exists " +
    "exit explain external false family fetch file fillfactor first_value float float4 float8 for force foreign freetext freetexttable freeze from full fulltext " +
    "function generated get goto grant group grouping groups having high_priority holdlock hour_microsecond hour_minute hour_second identity " +
    "identity_insert identitycol if ignore ignore_domain_ids ilike in index infile initially inner inout insensitive insert int int1 int2 int3 int4 int8 " +
    "integer intersect interval into io_after_gtids io_before_gtids is isnull iterate join json_table key keys kill lag last_value lateral lead leading " +
    "leave left library like limit linear lineno lines load localtime localtimestamp lock long longblob longtext loop low_priority master_bind master_ssl_verify_server_cert match maxvalue mediumblob " +
    "mediumint mediumtext merge middleint minute_microsecond minute_second mod modifies national natural no_write_to_binlog nocheck nonclustered none not " +
    "nothing notnull nth_value ntile null nullif numeric of off offset offsets on only open opendatasource openquery openrowset openxml optimize " +
    "optimizer_costs option optionally or order out outer outfile over overlaps page_checksum partition percent percent_rank pivot placing plan precision " +
    "primary print proc procedure public purge qualify raise raiserror range rank read read_write reads readtext real reconfigure recursive ref_system_id " +
    "references regexp release rename repeat replace replication require resignal restore restrict return returning revert revoke right rlike rollback row " +
    "row_number rowcount rowguidcol rows rule save schema schemas second_microsecond select semantickeyphrasetable semanticsimilaritydetailstable " +
    "semanticsimilaritytable sensitive separator session_user set setuser show shutdown signal similar smallint some spatial specific sql sql_big_result " +
    "sql_calc_found_rows sql_small_result sqlexception sqlstate sqlwarning ssl starting statistics stats_auto_recalc stats_persistent stats_sample_pages " +
    "stored straight_join symmetric system system_user table tablesample terminated textsize then tinyblob tinyint tinytext to top trailing tran " +
    "transaction trigger true truncate try_convert tsequal undo union unique unlock unpivot unsigned update updatetext usage use user using utc_date " +
    "utc_time utc_timestamp values varbinary varchar varcharacter variadic varying verbose view virtual waitfor when where while window with write " +
    "writetext xor year_month zerofill"
  ).split(" "));
  function quoteIdent(s, always = false) {
    const driver = S.meta.driver;
    // Oracle reads a bare name in capitals, and TypeORM creates them as the entity spells them
    if (!always && driver !== "oracle" && !SQL_WORDS.has(s.toLowerCase()) && (/postgres|cockroach/.test(driver) ? /^[a-z_][a-z0-9_]*$/ : /^[A-Za-z_]\w*$/).test(s)) return s;
    if (/mysql|mariadb/.test(driver)) return "`" + s.replace(/`/g, "``") + "`";
    if (driver === "mssql") return `[${s.replace(/\]/g, "]]")}]`;
    return `"${s.replace(/"/g, '""')}"`;
  }
  /** Where a CREATE statement names its object (and a trigger its table), so the form's fields can read and change it. */
  function statementNames(type, sql) {
    const kind = { "materialized-view": "MATERIALIZED\\s+VIEW", procedure: "PROC(?:EDURE)?", type: "(?:TYPE|DOMAIN)", function: "(?:FUNCTION|AGGREGATE)" }[type] || type;
    const head = new RegExp(`^(?:\\s|--[^\\n]*\\n|/\\*[\\s\\S]*?\\*/)*CREATE\\b[^;(]*?\\b${kind}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:(${IDENT})\\s*\\.\\s*)?(${IDENT})`, "di").exec(sql);
    if (!head) return {};
    const part = (m, i, offset = 0) => m[i] === undefined ? null : { text: unquote(m[i]), from: m.indices[i][0] + offset, to: m.indices[i][1] + offset };
    const names = { schema: part(head, 1), name: part(head, 2) };
    if (type === "trigger") {
      const after = head[0].length;
      const on = new RegExp(`\\bON\\s+((?:${IDENT}\\s*\\.\\s*)?(${IDENT}))`, "di").exec(sql.slice(after));
      if (on) names.table = { ...part(on, 1, after), text: unquote(on[2]) };
    }
    return names;
  }

  function newObject(type) {
    if (!confirmLeaveObject()) return;
    openObjectForm({ mode: "create", type, initial: O.list.templates[type] });
  }
  function editObject() {
    const d = O.detail;
    openObjectForm({ mode: "edit", type: d.type, initial: d.edit.sql, object: d });
  }
  function openNewObjectMenu() {
    const types = O.list.types.filter((t) => O.list.templates[t]);
    $("#menu").replaceChildren(el("div", { class: "m-items", role: "menu" },
      el("div", { class: "m-group", text: "Create" }),
      types.map((t) => el("button", { class: "m-item", role: "menuitem", "data-type": t, onclick: () => { closeFloating(); newObject(t); } }, ico("plus"), el("span", { text: OBJECT_TYPES[t][0] })))));
    floatingOnClose = null;
    $("#ob-new").setAttribute("aria-expanded", "true");
    place($("#menu"), $("#ob-new"), { width: 240 });
    $("#menu .m-item")?.focus();
  }

  async function openObjectForm(form) {
    closeObjectEditor();
    closeFloating();
    O.form = form;
    const create = form.mode === "create";
    const label = OBJECT_TYPES[form.type][0];
    const box = $("#ob-detail");
    const host = el("div", { class: "ob-code edit", id: "ob-code" });
    const error = el("div", { class: "ob-error hidden", id: "ob-error", role: "alert" });
    const fields = create ? el("div", { class: "ob-fields" }) : null;
    const saveBtn = el("button", { class: "btn primary", type: "button", id: "ob-save", title: "Ctrl/Cmd + Enter", onclick: () => saveObject(error, saveBtn) }, create ? `Create ${label.toLowerCase()}` : "Save changes");
    const note = create ? "The fields and the statement stay in step: change either one." : form.object.edit.note;
    $(".ob-body").classList.add("has-detail");
    renderObjects();
    box.replaceChildren(
      el("header", { class: "ob-head" },
        el("div", { class: "ob-title" }, el("h2", { text: create ? `New ${label.toLowerCase()}` : `Edit ${objectTitle(form.object)}` }), note ? el("div", { class: "note", text: note }) : null),
        el("div", { class: "ob-actions" }, el("button", { class: "btn", type: "button", id: "ob-cancel", onclick: cancelObjectForm }, "Cancel"), saveBtn)),
      el("div", { class: "ob-form" }, fields, error, host));
    saveBtn.disabled = true;
    const syncFields = fields ? buildObjectFields(fields, form.type) : () => undefined;
    const ed = await objectEditor(host, form.text ?? form.initial, { onRun: () => saveObject(error, saveBtn), onChange: () => syncFields() });
    if (!ed) return;
    if (O.form !== form) { ed.view?.destroy(); return; }
    O.editor = ed;
    saveBtn.disabled = false;
    syncFields();
    if (create) { const name = $("#ob-f-name"); name.focus(); name.select(); } else ed.focus();
  }
  /** Schema, name and (for triggers) table inputs that edit the statement. Returns a function that reads them back from it. */
  function buildObjectFields(box, type) {
    const template = statementNames(type, O.list.templates[type]);
    const inputs = {};
    const set = (key, text) => {
      const at = O.editor && statementNames(type, O.editor.getValue())[key];
      if (at) O.editor.replace(at.from, at.to, text);
    };
    const field = (key, label, input) => {
      inputs[key] = input;
      box.append(el("label", { class: "ob-field" }, el("span", { text: label }), input));
    };
    if (template.schema) {
      const known = [...new Set([...S.meta.tables.map(schemaOf), ...O.list.objects.map((o) => o.schema)].filter(Boolean))].sort();
      field("schema", "Schema", el("input", { class: "field", id: "ob-f-schema", list: "ob-schemas", autocomplete: "off", spellcheck: "false", oninput: (e) => e.target.value && set("schema", quoteIdent(e.target.value)) }));
      box.append(el("datalist", { id: "ob-schemas" }, known.map((s) => el("option", { value: s }))));
    }
    field("name", "Name", el("input", { class: "field", id: "ob-f-name", autocomplete: "off", spellcheck: "false", maxlength: "128", oninput: (e) => e.target.value && set("name", quoteIdent(e.target.value)) }));
    if (type === "trigger") {
      const tables = S.meta.tables.filter((t) => t.kind !== "view").sort((a, b) => a.tableName.localeCompare(b.tableName));
      const select = el("select", { class: "field", id: "ob-f-table", onchange: () => {
        const t = S.tables.get(select.value);
        if (t) set("table", (/postgres|mssql/.test(S.meta.driver) ? quoteIdent(schemaOf(t), true) + "." : "") + quoteIdent(t.tableName, true));
      } }, el("option", { value: "", text: "Choose a table…" }), tables.map((t) => el("option", { value: t.id, text: t.tableName })));
      field("table", "Table", select);
    }
    return () => {
      const names = statementNames(type, O.editor ? O.editor.getValue() : O.list.templates[type]);
      for (const [key, input] of Object.entries(inputs)) {
        if (input === document.activeElement) continue; // don't rewrite what is being typed
        const text = names[key]?.text || "";
        input.value = key === "table" ? (S.meta.tables.find((t) => t.tableName === text) || {}).id || "" : text;
        input.disabled = !names[key];
      }
    };
  }
  function cancelObjectForm() {
    if (!confirmLeaveObject()) return;
    openObject(S.object);
    renderObjects();
  }
  async function saveObject(error, btn) {
    const form = O.form;
    if (!form || !O.editor || btn.disabled) return;
    const sql = O.editor.getValue();
    const label = OBJECT_TYPES[form.type][0];
    btn.disabled = true;
    error.classList.add("hidden");
    try {
      await call("db-object-save", form.mode === "create" ? { type: form.type, sql } : { type: form.type, id: form.object.id, sql, base: form.initial });
    } catch (e) {
      if (O.form !== form) return toast(e.message, true);
      btn.disabled = false;
      error.replaceChildren(ico("err"), el("pre", { text: e.message }));
      error.classList.remove("hidden");
      return;
    }
    toast(form.mode === "create" ? `${label} created` : "Changes saved");
    if (O.form !== form) return;
    // the id can be new (dropped and created again), so find the object by name
    const before = new Set((O.list?.objects || []).map(objectKey));
    const names = statementNames(form.type, sql);
    const name = names.name?.text || form.object?.name;
    await loadObjects();
    if (O.form !== form) return;
    const same = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
    const candidates = (O.list?.objects || []).filter((o) => o.type === form.type && same(o.name, name) && (!names.schema || same(o.schema, names.schema.text)));
    const saved = candidates.find((o) => form.object && objectKey(o) === objectKey(form.object)) || candidates.find((o) => !before.has(objectKey(o))) || candidates[0];
    S.object = saved ? objectKey(saved) : null;
    const typed = O.editor?.getValue() ?? sql;
    O.form = null;
    writeHash();
    await openObject(S.object);
    renderObjects();
    const d = O.detail;
    if (typed !== sql && !O.form && d?.edit && S.object && objectKey(d) === S.object) {
      toast("What you typed while it was saving is not saved yet");
      openObjectForm({ mode: "edit", type: d.type, initial: d.edit.sql, text: typed, object: d });
    }
  }

  /* ---------- drop ---------- */
  function openDropObject() {
    const d = O.detail;
    const pop = $("#popover");
    closeFloating();
    const sql = el("pre", { class: "ddl" });
    const cascade = el("input", { type: "checkbox", id: "ob-cascade" });
    const error = el("div", { class: "field-err", role: "alert" });
    const show = () => { sql.textContent = d.dropSql + (cascade.checked ? " CASCADE" : "") + ";"; };
    cascade.onchange = show;
    show();
    const entity = d.type === "view" || d.type === "materialized-view" ? entityOf(d) : null;
    const btn = el("button", { type: "button", class: "btn danger", id: "ob-drop-ok" }, `Drop ${OBJECT_TYPES[d.type][0].toLowerCase()}`);
    btn.onclick = async () => {
      btn.disabled = true;
      error.textContent = "";
      try {
        await call("db-object-drop", { type: d.type, id: d.id, cascade: cascade.checked || undefined });
      } catch (e) {
        btn.disabled = false;
        error.textContent = e.message;
        return;
      }
      closeFloating();
      toast(`Dropped ${d.name}`);
      if (O.detail === d && !O.form) {
        S.object = null;
        writeHash();
        openObject(null);
      }
      loadObjects();
    };
    pop.replaceChildren(
      el("div", { class: "pv-body" },
        el("div", { class: "imp-head", text: `Drop ${d.name}?` }),
        el("div", { class: "note", text: "This can't be undone. Studio runs:" }),
        sql,
        entity ? el("div", { class: "field-err", text: `The entity ${entity.id} reads this view and will stop working.` }) : null,
        d.canCascade ? el("label", { class: "check" }, cascade, " Also drop everything that depends on it") : null,
        error),
      el("div", { class: "pv-foot" }, el("button", { type: "button", class: "btn", onclick: () => { closeFloating(); $("#ob-drop")?.focus(); } }, "Cancel"), btn));
    floatingOnClose = null;
    place(pop, $("#ob-drop"), { width: 380 });
    pop.querySelector(".pv-foot .btn").focus();
  }
  function wireObjects() {
    $("#ob-search").addEventListener("input", debounce(() => O.list && renderObjects(), 120));
    $("#ob-schema").onclick = openObjectSchemaMenu;
    pickerKeys($("#ob-schema"), openObjectSchemaMenu);
    $("#ob-new").onclick = openNewObjectMenu;
    $("#ob-refresh").onclick = () => { if (O.form) loadObjects(); else enterObjects(); };
    $("#ob-list").addEventListener("keydown", (e) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      const items = [...$("#ob-list").querySelectorAll(".ob-item")];
      const at = items.indexOf(document.activeElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : step && at >= 0 ? at + step : -1;
      if (!items[next] || at < 0) return;
      e.preventDefault();
      items[next].focus();
    });
  }

  /* ================================================================ */
  /* QUERIES (insights)                                               */
  /* ================================================================ */
  let insightsTimer = null;
  function stopInsightsPolling() { clearInterval(insightsTimer); insightsTimer = null; }
  function enterInsights() {
    loadInsights();
    stopInsightsPolling();
    if ($("#q-live").checked) insightsTimer = setInterval(() => { if (!document.hidden) loadInsights(); }, 2000);
  }
  async function loadInsights(reset = false) {
    try {
      renderInsights(await call("insights", { includeStudio: $("#q-studio").checked, reset, limit: 300, sort: insightsSort() }));
    } catch (e) {
      stopInsightsPolling();
      $("#q-grid").replaceChildren();
      $("#q-empty").classList.remove("hidden");
      $("#q-empty").textContent = e.message;
    }
  }
  /** The columns of the Queries table that sort (largest first, on the server, so the top 300 are the right ones). */
  const INSIGHT_COLUMNS = [
    ["calls", "count", "Number of calls"],
    ["total ms", "total", "Time spent in all calls"],
    ["avg ms", "avg", "Average time per call"],
    ["p50 ms", null, "Median time of the last 256 calls"],
    ["p95 ms", "p95", "95th percentile time of the last 256 calls: 1 call in 20 is slower"],
    ["max ms", "max", "Slowest call"],
    ["rows", "rows", "Rows returned by all calls"],
  ];
  const insightsSort = () => store.get("insights-sort", "total");
  let shownInsights = [];
  function sortInsightsBy(key) {
    store.set("insights-sort", key);
    loadInsights();
  }
  function exportInsights() {
    if (!shownInsights.length) return;
    const cols = ["query", "source", "tables", "calls", "total_ms", "avg_ms", "p50_ms", "p95_ms", "min_ms", "max_ms", "rows", "errors", "last_error", "last_seen"];
    const rows = shownInsights.map((q) => ({
      query: q.query, source: q.source, tables: q.tables.join(" "), calls: q.count, total_ms: q.duration, avg_ms: Math.round((q.duration / q.count) * 100) / 100,
      p50_ms: q.p50DurationMs, p95_ms: q.p95DurationMs, min_ms: q.minDurationMs, max_ms: q.maxDurationMs, rows: q.rowsReturned, errors: q.errors, last_error: q.lastError, last_seen: new Date(q.lastSeen).toISOString(),
    }));
    download("queries.csv", toCsv(cols, rows, true), "text/csv");
  }
  function renderInsights(snap) {
    const filter = $("#q-filter").value.trim().toLowerCase();
    const errorsOnly = $("#q-errors").checked;
    const qs = snap.queries.filter((q) => (!filter || q.query.toLowerCase().includes(filter) || q.tables.some((t) => t.toLowerCase().includes(filter))) && (!errorsOnly || q.errors > 0));
    shownInsights = qs;
    $("#q-export").disabled = !qs.length;
    const sort = insightsSort();
    const th = (label, key, title, cls = "") => key
      ? el("th", { class: (cls + " sortable" + (sort === key ? " sorted" : "")).trim(), "aria-sort": sort === key ? "descending" : "none", title: `${title}. Click to sort by it, largest first` },
        el("button", { type: "button", class: "th-sort", "data-sort": key, onclick: () => sortInsightsBy(key) }, label, sort === key ? ico("chevron", "th-ico") : null))
      : el("th", { class: cls, title, text: label });
    const maxTotal = Math.max(1, ...qs.map((q) => q.duration));
    // say which queries the count covers: Studio's own are left out of the list unless the box is ticked
    const studio = snap.studioQueries ?? 0, app = snap.totalQueries - studio;
    const since = new Date(snap.since).toLocaleTimeString();
    const n = (k, what) => `${k.toLocaleString()} ${what}${k === 1 ? "y" : "ies"}`;
    $("#q-summary").textContent = $("#q-studio").checked
      ? `${n(snap.totalQueries, "quer")} since ${since} (${studio.toLocaleString()} by Studio)`
      : `${n(app, "app quer")} since ${since}${studio ? ` · ${studio.toLocaleString()} by Studio, hidden` : ""}`;
    const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`; };
    $("#q-grid").replaceChildren(
      el("thead", {}, el("tr", {}, el("th", { text: "query" }), el("th", { text: "tables" }), ...INSIGHT_COLUMNS.map(([h, key, title]) => th(h, key, title, "num")), th("last seen", "lastSeen", "When it last ran"))),
      el("tbody", {}, qs.map((q) => {
        const avg = q.duration / q.count;
        return el("tr", { class: avg > 100 ? "slow" : "", title: S.caps.sqlEditor ? "Open in the SQL view" : "", onclick: () => { if (S.caps.sqlEditor) openSqlWith(q.query.replace(/\(\?…\)/g, "(?)")); } },
          el("td", { class: "q" }, q.source === "studio" ? el("span", { class: "src", text: "studio" }) : null, q.source === "studio" ? " " : null, q.query,
            q.errors ? el("div", { class: "err", text: `${plural(q.errors, "error")}: ${q.lastError}` }) : null,
            el("div", { class: "bar", style: { width: Math.max(2, (q.duration / maxTotal) * 100) + "%" } })),
          el("td", { text: q.tables.join(", ") }),
          el("td", { class: "num", text: q.count.toLocaleString() }),
          el("td", { class: "num", text: q.duration.toFixed(1) }),
          el("td", { class: "num avg", text: avg.toFixed(2) }),
          el("td", { class: "num", text: q.p50DurationMs.toFixed(1) }),
          el("td", { class: "num p95", text: q.p95DurationMs.toFixed(1) }),
          el("td", { class: "num", text: q.maxDurationMs.toFixed(1) }),
          el("td", { class: "num", text: q.rowsReturned.toLocaleString() }),
          el("td", { class: "muted", text: ago(q.lastSeen) }));
      })));
    $("#q-empty").classList.toggle("hidden", qs.length > 0);
    $("#q-empty").textContent = snap.queries.length ? (errorsOnly && !filter ? "No query has failed." : "No queries match the filter.") : "No queries recorded yet. Queries your app runs through this DataSource appear here when Studio is embedded with createStudioHandler; tick “Include Studio's own queries” to see Studio's.";
  }

  /* ================================================================ */
  /* wiring                                                           */
  /* ================================================================ */
  function wire() {
    // While a word is being composed (Japanese, Chinese, Korean…), Enter, Escape, Tab and the arrows are the input method's:
    // they confirm the word or choose another. Safari says so by the key code only. The SQL editor sees to it itself.
    window.addEventListener("keydown", (e) => {
      if ((e.isComposing || e.keyCode === 229) && !e.target.closest?.(".cm-editor")) e.stopImmediatePropagation();
    }, true);
    document.querySelectorAll(".sidebar-toggle").forEach((b) => (b.onclick = toggleSidebar));
    $("#scrim").onclick = closeDrawer;
    $("#side-close").onclick = closeDrawer;
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Escape closes an open menu or popover first, and gives focus back to the button that opened it
      if (floatingAnchor) {
        const back = floatingAnchor.anchor;
        if (floatingOnClose) floatingOnClose();
        closeFloating();
        if (back && back.isConnected && back.focus) back.focus();
        return;
      }
      if ($("#app").classList.contains("drawer-open")) closeDrawer();
    });
    if (store.get("dense", false)) $("#app").classList.add("dense");
    wireSidebarResize();
    wireRowPanel();
    wireGrid();
    $("#more-btn").onclick = openMoreMenu;
    document.addEventListener("keydown", onPaletteKey, true);
    const themeBtn = $("#theme-btn");
    const showTheme = () => {
      const dark = StudioTheme.current() === "dark";
      themeBtn.title = dark ? "Switch to light theme" : "Switch to dark theme";
      themeBtn.setAttribute("aria-label", themeBtn.title);
      themeBtn.firstElementChild.className = "ico ico-" + (dark ? "sun" : "moon");
    };
    themeBtn.onclick = () => StudioTheme.toggle();
    window.addEventListener("themechange", showTheme);
    showTheme();
    $("#schema").onclick = openSchemaMenu;
    pickerKeys($("#schema"), openSchemaMenu);
    $("#tables-search-btn").onclick = () => { const w = $("#tables-search-wrap"); w.classList.toggle("hidden"); if (!w.classList.contains("hidden")) $("#tables-search").focus(); else { $("#tables-search").value = ""; renderSidebar(); } };
    $("#tables-search").addEventListener("input", renderSidebar);
    $("#tables").addEventListener("contextmenu", (e) => {
      const a = e.target.closest("a[data-id]");
      const t = a && S.meta.tables.find((x) => x.id === a.dataset.id);
      if (!t) return; // (the menu has "Open in new tab"; the context-menu key and Shift+F10 open it too)
      e.preventDefault();
      openTableMenu(t, a);
    });
    $("#tables-search").addEventListener("keydown", (e) => {
      if (e.key === "Escape") { $("#tables-search").value = ""; $("#tables-search-wrap").classList.add("hidden"); renderSidebar(); $("#tables-search-btn").focus(); }
      // Enter opens the first match; ArrowDown goes into the list
      else if (e.key === "Enter") { e.preventDefault(); $("#tables a")?.click(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); $("#tables a")?.focus(); }
    });
    // arrow keys, Home and End move through the table list; ArrowUp from the top goes back to the search box
    $("#tables").addEventListener("keydown", (e) => {
      const links = [...$("#tables").querySelectorAll("a")];
      const i = links.indexOf(document.activeElement);
      if (i < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
      let to = null;
      if (e.key === "ArrowDown") to = links[Math.min(links.length - 1, i + 1)];
      else if (e.key === "ArrowUp") to = i === 0 && !$("#tables-search-wrap").classList.contains("hidden") ? $("#tables-search") : links[Math.max(0, i - 1)];
      else if (e.key === "Home") to = links[0];
      else if (e.key === "End") to = links[links.length - 1];
      else return;
      e.preventDefault();
      to.focus();
    });
    $("#tables-refresh").onclick = async () => { fkLabels.clear(); await bootMeta(); renderSchemas(); renderSidebar(); toast("Tables refreshed"); };

    $("#search-btn").onclick = () => { $("#search-field").classList.remove("hidden"); $("#search-btn").classList.add("hidden"); $("#search").focus(); };
    // Ctrl/Cmd+F (or /) in the table view searches the table: the browser's own find only sees the
    // rows that are drawn. A second Ctrl/Cmd+F, from the search box, is the browser's find again.
    document.addEventListener("keydown", (e) => {
      if (S.view !== "table" || !T() || e.defaultPrevented || e.altKey || e.shiftKey) return;
      const t = e.target instanceof Element ? e.target : null;
      const typing = !!t && !!t.closest("input, textarea, select, [contenteditable], .cm-editor, dialog");
      const mod = e.ctrlKey || e.metaKey;
      const find = mod && letter(e) === "f" && !typing;
      const slash = !mod && e.key === "/" && !typing && t !== $("#grid-wrap") && !floatingAnchor;
      if (!find && !slash) return;
      e.preventDefault();
      if (floatingAnchor) closeFloating();
      $("#search-btn").onclick();
      $("#search").select();
    });
    const runSearch = debounce(() => {
      if (!T()) return;
      if (saving) return runSearch(); // in a moment
      if (!confirmDiscard()) return syncSearchUi(); // the rows shown are those of the search before
      S.search = $("#search").value; S.page = 0; resetPending(); writeHash(); load();
    }, 300);
    $("#search").addEventListener("input", runSearch);
    const clearSearch = () => { if (S.search && !confirmDiscard()) return syncSearchUi(); $("#search").value = ""; if (S.search) { S.search = ""; S.page = 0; resetPending(); writeHash(); load(); } syncSearchUi(); };
    $("#search-clear").onclick = clearSearch;
    $("#search").addEventListener("keydown", (e) => { if (e.key === "Escape") clearSearch(); });
    $("#filter-btn").onclick = openFilterMenu;
    $("#insert-btn").onclick = insertRow;
    $("#insert-more").onclick = openInsertMenu;
    $("#copy-btn").onclick = openCopyMenu;
    $("#save-btn").onclick = save;
    $("#discard-btn").onclick = () => { if (waitForSave()) return; resetPending(); render(); };
    $("#review-btn").onclick = openReview;
    $("#delete-btn").onclick = deleteSelected;
    $("#duplicate-btn").onclick = duplicateSelected;
    $("#bulk-edit-btn").onclick = bulkEdit;
    $("#compare-btn").onclick = () => openCompare();
    $("#fit-btn").onclick = () => fitColumns();
    $("#views-btn").onclick = () => T() && openViewsMenu();
    $("#columns-btn").onclick = () => T() && openColumnsMenu();
    $("#export-btn").onclick = () => T() && openExportMenu();
    $("#sel-stats").onclick = () => copyText($("#sel-stats").textContent).then(() => toast("Copied the selection summary"), () => toast("Clipboard is not available here", true));
    $("#import-btn").onclick = () => T() && pickImportFile();
    $("#import-file").addEventListener("change", onImportFile);
    $("#refresh-btn").onclick = () => T() && confirmDiscard() && (resetPending(), load());
    $("#auto-refresh-btn").onclick = openAutoRefreshMenu;

    const goPage = (p) => { if (!confirmDiscard()) return; const pages = S.counting ? Infinity : Math.max(1, Math.ceil(S.total / S.size)); S.page = Math.min(pages - 1, Math.max(0, p)); resetPending(); writeHash(); load({ keepCount: true }); };
    $("#pg-first").onclick = () => goPage(0);
    $("#pg-prev").onclick = () => goPage(S.page - 1);
    $("#pg-next").onclick = () => goPage(S.page + 1);
    $("#pg-last").onclick = () => goPage(Math.ceil(S.total / S.size) - 1);
    $("#pg-input").addEventListener("keydown", (e) => { if (e.key === "Enter") goPage(Number(e.target.value) - 1 || 0); });
    $("#pg-input").addEventListener("blur", (e) => (e.target.value = String(S.page + 1)));
    $("#pg-size").onclick = openPageSizeMenu;
    pickerKeys($("#pg-size"), openPageSizeMenu);
    $("#infinite").onchange = (e) => { if (!confirmDiscard()) { e.target.checked = S.infinite; return; } S.infinite = e.target.checked; store.set("infinite", S.infinite); S.page = 0; resetPending(); writeHash(); load({ keepCount: true }); };
    $("#grid-wrap").addEventListener("scroll", followAnchor, { passive: true });

    $("#sql-run").onclick = runSql;
    $("#sql-explain").onclick = () => explainSql(false);
    $("#sql-analyze").onclick = () => explainSql(true);
    $("#sql-format").onclick = formatSqlEditor;
    $("#sql-export").onclick = openSqlExportMenu;
    $("#sql-chart-btn").onclick = () => { sqlChartOn = !sqlChartOn; syncSqlChart(); };
    // the chart is drawn to the panel's size: redraw when that changes
    new ResizeObserver(debounce(() => { if (sqlChartOn && !$("#sql-chart").classList.contains("hidden")) renderSqlChart(); }, 150)).observe($(".sql-grid-wrap"));
    $("#sql-history").onclick = openHistoryMenu;
    wireSqlFiles();

    $("#console-clear").onclick = () => { S.log = []; renderConsole(); };
    wireConsole();
    $("#q-reset").onclick = () => loadInsights(true);
    $("#q-studio").onchange = () => loadInsights();
    $("#q-errors").onchange = () => loadInsights();
    $("#q-export").onclick = exportInsights;
    $("#q-live").onchange = () => enterInsights();
    $("#q-filter").addEventListener("input", debounce(() => loadInsights(), 150));
    wireVisualizer();
    wireObjects();

    document.addEventListener("keydown", onGridKey);
    document.addEventListener("keydown", onHelpKey);
    document.addEventListener("copy", onCopy);
    document.addEventListener("paste", onPaste);
    window.addEventListener("resize", debounce(() => { closeFloating(); if (S.view === "visualizer") drawLines(); if (S.view === "table" && T()) layoutColumns(); }, 100));
    window.addEventListener("hashchange", () => {
      const before = S.table;
      if (!leaveObjects() || !confirmDiscard()) return writeHash(true);
      readHash();
      if (S.table !== before) $("#grid-wrap").scrollTo(0, 0);
      if (!S.table || !T()) S.table = firstTable();
      resetPending();
      pillsFromFilter();
      syncSearchUi();
      renderSchemas();
      showView();
      writeHash();
    });
    window.addEventListener("beforeunload", (e) => { if (hasPending() || objectFormDirty()) { e.preventDefault(); e.returnValue = ""; } });
  }
  function firstTable() {
    const inSchema = S.meta.tables.filter((t) => !S.schema || schemaOf(t) === S.schema).sort((a, b) => a.tableName.localeCompare(b.tableName));
    return (inSchema.find((t) => t.kind === "entity") || inSchema[0] || S.meta.tables[0] || {}).id || null;
  }
  async function bootMeta() {
    S.meta = await call("introspect");
    S.caps = S.meta.capabilities || {};
    // a boolean[] isn't true or false, and a timestamptz[] isn't a date: such a list is shown and edited as [a, b]
    for (const t of S.meta.tables) {
      // nor is one that its transformer shows as yes or 31/01/2024
      for (const c of t.columns) if ((c.isArray && ["boolean", "enum", "datetime", "time"].includes(c.group)) || c.shownAsText) { c.itemGroup = c.group; c.group = "raw"; }
    }
    S.tables = new Map(S.meta.tables.map((t) => [t.id, t]));
  }
  async function boot() {
    if (store.get("collapsed", false)) $("#app").classList.add("collapsed");
    wire();
    try {
      await bootMeta();
      loadTableSettings();
    } catch (e) {
      toast(`Could not load the schema: ${e.message}`, true);
      return;
    }
    syncConn();
    $("#q-reset").classList.toggle("hidden", !!S.meta.readOnly);
    $("#drift-btn").classList.toggle("hidden", S.caps.schemaDiff === false);
    $("#sql-explain").classList.toggle("hidden", !S.caps.sqlExplain);
    $("#sql-analyze").classList.toggle("hidden", !S.caps.sqlExplainAnalyze);
    if (isMongo()) {
      $("#sql-empty").replaceChildren("Run a command to see its results here. ", el("kbd", {}, "Ctrl/Cmd"), " + ", el("kbd", {}, "Enter"), " runs it.");
      $("#sql-run").replaceChildren(ico("play"), " Run");
      $("#sql-format").classList.add("hidden"); // shell commands, not SQL
    }
    readHash();
    if (!S.table && !location.hash.includes("table=")) {
      // a link without a table reopens the last one, if it still exists (and is in the linked schema)
      const last = S.tables.get(connGet("last-table", ""));
      if (last && (!S.schema || schemaOf(last) === S.schema)) {
        S.table = last.id;
        S.schema = schemaOf(last);
      }
    }
    renderSchemas();
    if (!S.table) S.table = firstTable();
    pillsFromFilter();
    syncSearchUi();
    writeHash();
    const shown = showView();
    loadRowSizes();
    // Surface schema drift on the Visualizer button without opening it. After the rows: for hundreds of entities
    // TypeORM compares for seconds, in which this process answers nothing else.
    shown.catch(() => undefined).then(() => { if (S.view !== "visualizer" && S.caps.schemaDiff !== false) return loadDrift(false); }).catch(() => undefined);
  }

  boot();
})();
