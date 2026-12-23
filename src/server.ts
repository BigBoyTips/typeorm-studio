import { databaseMessage } from "./database-error";
import { canDrop, canStop, reader } from "./stop";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import * as zlib from "zlib";
import type { DataSource } from "typeorm";
import { inTurn } from "./turns";
import { inZone } from "./zone";
import { jsonReplacer, MAX_PAGE_SIZE, StudioError, TypeormStudioAdapter } from "./adapter";
import { Budget } from "./raw-result";
import { checkRequest } from "./check-request";
import { CapturedQuery, INSIGHT_SORTS, QueryInsights, studioContext } from "./insights";
import { MongoStudioAdapter } from "./mongo";
import { callDbObject, describeDbObject, dropDbObject, listDbObjects, runDbObject, saveDbObject, supportsDbObjects } from "./objects";
import { migrationStatus, schemaDiff } from "./schema";
import type { ColumnFilter, ExportResult, FilterGroup, QueryDetails, SentRow, SortOrderItem, StudioRequest, StudioResponse } from "./types";

const UI_DIR = path.resolve(__dirname, "..", "ui");
const MAX_BODY = 10 * 1024 * 1024;
/** How much of an oversized body is read and dropped before the connection is cut. */
const MAX_DRAIN = 10 * MAX_BODY;
/** API replies at least this big are gzipped for clients that accept it. */
const API_GZIP_MIN = 16 * 1024;
const gzip = (s: string) => new Promise<Buffer>((resolve, reject) => zlib.gzip(s, (e, b) => (e ? reject(e) : resolve(b))));
const acceptsGzip = (req: http.IncomingMessage) => /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/** JSON-safe encoding for driver values (bigint, Buffer, Date). */
const replacer = jsonReplacer;

export interface StudioHandlerOptions {
  /** Disable writes and raw SQL. */
  readOnly?: boolean;
  /** Record queries for the Query Insights view (default true). */
  insights?: boolean;
  /**
   * Show views, procedures, functions, triggers and other database objects with their
   * definitions, also in read-only mode (default true). Turn it off when the people who
   * use Studio shouldn't see that code.
   */
  dbObjects?: boolean;
  /**
   * Stop a procedure or function run from the Objects view after this many milliseconds
   * (default: no limit). The database is asked to cancel the statement; what it changed before
   * then may be kept, unless the run was to be rolled back.
   */
  runTimeoutMs?: number;
  /**
   * Host names Studio answers to, as DNS-rebinding protection. By default only `localhost`,
   * `*.localhost` and IP addresses are accepted. List the names you serve Studio under
   * (an entry starting with "." also matches its subdomains, e.g. ".example.com"),
   * or pass "all" to turn the check off (only behind a proxy that validates Host itself).
   */
  allowedHosts?: string[] | "all";
  /**
   * A secret that every API request and the page itself must present, so other programs
   * and users on the same machine can't use Studio. Open the page once with `?token=<token>`:
   * Studio then keeps it in an HttpOnly cookie. API clients can send an `x-studio-token`
   * header instead. The CLI generates one on each start; see `createStudioToken()`.
   */
  token?: string;
  /**
   * Your app authenticates every request before it reaches Studio (for example an Express
   * middleware in front of the route). This only stops the warning `createStudioHandler`
   * prints when it has no `token` and is not read-only. It does not add any check.
   */
  authenticated?: boolean;
}

let warnedUnprotected = false;
/**
 * Studio runs any SQL its caller sends, so a handler with no token, no read-only mode and no
 * authentication in front of it gives full database access to whoever reaches the route.
 * Said once per process, so the person embedding it notices.
 */
function warnIfUnprotected(options: StudioHandlerOptions) {
  if (warnedUnprotected || options.token || options.readOnly || options.authenticated) return;
  warnedUnprotected = true;
  console.warn(
    "typeorm-studio: this Studio handler has no access token. Anyone who can reach its route can read and change " +
      "the database and run any SQL. Put your app's authentication in front of it and pass { authenticated: true }, " +
      "or pass { token } (see createStudioToken()) or { readOnly: true }.",
  );
}

