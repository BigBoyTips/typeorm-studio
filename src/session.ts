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
