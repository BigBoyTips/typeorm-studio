/** A detail can hold a whole value, or name every object that depends on another. */
const LONGEST = 1000;

/** What node-postgres has beside the message of the server's error. */
interface PgError {
  severity?: unknown;
  detail?: unknown;
  hint?: unknown;
}

/**
 * The message of an error as the database gives it, without the name of the driver's class in front. PostgreSQL has
 * the half that helps beside it: which key exists already, or which column was perhaps meant.
 */
export function databaseMessage(e: unknown): string {
  const err = e as (Error & { driverError?: PgError }) | null;
  let message = String(err?.message ?? e).replace(/^(SQLITE_ERROR|SqliteError|ER_[A-Z_]+): /, "");
  if (err?.name === "QueryFailedError") message = message.replace(/^(Request)?Error: /, "");
  const from = (err?.driverError ?? err) as PgError | null;
  if (typeof from?.severity !== "string") return message;
  for (const more of [from.detail, from.hint]) {
    // "Failing row contains (1, null, …)" is what was just typed, and as long as the row
    if (typeof more !== "string" || !more || /^Failing row contains/.test(more) || message.includes(more)) continue;
    message += `${/[.!?]$/.test(message) ? "" : "."} ${more.length > LONGEST ? `${more.slice(0, LONGEST)}…` : more}`;
  }
  return message;
}