/** A random token for `StudioHandlerOptions.token`. */
export function createStudioToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

function sameSecret(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const COOKIE = "typeorm_studio_";
const COOKIES_KEPT = 10;

/**
 * The cookies of earlier Studios, all but the latest. Each start has a token and so a cookie of its own, and the browser
 * sends them to everything on localhost, whatever the port, until an app there gets more than it takes.
 */
function oldCookies(header: string | undefined, own: string): string[] {
  const names = (header ?? "").split(";").map((part) => part.split("=")[0].trim());
  // a browser sends the oldest first
  return names.filter((n) => n !== own && n.startsWith(COOKIE) && /^[0-9a-f]{12}$/.test(n.slice(COOKIE.length))).slice(0, -(COOKIES_KEPT - 1));
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      // a malformed %-escape is just a wrong token (401), not a server error with a stack trace
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const LOCKED_PAGE = `<!doctype html><meta charset="utf-8"><title>TypeORM Studio</title>
<body style="font-family:system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5">
<h1 style="font-size:1.25rem">This Studio needs its access token</h1>
<p>Open the link that <code>typeorm-studio</code> printed in your terminal. It ends with <code>?token=…</code>.</p>`;

/** What writes, opens a transaction or changes the connection. See turns.ts. */
const TAKES_TURNS = new Set<StudioRequest["procedure"]>(["insert", "update", "delete", "save", "raw", "sql-explain", "schema-diff", "db-object-save", "db-object-run", "db-object-call", "db-object-drop"]);

/** Reads that can take long on a large table, and are cancelled when their request is. */
const LEAVABLE = new Set<StudioRequest["procedure"]>(["count", "query", "export", "column-stats"]);

const READ_ONLY_PROCEDURES = new Set(["introspect", "count", "query", "export", "sql-schema", "table-ddl", "insights", "schema-diff", "migrations", "db-objects", "db-object", "table-structure", "row-estimates", "column-stats", "rows-sql"]);

const formatSeconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/** How long a request waits for a data source that isn't connected yet, in ms. */
const CONNECT_WAIT = 3000;

/** Most rows one `export` request returns; the result says when it stopped early. */
export const EXPORT_MAX_ROWS = 100_000;
/** About the most that one page of an export reads. */
const PAGE_BYTES = 10_000_000;

/**
 * The "BFF" (backend-for-frontend) procedure dispatcher.
 * Mirrors Prisma Studio's single-endpoint `{ procedure, ... }` protocol.
 */
export function createStudioDispatcher(dataSource: DataSource, options: StudioHandlerOptions = {}) {
  const mongo = dataSource.options.type === "mongodb";
  const createAdapter = () => (mongo ? new MongoStudioAdapter(dataSource) : new TypeormStudioAdapter(dataSource));
  let adapter = createAdapter();
  let entities = dataSource.entityMetadatas;
  // TypeORM sets `isInitialized` before it has read the entities; its version 1 also says when it is done
  const connected = () => dataSource.isInitialized && !(dataSource as unknown as { isInitializing?: boolean }).isInitializing;
  /** Studio may be mounted, and asked, before the app calls `initialize()`, and the app may do so again later. */
  async function whenConnected() {
    for (const start = Date.now(); !connected() && Date.now() - start < CONNECT_WAIT; ) await new Promise((r) => setTimeout(r, 50));
    if (!connected()) throw new StudioError("The data source is not connected. Studio works once the app has called its initialize()");
    // the adapter keeps what it read from the entities, and each initialize() makes new ones
    if (entities === dataSource.entityMetadatas) return;
    entities = dataSource.entityMetadatas;
    adapter = createAdapter();
  }
  // Always installed: it also captures each operation's SQL for the Console view.
  const recorder = QueryInsights.shared(dataSource);
  if (options.insights !== false) recorder.enabled = true;
  const insights = options.insights === false ? null : recorder;

  const dbObjects = options.dbObjects !== false && supportsDbObjects(dataSource);
  const assertDbObjects = () => {
    if (!dbObjects) throw new StudioError(options.dbObjects === false ? "Database objects are disabled" : `Database objects are not available for ${dataSource.options.type}`);
  };

  /** Runs that can still be stopped, by the id their caller gave. */
  const runs = new Map<string, AbortController>();
  const runTimeout = Math.max(0, Math.floor(Number(options.runTimeoutMs) || 0));

  /** Run what `cancelRun` can stop while it runs, if its caller gave it a name. */
  async function stoppable<T>(id: unknown, timeout: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const runId = typeof id === "string" && id ? id.slice(0, 100) : null;
    if (runId && runs.has(runId)) throw new StudioError("A run with this id is already going");
    const controller = new AbortController();
    if (runId) runs.set(runId, controller);
    const timer = timeout ? setTimeout(() => controller.abort(new StudioError(`Stopped after ${formatSeconds(timeout)}`)), timeout) : null;
    try {
      return await work(controller.signal);
    } finally {
      if (timer) clearTimeout(timer);
      if (runId) runs.delete(runId);
    }
  }

  function cancelRun(runId: unknown, reason: string) {
    const run = typeof runId === "string" ? runs.get(runId.slice(0, 100)) : undefined;
    run?.abort(new StudioError(reason));
    return { cancelled: !!run };
  }

  async function handle(req: StudioRequest): Promise<unknown> {
    checkRequest(req);
    if (options.readOnly && !READ_ONLY_PROCEDURES.has(req.procedure)) {
      throw new StudioError("Studio is running in read-only mode");
    }
    // whichever procedure takes the filter: a SQL filter runs what it says
    if (options.readOnly && "filter" in req && hasSqlFilter(req.filter)) {
      throw new StudioError("SQL filters are disabled in read-only mode");
    }
    await whenConnected();
    const work = () => inZone(req.timeZone, () => perform(req));
    return TAKES_TURNS.has(req.procedure) ? inTurn(dataSource, work) : work();
  }

  async function perform(req: StudioRequest): Promise<unknown> {
    switch (req.procedure) {
      case "introspect":
        return {
          ...adapter.introspect(),
          readOnly: !!options.readOnly,
          capabilities: {
            sqlEditor: !options.readOnly,
            sqlLint: !options.readOnly,
            /** The rows of a page can come before their count (`countWithin`). */
            lateCount: mongo || canDrop(dataSource),
            /** Stop a script of the SQL view while it runs (`raw-cancel`). */
            sqlStop: !options.readOnly && canStop(dataSource),
            /** Explain in the SQL view: query plans, and whether Analyze (runs the statement, rolled back) is offered. */
            sqlExplain: !options.readOnly && !mongo && adapter.explainSupport() !== null,
            sqlExplainAnalyze: !options.readOnly && !mongo && adapter.explainSupport() === "analyze",
            // MongoDB operations bypass QueryRunner.query, so there is no app traffic to record.
            insights: !!insights && !mongo,
            schemaDiff: !mongo,
            /** Views, procedures, functions, triggers… from the database catalog. */
            dbObjects,
            /** Create, edit and drop them. */
            dbObjectsEdit: dbObjects && !options.readOnly,
            fullTableSearch: true,
            /** Columns of related rows (LEFT JOIN through to-one relations) in the table view. */
            joinedColumns: !mongo,
            /** "sql", or "mongodb" for the mongosh-style console and JSON filters. */
            queryLanguage: mongo ? "mongodb" : "sql",
          },
        };
      case "count":
        return adapter.count(req.tables);
      case "table-structure":
        return adapter.structure(req.table);
      case "row-estimates":
        return adapter.rowEstimates();
      case "column-stats":
        return adapter.columnStats(req);
      case "rows-sql":
        if (mongo) throw new StudioError("SQL INSERT statements are not available for MongoDB");
        return (adapter as TypeormStudioAdapter).rowsSql(req.table, req.rows);
      case "query":
        return adapter.query(req);
      case "view-sql":
        if (mongo) throw new StudioError("The table view has no SQL for MongoDB");
        return (adapter as TypeormStudioAdapter).viewSql(req);
      case "export":
        return exportRows(req);
      case "insert":
        return adapter.insert(req.table, req.rows, req.existing);
      case "update":
        return adapter.update(req.table, req.updates);
      case "delete":
        return adapter.delete(req.table, req.rows, req.asLoaded === true);
      case "save":
        return adapter.save(req.table, req);
      case "raw":
        return stoppable<unknown>(req.runId, 0, (signal) => adapter.raw(req.sql, req.params, req.runId ? signal : undefined));
      case "raw-cancel":
        return cancelRun(req.runId, "Stopped");
      case "sql-schema":
        return adapter.sqlSchema();
      case "sql-explain":
        return stoppable(req.runId, 0, (signal) => adapter.explainPlans(req.sql, req.analyze === true, req.runId ? signal : undefined));
      case "table-ddl":
        if (adapter instanceof MongoStudioAdapter) throw new StudioError("CREATE TABLE is not available for MongoDB");
        return adapter.tableDdl(req.table);
      case "sql-lint":
        return adapter.lint(req.sql);
      case "insights":
        if (!insights || mongo) throw new StudioError(mongo ? "Query insights are not available for MongoDB" : "Query insights are disabled");
        if (req.reset && options.readOnly) throw new StudioError("Query insights can't be reset in read-only mode");
        if (req.reset) insights.reset();
        if (req.sort !== undefined && !INSIGHT_SORTS.includes(req.sort)) throw new StudioError(`Unknown sort "${String(req.sort)}"; use one of ${INSIGHT_SORTS.join(", ")}`);
        return insights.snapshot({ since: req.since, limit: req.limit, includeStudio: req.includeStudio, sort: req.sort });
      case "schema-diff":
        return schemaDiff(dataSource);
      case "migrations":
        return migrationStatus(dataSource);
      case "db-objects":
        assertDbObjects();
        return listDbObjects(dataSource);
      case "db-object":
        assertDbObjects();
        return describeDbObject(dataSource, req.type, req.id);
      case "db-object-save":
        assertDbObjects();
        return saveDbObject(dataSource, req);
      case "db-object-run":
        assertDbObjects();
        return stoppable(req.runId, runTimeout, (signal) => runDbObject(dataSource, req.type, req.id, req.args, { rollback: req.rollback === true, signal }));
      case "db-object-run-cancel":
        assertDbObjects();
        return cancelRun(req.runId, "Cancelled");
      case "db-object-call":
        assertDbObjects();
        return callDbObject(dataSource, req.type, req.id, req.args);
      case "db-object-drop":
        assertDbObjects();
        return dropDbObject(dataSource, req.type, req.id, req.cascade === true);
      default:
        throw new StudioError(`Unknown procedure "${(req as { procedure: string }).procedure}"`);
    }
  }

  /**
   * Every row matching the table view's filter, search and sort, read through the same query path
   * as the grid, and counted once.
   * - In the default order (no sort, one primary key column) each page continues after the last
   *   key read (`id > last`), so every page costs the same however deep the export goes.
   * - Otherwise one query reads them all: pages by offset would skip rows, or repeat them, when
   *   others delete or add some in the meantime.
   */
  async function exportRows(req: Omit<QueryDetails, "pageIndex" | "pageSize" | "offset"> & { limit?: number }): Promise<ExportResult> {
    const table = adapter.introspect().tables.find((t) => t.id === req.table);
    if (!table) throw new StudioError(`Unknown entity "${req.table}"`);
    const limit = Math.min(Math.max(1, Math.floor(Number(req.limit)) || EXPORT_MAX_ROWS), EXPORT_MAX_ROWS);
    const sortOrder: SortOrderItem[] = [...(req.sortOrder ?? [])];
    // The next rows are those after the last key, as long as a key is all of what is stored: a moment is
    // shown without its microseconds, and what a transformer shows may have another order.
    const key = table.primaryKeys.length === 1 && !mongo ? table.columns.find((c) => c.name === table.primaryKeys[0]) : undefined;
    const keyset = !sortOrder.length && key && key.group !== "datetime" && !key.hasTransformer ? key.name : null;
    if (sortOrder.length) {
      for (const pk of table.primaryKeys) if (!sortOrder.some((s) => s.column === pk)) sortOrder.push({ column: pk, direction: "asc" });
    }
    const rows: Record<string, unknown>[] = [];
    const budget = new Budget();
    let total = 0;
    let after: unknown = undefined;
    // the next page is as large as rows of the size of the last ones allow
    let pageSize = 100;
    for (let pageIndex = 0; rows.length < limit; pageIndex++) {
      const first = pageIndex === 0;
      let filter = req.filter;
      if (keyset && !first) {
        const next: ColumnFilter = { kind: "ColumnFilter", id: "export-after", column: keyset, operator: ">", value: after as ColumnFilter["value"], after: "and" };
        filter = { kind: "FilterGroup", id: "export", after: "and", filters: req.filter?.filters.length ? [{ ...req.filter, after: "and" }, next] : [next] };
      }
      const page = await adapter.query(
        { table: req.table, filter, search: req.search, sortOrder: keyset ? [] : sortOrder, joins: req.joins, withDeleted: req.withDeleted, pageIndex: 0, pageSize },
        { count: first, limit: keyset ? undefined : limit, whole: true, budget: keyset ? undefined : budget },
      );
      if (first) total = page.filteredRowCount;
      const before = budget.left;
      for (const row of page.rows) if (!keyset || budget.keeps(rows.length, row)) rows.push(row);
      if (!keyset || budget.cut || page.rows.length < pageSize) break;
      pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(PAGE_BYTES / ((before - budget.left) / pageSize))));
      after = page.rows[page.rows.length - 1][keyset];
    }
    if (rows.length > limit) rows.length = limit;
    const joined = [...new Set(req.joins ?? [])];
    // the count is a query of its own: rows that went or came since don't make the export incomplete
    if (rows.length < limit && !budget.cut) total = rows.length;
    return { columns: [...table.columns.map((c) => c.name), ...joined], rows, total, truncated: total > rows.length };
  }

  return async function dispatch(req: StudioRequest): Promise<StudioResponse> {
    // Tag Studio's own queries (for Query Insights) and capture the SQL this operation ran (for the Console).
    const ctx = { studio: true as const, log: [] as CapturedQuery[] };
    try {
      const result = await studioContext.run(ctx, () => handle(req));
      return { ok: true, result, queries: ctx.log };
    } catch (e) {
      const err = e as Error & { query?: string; at?: SentRow };
      return { ok: false, error: { name: err.name || "Error", message: databaseMessage(err), query: err.query, at: err.at }, queries: ctx.log };
    }
  };
}

