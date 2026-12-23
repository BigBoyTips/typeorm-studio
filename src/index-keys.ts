import type { QueryRunner } from "typeorm";

/** What the catalog says about one index, or the constraint it is made for. */
export interface IndexKeys {
  /** Its columns, in the order of the index, and the text of what is no column: `lower(name)`. */
  columns: string[];
  /** Columns that it only carries along (`INCLUDE`). */
  include: string[];
  unique: boolean;
  where?: string;
  /** Made for the primary key, a UNIQUE or EXCLUDE constraint, or for none. */
  of: "primary" | "constraint" | null;
}

type Row = { name: string; part: string | null; included?: unknown; uniq?: unknown; cond?: string | null; of?: string | null };

/**
 * The columns of a table's indexes. TypeORM reads them too, but on some databases in the order of the
 * table, which is not that of the index, and leaves out expressions. Empty for a database not known here.
 */
export async function readIndexKeys(runner: QueryRunner, table: { name: string; schema?: string; database?: string }): Promise<Map<string, IndexKeys>> {
  const type = runner.connection.options.type as string;
  if (/sqlite|sqljs/.test(type)) return sqliteKeys(runner, table.name);
  let rows: Row[];
  if (type === "postgres") {
    rows = await runner.query(
      `SELECT i.relname AS name, x.indisunique AS uniq, pg_get_expr(x.indpred, x.indrelid) AS cond, k.n > x.indnkeyatts AS included,
         CASE WHEN x.indkey[k.n - 1] = 0 THEN pg_get_indexdef(x.indexrelid, k.n, true) ELSE a.attname END AS part,
         CASE WHEN x.indisprimary THEN 'primary' WHEN EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.contype IN ('u', 'x')) THEN 'constraint' END AS of
       FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
       JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace s ON s.oid = t.relnamespace
       CROSS JOIN LATERAL generate_series(1, x.indnatts) AS k(n)
       LEFT JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[k.n - 1]
       WHERE t.relname = $1 AND s.nspname = COALESCE($2, current_schema()) ORDER BY i.relname, k.n`,
      [table.name, table.schema ?? null],
    );
  } else if (/mysql|mariadb/.test(type)) {
    // only MySQL 8 has the column EXPRESSION
    const found = (await runner.query("SELECT * FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX", [table.database ?? null, table.name])) as Record<string, unknown>[];
    rows = found.map((r) => ({
      name: String(r.INDEX_NAME),
      part: (r.COLUMN_NAME ?? r.EXPRESSION ?? null) as string | null,
      uniq: !Number(r.NON_UNIQUE),
      of: r.INDEX_NAME === "PRIMARY" ? "primary" : null,
    }));
  } else if (type === "mssql") {
    const at = table.database ? `[${table.database.replace(/]/g, "]]")}].` : "";
    rows = await runner.query(
      `SELECT i.name, c.name AS part, k.is_included_column AS included, i.is_unique AS uniq, i.filter_definition AS cond,
         CASE WHEN i.is_primary_key = 1 THEN 'primary' WHEN i.is_unique_constraint = 1 THEN 'constraint' END AS [of]
       FROM ${at}sys.indexes i JOIN ${at}sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id
       JOIN ${at}sys.columns c ON c.object_id = k.object_id AND c.column_id = k.column_id
       JOIN ${at}sys.objects t ON t.object_id = i.object_id JOIN ${at}sys.schemas s ON s.schema_id = t.schema_id
       WHERE t.name = @0 AND s.name = COALESCE(@1, SCHEMA_NAME()) AND i.name IS NOT NULL AND (k.key_ordinal > 0 OR k.is_included_column = 1)
       ORDER BY i.name, k.is_included_column, k.key_ordinal, k.index_column_id`,
      [table.name, table.schema ?? null],
    );
  } else return new Map();
  const keys = new Map<string, IndexKeys>();
  for (const r of rows) {
    const k = keys.get(r.name) ?? { columns: [], include: [], unique: !!r.uniq, ...(r.cond ? { where: r.cond } : {}), of: (r.of ?? null) as IndexKeys["of"] };
    keys.set(r.name, k);
    (r.included ? k.include : k.columns).push(r.part ?? "(expression)");
  }
  return keys;
}

async function sqliteKeys(runner: QueryRunner, table: string): Promise<Map<string, IndexKeys>> {
  const quoted = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const keys = new Map<string, IndexKeys>();
  const columns = (await runner.query(`PRAGMA table_info(${quoted(table)})`)) as { name: string; pk: number }[];
  const primary = columns.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
  if (primary.length) keys.set("", { columns: primary.map((c) => c.name), include: [], unique: true, of: "primary" });
  const made = (await runner.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE", [table])) as { name: string; sql: string | null }[];
  for (const { name, sql } of made) {
    if (!sql) continue; // SQLite's own, for a constraint
    const parts = (await runner.query(`PRAGMA index_info(${quoted(name)})`)) as { name: string | null }[];
    const { texts, where } = readCreateIndex(sql);
    keys.set(name, { columns: parts.map((p, i) => p.name ?? texts[i] ?? "(expression)"), include: [], unique: /^\s*CREATE\s+UNIQUE\b/i.test(sql), ...(where ? { where } : {}), of: null });
  }
  return keys;
}

/** What SQLite tells only in the text of a CREATE INDEX: the expressions, and the condition after them. */
export function readCreateIndex(sql: string): { texts: string[]; where?: string } {
  const texts: string[] = [];
  let depth = 0, start = 0;
  // strings and quoted names are stepped over whole
  for (const m of sql.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|[(),]/g)) {
    if (m[0] === "(") {
      if (++depth === 1) start = m.index + 1;
    } else if ((m[0] === ")" && --depth === 0) || (m[0] === "," && depth === 1)) {
      texts.push(sql.slice(start, m.index).trim());
      start = m.index + 1;
      if (m[0] === ")") break;
    }
  }
  return { texts, where: /^\s*WHERE\s+([\s\S]+)$/i.exec(sql.slice(start))?.[1].trim() };
}
