import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import * as zlib from "zlib";
import type { DataSource } from "typeorm";
import { MAX_PAGE_SIZE, StudioError, TypeormStudioAdapter } from "./adapter";
import { CapturedQuery, QueryInsights, studioContext } from "./insights";
import { MongoStudioAdapter } from "./mongo";
import { migrationStatus, schemaDiff } from "./schema";
import type { ColumnFilter, ExportResult, FilterGroup, QueryDetails, SortOrderItem, StudioRequest, StudioResponse } from "./types";

const UI_DIR = path.resolve(__dirname, "..", "ui");
const MAX_BODY = 10 * 1024 * 1024;
/** How much of an oversized body is read and dropped before the connection is cut. */
const MAX_DRAIN = 10 * MAX_BODY;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/** JSON-safe encoding for driver values (bigint, Buffer, Date). */
function replacer(_key: string, value: unknown) {
  if (typeof value === "bigint") return value.toString();
  if (value && typeof value === "object" && (value as { type?: string }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) {
    return { $binary: Buffer.from((value as { data: number[] }).data).toString("base64") };
  }
  return value;
}

export interface StudioHandlerOptions {
  /** Disable writes and raw SQL. */
  readOnly?: boolean;
  /** Record queries for the Query Insights view (default true). */
  insights?: boolean;
  /**
   * Host names Studio answers to, as DNS-rebinding protection. By default only `localhost`,
   * `*.localhost` and IP addresses are accepted. List the names you serve Studio under
   * (an entry starting with "." also matches its subdomains, e.g. ".example.com"),
   * or pass "all" to turn the check off (only behind a proxy that validates Host itself).
   */
  allowedHosts?: string[] | "all";
}

const READ_ONLY_PROCEDURES = new Set(["introspect", "count", "query", "export", "sql-schema", "insights", "schema-diff", "migrations"]);

/** Most rows one `export` request returns; the result says when it stopped early. */
export const EXPORT_MAX_ROWS = 100_000;

/**
 * The "BFF" (backend-for-frontend) procedure dispatcher.
 * Mirrors Prisma Studio's single-endpoint `{ procedure, ... }` protocol.
 */
export function createStudioDispatcher(dataSource: DataSource, options: StudioHandlerOptions = {}) {
  const mongo = dataSource.options.type === "mongodb";
  const adapter = mongo ? new MongoStudioAdapter(dataSource) : new TypeormStudioAdapter(dataSource);
  // Always installed: it also captures each operation's SQL for the Console view.
  const recorder = QueryInsights.shared(dataSource);
  if (options.insights !== false) recorder.enabled = true;
  const insights = options.insights === false ? null : recorder;

  async function handle(req: StudioRequest): Promise<unknown> {
    if (options.readOnly && !READ_ONLY_PROCEDURES.has(req.procedure)) {
      throw new StudioError("Studio is running in read-only mode");
    }
    if (options.readOnly && (req.procedure === "query" || req.procedure === "export") && hasSqlFilter(req.filter)) {
      throw new StudioError("SQL filters are disabled in read-only mode");
    }
    switch (req.procedure) {
      case "introspect":
        return {
          ...adapter.introspect(),
          readOnly: !!options.readOnly,
          capabilities: {
            sqlEditor: !options.readOnly,
            sqlLint: !options.readOnly,
            // MongoDB operations bypass QueryRunner.query, so there is no app traffic to record.
            insights: !!insights && !mongo,
            schemaDiff: !mongo,
            fullTableSearch: true,
            /** Columns of related rows (LEFT JOIN through to-one relations) in the table view. */
            joinedColumns: !mongo,
            /** "sql", or "mongodb" for the mongosh-style console and JSON filters. */
            queryLanguage: mongo ? "mongodb" : "sql",
          },
        };
      case "count":
        return adapter.count(req.tables);
      case "query":
        return adapter.query(req);
      case "export":
        return exportRows(req);
      case "insert":
        return adapter.insert(req.table, req.rows);
      case "update":
        return adapter.update(req.table, req.updates);
      case "delete":
        return adapter.delete(req.table, req.rows);
      case "raw":
        return adapter.raw(req.sql);
      case "sql-schema":
        return adapter.sqlSchema();
      case "sql-lint":
        return adapter.lint(req.sql);
      case "insights":
        if (!insights || mongo) throw new StudioError(mongo ? "Query insights are not available for MongoDB" : "Query insights are disabled");
        if (req.reset && options.readOnly) throw new StudioError("Query insights can't be reset in read-only mode");
        if (req.reset) insights.reset();
        return insights.snapshot({ since: req.since, limit: req.limit, includeStudio: req.includeStudio });
      case "schema-diff":
        return schemaDiff(dataSource);
      case "migrations":
        return migrationStatus(dataSource);
      default:
        throw new StudioError(`Unknown procedure "${(req as { procedure: string }).procedure}"`);
    }
  }

  /**
   * Every row matching the table view's filter, search and sort, read page by page through the
   * same query path as the grid, and counted once.
   * - In the default order (no sort, one primary key column) each page continues after the last
   *   key read (`id > last`), so every page costs the same however deep the export goes.
   * - With a sort, pages use offsets, and the primary keys are added as tie-breakers so that
   *   paging neither repeats nor skips rows when the sorted column has duplicate values.
   */
  async function exportRows(req: Omit<QueryDetails, "pageIndex" | "pageSize"> & { limit?: number }): Promise<ExportResult> {
    const table = adapter.introspect().tables.find((t) => t.id === req.table);
    if (!table) throw new StudioError(`Unknown entity "${req.table}"`);
    const limit = Math.min(Math.max(1, Math.floor(Number(req.limit)) || EXPORT_MAX_ROWS), EXPORT_MAX_ROWS);
    const sortOrder: SortOrderItem[] = [...(req.sortOrder ?? [])];
    const keyset = !sortOrder.length && table.primaryKeys.length === 1 && !mongo ? table.primaryKeys[0] : null;
    if (sortOrder.length) {
      for (const pk of table.primaryKeys) if (!sortOrder.some((s) => s.column === pk)) sortOrder.push({ column: pk, direction: "asc" });
    }
    const rows: Record<string, unknown>[] = [];
    let total = 0;
    let after: unknown = undefined;
    for (let pageIndex = 0; rows.length < limit; pageIndex++) {
      const first = pageIndex === 0;
      let filter = req.filter;
      if (keyset && !first) {
        const next: ColumnFilter = { kind: "ColumnFilter", id: "export-after", column: keyset, operator: ">", value: after as ColumnFilter["value"], after: "and" };
        filter = { kind: "FilterGroup", id: "export", after: "and", filters: req.filter?.filters.length ? [{ ...req.filter, after: "and" }, next] : [next] };
      }
      const page = await adapter.query(
        { table: req.table, filter, search: req.search, sortOrder: keyset ? [] : sortOrder, joins: req.joins, pageIndex: keyset ? 0 : pageIndex, pageSize: MAX_PAGE_SIZE },
        { count: first },
      );
      if (first) total = page.filteredRowCount;
      rows.push(...page.rows);
      if (page.rows.length < MAX_PAGE_SIZE) break;
      if (keyset) after = page.rows[page.rows.length - 1][keyset];
    }
    if (rows.length > limit) rows.length = limit;
    const joined = [...new Set(req.joins ?? [])];
    return { columns: [...table.columns.map((c) => c.name), ...joined], rows, total, truncated: total > rows.length };
  }

  return async function dispatch(req: StudioRequest): Promise<StudioResponse> {
    // Tag Studio's own queries (for Query Insights) and capture the SQL this operation ran (for the Console).
    const ctx = { studio: true as const, log: [] as CapturedQuery[] };
    try {
      const result = await studioContext.run(ctx, () => handle(req));
      return { ok: true, result, queries: ctx.log };
    } catch (e) {
      const err = e as Error & { query?: string };
      return { ok: false, error: { name: err.name || "Error", message: err.message, query: err.query }, queries: ctx.log };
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

/**
 * A Node `(req, res)` handler you can mount in Express/Fastify/http:
 *   app.use("/studio", createStudioHandler(dataSource))
 */
export function createStudioHandler(dataSource: DataSource, options: StudioHandlerOptions = {}) {
  const dispatch = createStudioDispatcher(dataSource, options);
  return async function handler(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    // strip any mount prefix: everything after the last "/api" or static file name
    const pathname = url.pathname;

    const fail = (status: number, message: string, extra: http.OutgoingHttpHeaders = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...NOSNIFF, ...extra });
      res.end(JSON.stringify({ ok: false, error: { name: status === 413 ? "PayloadTooLarge" : "Forbidden", message } }));
    };
    if (options.allowedHosts !== "all" && !hostAllowed(req.headers.host, options.allowedHosts ?? [])) {
      const name = hostName(req.headers.host) ?? "";
      return fail(403, `Invalid Host header${name ? ` "${name}"` : ""}. To serve Studio under this name, add it to allowedHosts (CLI: --allowed-host ${name || "<name>"}).`);
    }

    if (req.method === "POST" && pathname.endsWith("/api")) {
      // CSRF: only same-origin JSON requests. A non-JSON content type would let any web page
      // send a "simple" cross-site request without a CORS preflight.
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      if (type !== "application/json") return fail(415, "Expected Content-Type: application/json");
      if (!sameOrigin(req)) return fail(403, "Cross-origin requests are not allowed");
      let body: StudioResponse;
      try {
        body = await dispatch(JSON.parse(await readBody(req)) as StudioRequest);
      } catch (e) {
        if (e instanceof BodyTooLarge) return fail(413, e.message, { connection: "close" });
        body = { ok: false, error: { name: "BadRequest", message: (e as Error).message } };
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...NOSNIFF });
      res.end(JSON.stringify(body, replacer));
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      // Works under any mount prefix: serve "<file>" or "vendor/<file>" from the UI folder.
      const m = /(?:^|\/)((?:vendor\/)?[\w.-]+)$/.exec(pathname);
      const file = m && MIME[path.extname(m[1])] ? m[1] : "index.html";
      const full = path.join(UI_DIR, file);
      const asset = full.startsWith(UI_DIR) ? await loadAsset(full) : null;
      if (!asset) {
        res.writeHead(404).end("Not found");
        return;
      }
      const headers: http.OutgoingHttpHeaders = {
        ...(file === "index.html" ? PAGE_HEADERS : NOSNIFF),
        "content-type": MIME[path.extname(full)] ?? "application/octet-stream",
        "cache-control": file.startsWith("vendor/") ? "public, max-age=86400" : "no-cache",
        etag: asset.etag,
        vary: "Accept-Encoding",
      };
      if (req.headers["if-none-match"] === asset.etag) {
        res.writeHead(304, headers).end();
        return;
      }
      const gzip = asset.gzip && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
      const body = gzip ? asset.gzip! : asset.raw;
      if (gzip) headers["content-encoding"] = "gzip";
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

function sameOrigin(req: http.IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, tests) send no Origin
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const NOSNIFF = { "x-content-type-options": "nosniff" };
/**
 * The UI page: no framing by other sites (clickjacking), scripts and connections only from
 * Studio itself. Inline styles stay allowed: the code editor injects its own <style> tags.
 */
const PAGE_HEADERS = {
  ...NOSNIFF,
  "x-frame-options": "SAMEORIGIN",
  "referrer-policy": "no-referrer",
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; "),
};

/** The host name in a Host header, lower-cased and without brackets or port. */
function hostName(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return null;
  }
}

/**
 * DNS rebinding points an attacker's domain name at your machine, so the browser treats it
 * as same-origin. IP addresses and localhost names can't be rebound, so they are always
 * accepted; any other name has to be listed.
 */
export function hostAllowed(hostHeader: string | undefined, allowed: string[]): boolean {
  const host = hostName(hostHeader);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || net.isIP(host)) return true;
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
  });
  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => {
      res.writeHead(500).end(String(e));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 5555, host, () => resolve(server));
  });
}