function hasSqlFilter(g: FilterGroup | undefined): boolean {
  return !!g?.filters?.some((f) => f.kind === "SqlFilter" || (f.kind === "FilterGroup" && hasSqlFilter(f)));
}

class BodyTooLarge extends StudioError {}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks: Buffer[] | null = [];
    const tooLarge = () => reject(new BodyTooLarge(`Request body is larger than ${MAX_BODY / 1024 / 1024} MiB`));
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Over the limit: drop the rest, but let the upload finish before answering. Closing the
      // connection while the client is still sending resets it, and the client never sees the 413.
      if (size > MAX_BODY) chunks = null;
      else chunks?.push(c);
      if (size > MAX_DRAIN) tooLarge();
    });
    req.on("end", () => (chunks ? resolve(Buffer.concat(chunks).toString("utf8")) : tooLarge()));
    req.on("error", reject);
  });
}

/** What follows the last "/" of the address as the client sent it. Express leaves the mount path out of `req.url`. */
function lastPart(req: http.IncomingMessage): string {
  const sent = ((req as { originalUrl?: unknown }).originalUrl ?? req.url ?? "/") as string;
  const path = sent.split(/[?#]/)[0];
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

const needsSlash = (last: string) => last !== "" && !last.endsWith(".html");

/** The address of the page, to redirect to. Relative, so that it holds under any mount path and behind a proxy that rewrites it. */
function here(req: http.IncomingMessage, search: string): string {
  const last = lastPart(req);
  return `./${last}${needsSlash(last) ? "/" : ""}${search}`;
}

/** The request's JSON, also when a body parser of the app (`express.json()`) has read it already. */
async function readRequest(req: http.IncomingMessage): Promise<unknown> {
  // nothing more comes from a stream that has ended: waiting for it would leave the request unanswered
  if (!req.readableEnded) return JSON.parse(await readBody(req));
  const body = (req as { body?: unknown }).body;
  if (typeof body === "string" || Buffer.isBuffer(body)) return JSON.parse(body.toString("utf8"));
  if (body !== null && typeof body === "object") return body;
  throw new Error("Something in the app read this request before Studio, and left no `req.body`. Mount Studio before the body parser");
}

/**
 * A Node `(req, res)` handler you can mount in Express/Fastify/http:
 *   app.use("/studio", createStudioHandler(dataSource))
 */
export function createStudioHandler(dataSource: DataSource, options: StudioHandlerOptions = {}) {
  warnIfUnprotected(options);
  const dispatch = createStudioDispatcher(dataSource, options);
  const token = options.token || null;
  // Named after the token, so two Studios on different localhost ports don't overwrite each other's cookie.
  const cookieName = token ? `${COOKIE}${crypto.createHash("sha256").update(token).digest("hex").slice(0, 12)}` : "";
  return async function handler(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    // strip any mount prefix: everything after the last "/api" or static file name
    const pathname = url.pathname;

    const fail = (status: number, message: string, extra: http.OutgoingHttpHeaders = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...NOSNIFF, ...extra });
      const name = status === 413 ? "PayloadTooLarge" : status === 401 ? "Unauthorized" : "Forbidden";
      res.end(JSON.stringify({ ok: false, error: { name, message } }));
    };
    if (options.allowedHosts !== "all" && !hostAllowed(req.headers.host, options.allowedHosts ?? [])) {
      const name = hostName(req.headers.host) ?? "";
      return fail(403, `Invalid Host header${name ? ` "${name}"` : ""}. To serve Studio under this name, add it to allowedHosts (CLI: --allowed-host ${name || "<name>"}).`);
    }

    const given = String(req.headers["x-studio-token"] ?? "") || cookieValue(req.headers.cookie, cookieName);
    const authorized = !token || sameSecret(given, token);

    // Opening the link with ?token=… stores the token in a cookie and drops it from the address bar.
    const fromUrl = url.searchParams.get("token");
    if (token && fromUrl !== null && (req.method === "GET" || req.method === "HEAD")) {
      if (!sameSecret(fromUrl, token)) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", ...NOSNIFF }).end(LOCKED_PAGE);
        return;
      }
      url.searchParams.delete("token");
      res.writeHead(303, {
        location: here(req, url.search),
        "set-cookie": [
          `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`,
          ...oldCookies(req.headers.cookie, cookieName).map((name) => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`),
        ],
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (req.method === "POST" && pathname.endsWith("/api")) {
      if (!authorized) return fail(401, "Missing or wrong access token. Open the link typeorm-studio printed in your terminal.");
      // CSRF: only same-origin JSON requests. A non-JSON content type would let any web page
      // send a "simple" cross-site request without a CORS preflight.
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (type !== "application/json") return fail(415, "Expected Content-Type: application/json");
      if (!sameOrigin(req, options.allowedHosts ?? [])) {
        return fail(403, "Cross-origin requests are not allowed. If a proxy in front of Studio changes the Host header, let it pass the browser's on (nginx: proxy_set_header Host $http_host)");
      }
      let body: StudioResponse;
      try {
        const request = (await readRequest(req)) as StudioRequest;
        const left = new AbortController();
        res.once("close", () => { if (!res.writableEnded) left.abort(new StudioError("Nobody waits for this any more")); });
        body = LEAVABLE.has(request?.procedure) ? await reader.run(left.signal, () => dispatch(request)) : await dispatch(request);
      } catch (e) {
        if (e instanceof BodyTooLarge) return fail(413, e.message, { connection: "close" });
        body = { ok: false, error: { name: "BadRequest", message: (e as Error).message } };
      }
      // encoded before the headers go out, so a value that can't be encoded is an error reply, not a dropped connection
      let payload: string;
      try {
        payload = JSON.stringify(body, replacer);
      } catch (e) {
        payload = JSON.stringify({ ok: false, error: { name: "EncodeError", message: `The result can't be sent as JSON: ${(e as Error).message}` } });
      }
      const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", vary: "accept-encoding", ...NOSNIFF };
      // a page of rows, an export or a large SQL result can run to megabytes: worth packing when the
      // studio is reached over a network or a tunnel. Small replies (most of them) go as they are.
      if (Buffer.byteLength(payload) >= API_GZIP_MIN && acceptsGzip(req)) {
        const packed = await gzip(payload).catch(() => null);
        if (packed) {
          headers["content-encoding"] = "gzip";
          res.writeHead(200, headers);
          res.end(packed);
          return;
        }
      }
      res.writeHead(200, headers);
      res.end(payload);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      // Works under any mount prefix: serve "<file>" or "vendor/<file>" from the UI folder.
      const m = /(?:^|\/)((?:vendor\/)?[\w.-]+)$/.exec(pathname);
      const file = m && MIME[path.extname(m[1])] ? m[1] : "index.html";
      // The scripts and styles are the same for everyone; only the page itself is locked.
      if (file === "index.html" && !authorized) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...NOSNIFF });
        res.end(req.method === "HEAD" ? undefined : LOCKED_PAGE);
        return;
      }
      // opened at /studio, without the slash, the page would look for its files in /
      if (file === "index.html" && needsSlash(lastPart(req))) {
        res.writeHead(302, { location: here(req, url.search), "cache-control": "no-store" }).end();
        return;
      }
      const full = path.join(UI_DIR, file);
      const asset = full.startsWith(UI_DIR) ? await loadAsset(full) : null;
      if (!asset) {
        // a bundler took Studio's code into the app's own file, away from its page
        if (file === "index.html") {
          console.error(`typeorm-studio: its page is not at ${full}. If your app is bundled, tell the bundler to leave typeorm-studio out (external)`);
          res.writeHead(500, { "content-type": "text/plain; charset=utf-8", ...NOSNIFF });
          res.end(req.method === "HEAD" ? undefined : "Studio can't find its own files. If your app is bundled, tell the bundler to leave typeorm-studio out (external): see its README");
          return;
        }
        res.writeHead(404).end("Not found");
        return;
      }
      const headers: http.OutgoingHttpHeaders = {
        ...(file === "index.html" ? pageHeaders(asset.raw) : NOSNIFF),
        "content-type": MIME[path.extname(full)] ?? "application/octet-stream",
        "cache-control": file.startsWith("vendor/") ? "public, max-age=86400" : "no-cache",
        etag: asset.etag,
        vary: "Accept-Encoding",
      };
      if (req.headers["if-none-match"] === asset.etag) {
        res.writeHead(304, headers).end();
        return;
      }
      const packed = asset.gzip && acceptsGzip(req);
      const body = packed ? asset.gzip! : asset.raw;
      if (packed) headers["content-encoding"] = "gzip";
      headers["content-length"] = body.length;
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    res.writeHead(405).end("Method not allowed");
  };
}

interface Asset {
  mtimeMs: number;
  size: number;
  etag: string;
  raw: Buffer;
  gzip: Buffer | null;
}
const assets = new Map<string, Asset>();

/**
 * UI files are read and gzipped once, then served from memory. The mtime/size
 * check keeps edits to ui/ visible without restarting.
 */
async function loadAsset(full: string): Promise<Asset | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(full);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const cached = assets.get(full);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const raw = await fs.promises.readFile(full);
  const packed = raw.length > 1024 ? zlib.gzipSync(raw) : null;
  const asset: Asset = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    // Weak: the same validator covers the gzip and identity bodies.
    etag: `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`,
    raw,
    gzip: packed && packed.length < raw.length ? packed : null,
  };
  assets.set(full, asset);
  return asset;
}

