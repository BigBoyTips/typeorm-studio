import type { DataSource, QueryRunner } from "typeorm";

/*
 * What a person runs can change more than data: USE, SET, a lock, a temporary table or an open
 * transaction stay with the connection. In the pool, they would reach the application's own queries
 * later. So such a run gets a connection of its own, which ends with it.
 */

/**
 * Behind a pooler such as PgBouncer (Supabase, Neon and others have one) that gives out its connections by
 * transaction, the server's end of the session doesn't end with ours, and the application gets it next. One message,
 * so that all of it reaches the same connection: the one that was used last, unless others took it in between.
 */
const PG_RESET = "RESET SESSION AUTHORIZATION; RESET ROLE; RESET ALL; SELECT pg_advisory_unlock_all(); DISCARD TEMP";

/**
 * A driver put in the place of node-postgres may have one connection for everything, the application too, and give its
 * pool as the connection, as PGlite's does: to end that is to close the database.
 */
export const isOnlyConnection = (ds: DataSource, conn: unknown) => !!conn && conn === (ds.driver as { master?: unknown }).master;

/** Close a runner's connection (PostgreSQL, MySQL, MariaDB), so releasing it takes it out of the pool. */
export async function endSession(ds: DataSource, runner: QueryRunner): Promise<void> {
  const conn = (runner as unknown as { databaseConnection?: { query?: (sql: string) => Promise<unknown>; end?: () => Promise<unknown>; destroy?: () => void } | null }).databaseConnection;
  if (isOnlyConnection(ds, conn)) return;
  try {
    if (ds.options.type === "postgres" && conn?.query) {
      // a connection that is lost, or still busy with what timed out, isn't waited for
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([conn.query(PG_RESET).catch(() => undefined), new Promise((done) => (timer = setTimeout(done, 2000)))]);
      clearTimeout(timer);
    }
    if (/postgres|cockroach/.test(ds.options.type)) await conn?.end?.();
    else if (/mysql|mariadb/.test(ds.options.type)) conn?.destroy?.();
  } catch {
    // the connection is lost already
  }
}

interface OraclePool {
  getConnection(): Promise<unknown>;
  close(drainTime: number): Promise<unknown>;
}

/**
 * Give a runner an Oracle connection apart from the application's pool, whose driver takes back every
 * connection as it is. It comes from a pool of one that TypeORM makes, so it is set up as the
 * application's are. Call what is returned once the runner is released.
 */
export async function oracleSession(ds: DataSource, runner: QueryRunner): Promise<() => Promise<unknown>> {
  const driver = ds.driver as unknown as { options: { replication?: { master: object }; extra?: object }; createPool(options: object, credentials: object): Promise<OraclePool> };
  const o = driver.options;
  const { poolAlias: _, ...extra } = (o.extra ?? {}) as { poolAlias?: string };
  const pool = await driver.createPool({ ...o, extra: { ...extra, poolMin: 0, poolMax: 1, poolIncrement: 1 } }, { ...(o.replication?.master ?? o) });
  const close = () => pool.close(0).catch(() => undefined);
  try {
    (runner as unknown as { databaseConnection: unknown }).databaseConnection = await pool.getConnection();
  } catch (e) {
    await close();
    throw e;
  }
  return close;
}

export interface MssqlRequest<R> {
  arrayRowMode?: boolean;
  input(name: string, value: unknown): unknown;
  on(event: "info", f: (m: { message: string }) => void): unknown;
  cancel(): void;
  /** The text as a call of sp_executesql, which takes parameters. */
  query(sql: string): Promise<R>;
  /** The text as it is: what it leaves open or creates stays for the next batch. */
  batch(sql: string): Promise<R>;
}

export interface MssqlTransaction {
  begin(): Promise<unknown>;
  rollback(): Promise<unknown>;
}

/** A SQL Server connection apart from the application's pool, signed in the same way. Close it. */
export async function mssqlSession<R>(ds: DataSource) {
  const driver = ds.driver as unknown as {
    mssql: {
      ConnectionPool: new (config: object) => { connect(): Promise<unknown>; close(): Promise<unknown> };
      Transaction: new (pool: unknown) => MssqlTransaction;
      Request: new (parent: unknown) => MssqlRequest<R>;
    };
    master: { config: object };
  };
  const pool = new driver.mssql.ConnectionPool({ ...driver.master.config, pool: { min: 0, max: 1 } });
  await pool.connect();
  return {
    request: (transaction?: MssqlTransaction | null) => new driver.mssql.Request(transaction ?? pool),
    transaction: () => new driver.mssql.Transaction(pool),
    close: () => pool.close().catch(() => undefined),
  };
}
