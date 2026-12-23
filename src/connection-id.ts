import { createHash } from "crypto";
import * as path from "path";
import type { DataSource } from "typeorm";

/** The database that a data source uses. With a `url`, only the driver knows its name. */
export function databaseName(ds: DataSource): string | null {
  const own = (ds.options as { database?: unknown }).database;
  const driver = (ds.driver as { database?: unknown }).database;
  return typeof own === "string" ? own : typeof driver === "string" && driver ? driver : null;
}

/**
 * Tells one database from another of the same name: on another server, or a file of another project. A hash of
 * where it is, without the user and the password, for the browser to keep its settings by.
 */
export function connectionId(ds: DataSource): string {
  const o = ds.options as unknown as Record<string, unknown> & { replication?: { master?: Record<string, unknown>; primary?: Record<string, unknown> } };
  const at = { ...o, ...(o.replication?.primary ?? o.replication?.master) } as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
  const file = databaseName(ds);
  const name = /sqlite/.test(o.type as string) && file && file !== ":memory:" ? path.resolve(file) : file;
  const url = text(at.url).replace(/[?#].*$/s, "").replace(/^[^:]*:\/\/(.*@)?/s, "");
  const where = [o.type, url, ...["host", "port", "socketPath", "location", "sid", "serviceName", "connectString", "schema"].map((k) => text(at[k])), name];
  return createHash("sha256").update(JSON.stringify(where)).digest("hex").slice(0, 16);
}