function sameOrigin(req: http.IncomingMessage, allowed: string[] | "all"): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, tests) send no Origin
  try {
    const { host } = new URL(origin);
    // A proxy may put its own name in Host. Then the browser's word counts, which no page can set, for the names
    // Studio answers to. Browsers give it on https and localhost only, so not for a name that DNS rebinding made up.
    return host === req.headers.host || (site === "same-origin" && (allowed === "all" || hostAllowed(host, allowed)));
  } catch {
    return false;
  }
}

const NOSNIFF = { "x-content-type-options": "nosniff" };
/**
 * The UI page: no framing by other sites (clickjacking), scripts and connections only from
 * Studio itself, and the page's one inline script, by its hash. Inline styles stay allowed: the
 * code editor injects its own <style> tags.
 */
const pageHeaders = (page: Buffer) => ({
  ...NOSNIFF,
  "x-frame-options": "SAMEORIGIN",
  "referrer-policy": "no-referrer",
  "content-security-policy": [
    "default-src 'self'",
    `script-src 'self' 'sha256-${crypto.createHash("sha256").update(/<script>([^]*?)<\/script>/.exec(page.toString("utf8").replace(/\r\n/g, "\n"))?.[1] ?? "").digest("base64")}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; "),
});

/**
 * The host in a Host header: its name, lower-cased and without brackets or port, and whether it
 * is an IP address. The URL parser validates IP literals: an IPv6 address keeps its brackets,
 * and a host whose last label is a number must be a valid IPv4 address (or parsing fails),
 * which comes out in dotted-decimal form ("127.1" → "127.0.0.1"). So no `net.isIP` is needed.
 */
function parseHost(hostHeader: string | undefined): { name: string; ip: boolean } | null {
  if (!hostHeader) return null;
  try {
    const h = new URL(`http://${hostHeader}`).hostname.toLowerCase();
    return { name: h.replace(/^\[|\]$/g, ""), ip: h.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) };
  } catch {
    return null;
  }
}
const hostName = (hostHeader: string | undefined) => parseHost(hostHeader)?.name ?? null;

