import type { DataSource, QueryRunner } from "typeorm";
import { studioContext } from "./insights";
import { isOnlyConnection } from "./session";

/** Where a script can be stopped: the database has a way to ask, and another connection to ask on. */
export function canStop(ds: DataSource): boolean {
  const { type } = ds.options;
  // node-postgres counts the connections of its pool; what has only one, like PGlite, doesn't
  if (type === "postgres") return typeof (ds.driver as { master?: { totalCount?: unknown } }).master?.totalCount === "number";
  return type === "mysql" || type === "mariadb" || type === "mssql";
}

/** The request waits for a connection when the pool has none left. The one it is about must be given back meanwhile. */
const MAX_WAIT_MS = 2000;

/**
 * Asks the database to cancel a statement when `signal` is aborted. Returns what ends that, once the statement is
 * done: it waits for a request that is on its way, which could otherwise reach what the connection does next.
 */
export function whenStopped(signal: AbortSignal | undefined, cancel: () => unknown): () => Promise<void> {
  let asked: Promise<unknown> | undefined;
  const listener = () => (asked = Promise.resolve().then(cancel).catch(() => undefined));
  signal?.addEventListener("abort", listener, { once: true });
  return async () => {
    signal?.removeEventListener("abort", listener);
    if (!asked) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([asked, new Promise((go) => (timer = setTimeout(go, MAX_WAIT_MS)))]);
    clearTimeout(timer);
  };
}

/** How to cancel what a runner's connection does at the time, or null where that can't be done. */
export const canceller = (ds: DataSource, runner: QueryRunner) =>
  // the queries of a script are listed for who runs it, and these aren't of it
  studioContext.run({ studio: true, log: [] }, () => findCanceller(ds, runner));

async function findCanceller(ds: DataSource, runner: QueryRunner): Promise<((text: string) => Promise<unknown>) | null> {
  const { type } = ds.options;
  if (type === "postgres") {
    if (isOnlyConnection(ds, await runner.connect())) return null;
    const [{ pid }] = (await runner.query("SELECT pg_backend_pid() AS pid")) as { pid: number }[];
    // behind a pooler the statement may run on another connection than the one that was asked: never cancel anything else
    return (text) => ds.query("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND left(query, 200) = left($2, 200)", [pid, text]);
  }
  if (type === "mysql" || type === "mariadb") {
    const [{ id }] = (await runner.query("SELECT CONNECTION_ID() AS id")) as { id: unknown }[];
    return () => ds.query(`KILL QUERY ${Number(id)}`);
  }
  return null;
}
