import type { StudioRequest } from "./types";
import { StudioError } from "./adapter";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deeper than any filter built in the UI, and far from what would exhaust the stack. */
const MAX_FILTER_DEPTH = 50;

function checkFilter(f: unknown, depth = 0): void {
  if (!isObject(f)) throw new StudioError("A filter must be an object with a `kind`");
  if (f.kind === "FilterGroup") {
    if (!Array.isArray(f.filters)) throw new StudioError("A filter group needs a `filters` list");
    if (depth >= MAX_FILTER_DEPTH) throw new StudioError(`Filter groups can be nested ${MAX_FILTER_DEPTH} deep at most`);
    for (const x of f.filters) checkFilter(x, depth + 1);
  } else if (depth === 0) {
    throw new StudioError("`filter` must be a filter group: { kind: \"FilterGroup\", filters: [] }");
  } else if (f.kind === "SqlFilter") {
    if (typeof f.sql !== "string") throw new StudioError("A SQL filter needs its expression as text in `sql`");
  } else if (f.kind === "ColumnFilter") {
    if (typeof f.column !== "string" || typeof f.operator !== "string") throw new StudioError("A column filter needs a `column` and an `operator`");
  } else {
    throw new StudioError(`Unknown filter kind "${String(f.kind).slice(0, 40)}"`);
  }
}

const isStrings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The texts a procedure can't do without. */
const TEXTS: [string, RegExp][] = [
  ["table", /^(query|view-sql|export|insert|update|delete|save|rows-sql|table-structure|column-stats|table-ddl)$/],
  ["column", /^column-stats$/],
  ["sql", /^(raw|sql-lint|sql-explain|db-object-save)$/],
];

/**
 * Checks the shape of a request before anything uses it, so a mistake in a script or a damaged link
 * is answered with what is wrong and not with "x is not iterable". Names and values are checked
 * where they are used, against the entity metadata.
 */
export function checkRequest(req: StudioRequest): void {
  if (!isObject(req)) throw new StudioError("A request must be a JSON object with a `procedure`");
  const r = req as Record<string, unknown>;
  const has = (key: string) => r[key] !== undefined && r[key] !== null;
  // only where they are used: what a procedure doesn't know is ignored
  const procedure = String(r.procedure);
  for (const [key, where] of TEXTS) if (where.test(procedure) && typeof r[key] !== "string") throw new StudioError(`\`${key}\` must be text`);
  if (procedure === "insights" && has("sort") && typeof r.sort !== "string") throw new StudioError("`sort` must be text");
  if (has("filter")) checkFilter(r.filter);
  if (has("search") && typeof r.search !== "string") throw new StudioError("`search` must be text");
  if (has("joins") && !isStrings(r.joins)) throw new StudioError("`joins` must be a list of column paths, such as [\"author.name\"]");
  if (has("tables") && !isStrings(r.tables)) throw new StudioError("`tables` must be a list of entity names");
  if (has("sortOrder") && !(Array.isArray(r.sortOrder) && r.sortOrder.every((s) => isObject(s) && typeof s.column === "string"))) {
    throw new StudioError("`sortOrder` must be a list such as [{ column: \"id\", direction: \"asc\" }]");
  }
  if (has("asLoaded") && typeof r.asLoaded !== "boolean") throw new StudioError("`asLoaded` must be true or false");
  if (has("timeZone") && typeof r.timeZone !== "string") throw new StudioError("`timeZone` must be a name such as \"Europe/Paris\" or \"UTC\"");
  if (has("withDeleted") && typeof r.withDeleted !== "boolean") throw new StudioError("`withDeleted` must be true or false");
  const save = r.procedure === "save";
  if ((["insert", "delete", "rows-sql"].includes(String(r.procedure)) || (save && has("rows"))) && !(Array.isArray(r.rows) && r.rows.every(isObject))) {
    throw new StudioError("`rows` must be a list of objects");
  }
  if (save && has("deletes") && !(Array.isArray(r.deletes) && r.deletes.every(isObject))) throw new StudioError("`deletes` must be a list of objects");
  if ((r.procedure === "insert" || save) && has("existing") && r.existing !== "update") throw new StudioError('`existing` can only be "update"');
  if ((r.procedure === "update" || (save && has("updates"))) && !(Array.isArray(r.updates) && r.updates.every((u) => isObject(u) && isObject(u.row) && isObject(u.changes)))) {
    throw new StudioError("`updates` must be a list of { row, changes }");
  }
}
