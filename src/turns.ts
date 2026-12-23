import type { DataSource } from "typeorm";
import { StudioError } from "./adapter";

/*
 * TypeORM gives every caller the same SQLite connection. Two transactions at once then run inside
 * each other: both fail, and TypeORM's count of open transactions stays wrong, so every later save
 * fails too, the application's included. So work that writes takes turns on such a connection.
 */

const SHARED = /sqlite|sqljs|capacitor|cordova|expo|nativescript|react-native/;
const WAIT_MS = 5_000;

const last = new WeakMap<DataSource, Promise<unknown>>();

/** Run `work` once the work before it on this data source is done. Databases with a pool don't wait. */
export function inTurn<T>(ds: DataSource, work: () => Promise<T>): Promise<T> {
  if (!SHARED.test(String(ds.options.type))) return work();
  const turn = (last.get(ds) ?? Promise.resolve()).then(async () => {
    await ownTransactionOver(ds);
    return work();
  });
  last.set(ds, turn.catch(() => undefined));
  return turn;
}

/** The application's own transaction: Studio's work would become part of it, and go when it is rolled back. */
async function ownTransactionOver(ds: DataSource) {
  const runner = ds.createQueryRunner() as unknown as { isTransactionActive: boolean; databaseConnection?: { inTransaction?: boolean } };
  const open = () => runner.isTransactionActive || runner.databaseConnection?.inTransaction === true;
  for (const until = Date.now() + WAIT_MS; open(); ) {
    if (Date.now() > until) throw new StudioError("The application has a transaction open on its SQLite connection. Try again once it is done.");
    await new Promise((r) => setTimeout(r, 10));
  }
}
