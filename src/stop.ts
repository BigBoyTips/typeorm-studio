import { AsyncLocalStorage } from "async_hooks";
import type { DataSource, QueryRunner } from "typeorm";
import { studioContext } from "./insights";
import { isOnlyConnection } from "./session";
import { poolSize } from "./share";

/** Where a script can be stopped: the database has a way to ask, and another connection to ask on. */
export function canStop(ds: DataSource): boolean {
  const { type } = ds.options;
  if (type === "mssql") return true; // on the connection itself
  // The others need a second connection to ask on. In a pool of one, the request would wait for the statement to end.
  if (poolSize(ds) < 2) return false;
  // node-postgres counts the connections of its pool; what has only one, like PGlite, doesn't
  if (type === "postgres") return typeof (ds.driver as { master?: { totalCount?: unknown } }).master?.totalCount === "number";
  return type === "mysql" || type === "mariadb";
}

/** Where a query of the page can be dropped, see whileWaited(). */
export const canDrop = (ds: DataSource) => ds.options.type !== "mssql" && canStop(ds);

/** The request waits for a connection when the pool has none left. The one it is about must be given back meanwhile. */
const MAX_WAIT_MS = 2000;

/**
 * Asks the database to cancel a statement when `signal` is aborted. Returns what ends that, once the statement is
 * done: it waits for a request that is on its way, which could otherwise reach what the connection does next, and says
 * false if that took too long.
 */
export function whenStopped(signal: AbortSignal | undefined, cancel: () => unknown): () => Promise<boolean> {
  let asked: Promise<unknown> | undefined;
  const listener = () => (asked = Promise.resolve().then(cancel).catch(() => undefined));
  signal?.addEventListener("abort", listener, { once: true });
  return async () => {
    signal?.removeEventListener("abort", listener);
    if (!asked) return true;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((go) => (timer = setTimeout(() => go(false), MAX_WAIT_MS)));
    const intime = await Promise.race([asked.then(() => true), late]);
    clearTimeout(timer);
    return intime;
  };
}

const PG_CANCEL = "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND left(query, 200) = left($2, 200)";

/** How to cancel what a runner's connection does at the time, or null where that can't be done. */
export const canceller = (ds: DataSource, runner: QueryRunner) =>
  // the queries of a script are listed for who runs it, and these aren't of it
  studioContext.run({ studio: true, log: [] }, () => findCanceller(ds, runner));

async function findCanceller(ds: DataSource, runner: QueryRunner): Promise<((text: string) => Promise<unknown>) | null> {
  const { type } = ds.options;
  if (!canStop(ds)) return null;
  if (type === "postgres") {
    if (isOnlyConnection(ds, await runner.connect())) return null;
    const [{ pid }] = (await runner.query("SELECT pg_backend_pid() AS pid")) as { pid: number }[];
    // behind a pooler the statement may run on another connection than the one that was asked: never cancel anything else
    return (text) => ds.query(PG_CANCEL, [pid, text]);
  }
  if (type === "mysql" || type === "mariadb") {
    const [{ id }] = (await runner.query("SELECT CONNECTION_ID() AS id")) as { id: unknown }[];
    return () => ds.query(`KILL QUERY ${Number(id)}`);
  }
  return null;
}

/** Aborted once nobody waits for the answer to a request that only reads. */
export const reader = new AsyncLocalStorage<AbortSignal>();

/**
 * Run a query of a request that only reads, and cancel it when nobody waits for it any more: a page that is closed,
 * or that asks for other rows by now. On a large table it would go on for long, and the next ones wait for their turn.
 */
export async function whileWaited<T>(ds: DataSource, runner: QueryRunner, work: () => Promise<T>): Promise<T> {
  const signal = reader.getStore();
  if (!signal || !canDrop(ds)) return work();
  if (signal.aborted) throw signal.reason;
  const conn = (await runner.connect()) as { processID?: unknown; threadId?: unknown; destroy?: () => void; end?: () => unknown };
  const { type } = ds.options;
  const id = Number((type === "postgres" ? conn.processID : /^(mysql|mariadb)$/.test(type) ? conn.threadId : undefined) ?? NaN);
  if (!id || isOnlyConnection(ds, conn)) return work();
  let running = "";
  const query = runner.query;
  runner.query = function (this: QueryRunner, text: string, ...rest: unknown[]) {
    if (signal.aborted) return Promise.reject(signal.reason); // left before it began
    running = text;
    return (query as (...all: unknown[]) => Promise<unknown>).call(this, text, ...rest);
  } as typeof runner.query;
  const cancel = () => studioContext.run({ studio: true }, () => (type === "postgres" ? ds.query(PG_CANCEL, [id, running]) : ds.query(`KILL QUERY ${id}`)));
  const over = whenStopped(signal, cancel);
  try {
    return await work();
  } finally {
    runner.query = query;
    // the application gets this connection next: not if the request to cancel can still arrive
    if (!(await over())) type === "postgres" ? void Promise.resolve(conn.end?.()).catch(() => undefined) : conn.destroy?.();
  }
}
