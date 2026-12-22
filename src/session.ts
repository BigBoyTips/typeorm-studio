import type { DataSource, QueryRunner } from "typeorm";

/*
 * What a person runs can change more than data: USE, SET, a lock, a temporary table or an open
 * transaction stay with the connection. In the pool, they would reach the application's own queries
 * later. So such a run gets a connection of its own, which ends with it.
 */

/** Close a runner's connection (PostgreSQL, MySQL, MariaDB), so releasing it takes it out of the pool. */
export async function endSession(ds: DataSource, runner: QueryRunner): Promise<void> {
  const conn = (runner as unknown as { databaseConnection?: { end?: () => Promise<unknown>; destroy?: () => void } | null }).databaseConnection;
  try {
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