/**
 * DNS rebinding points an attacker's domain name at your machine, so the browser treats it
 * as same-origin. IP addresses and localhost names can't be rebound, so they are always
 * accepted; any other name has to be listed.
 */
export function hostAllowed(hostHeader: string | undefined, allowed: string[]): boolean {
  const parsed = parseHost(hostHeader);
  if (!parsed) return false;
  const host = parsed.name;
  if (host === "localhost" || host.endsWith(".localhost") || parsed.ip) return true;
  return allowed.some((entry) => {
    const h = entry.replace(/^\[|\]$/g, "").toLowerCase();
    return h.startsWith(".") ? host === h.slice(1) || host.endsWith(h) : host === h;
  });
}

const LOOPBACK = ["localhost", "127.0.0.1", "::1"];

export function startStudio(
  dataSource: DataSource,
  opts: { port?: number; host?: string } & StudioHandlerOptions = {},
): Promise<http.Server> {
  const host = opts.host ?? "127.0.0.1";
  // On a loopback address, also refuse foreign Host headers (DNS rebinding).
  const loopback = LOOPBACK.includes(host) || host.startsWith("127.");
  // Loopback, IP addresses and localhost names are always accepted; the bind name is added too.
  const handler = createStudioHandler(dataSource, {
    ...opts,
    allowedHosts: opts.allowedHosts === "all" ? "all" : [...(opts.allowedHosts ?? []), ...(loopback ? [] : [host])],
    // a standalone server, not an embedded route: whoever starts it decides on the token (the CLI warns itself)
    authenticated: opts.authenticated ?? true,
  });
  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => {
      // Logged here, not sent: the message can hold driver or file-system details. A failure
      // after the headers went out (e.g. while encoding the reply) must not throw again, or the
      // rejection would be unhandled and stop the process.
      console.error("typeorm-studio:", e);
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { "content-type": "text/plain; charset=utf-8", ...NOSNIFF }).end("Internal error");
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 5555, host, () => resolve(server));
  });
}
