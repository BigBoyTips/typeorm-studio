// Bundled to ui/vendor/codemirror.js (npm run build:ui) so the UI needs no build step at runtime.
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState, Compartment, Prec } from "@codemirror/state";
import { sql, PostgreSQL, MySQL, MariaSQL, SQLite, MSSQL, PLSQL, StandardSQL } from "@codemirror/lang-sql";
import { linter, lintGutter, forceLinting } from "@codemirror/lint";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { formatDialect, postgresql, mysql, mariadb, sqlite, transactsql, plsql, sql as standardFormat } from "sql-formatter";

const dialects = { postgresql: PostgreSQL, mysql: MySQL, mariadb: MariaSQL, sqlite: SQLite, mssql: MSSQL, oracle: PLSQL, standard: StandardSQL };
// only these dialects are bundled (imported one by one so the others are left out)
const formatDialects = { postgresql, mysql, mariadb, sqlite, mssql: transactsql, oracle: plsql, standard: standardFormat };

// the dialects' own, and Studio's :name placeholders. SQLite and Oracle have those anyway; PostgreSQL's
// formatter takes them as they are, and would read the :b of a[a:b] as one
const paramTypes = {
  mssql: { named: ["@", ":"], quoted: ["@"] },
  ...Object.fromEntries(["mysql", "mariadb", "standard"].map((d) => [d, { positional: true, named: [":"] }])),
};

/**
 * Lay SQL out on several lines in the database's dialect; keyword case and comments are kept.
 * Throws on SQL the formatter can't parse. `sections` splits a script at the lines that mean something to
 * the program that runs it (GO, a slash, DELIMITER) into { text, keep }: those lines stay on their own.
 */
function formatSql(text, dialect, sections) {
  const options = { dialect: formatDialects[dialect] || standardFormat, tabWidth: 2, keywordCase: "preserve", linesBetweenQueries: 1 };
  if (paramTypes[dialect]) options.paramTypes = paramTypes[dialect];
  if (!sections) return formatDialect(text, options);
  return sections(text).filter((s) => s.text.trim()).map((s) => (s.keep ? s.text : formatDialect(s.text, options))).join("\n");
}

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--cm-keyword)", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--cm-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--cm-number)" },
  { tag: tags.comment, color: "var(--cm-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.standard(tags.name)], color: "var(--cm-type)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--muted)" },
  { tag: tags.special(tags.name), color: "var(--cm-type)" },
]);

const theme = EditorView.theme({
  "&": { backgroundColor: "var(--bg-2)", color: "var(--fg)", fontSize: "13px", height: "100%" },
  ".cm-content": { caretColor: "var(--fg)" },
  ".cm-gutters": { backgroundColor: "var(--bg-2)", color: "var(--muted)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--accent) 25%, transparent) !important" },
  ".cm-tooltip": { backgroundColor: "var(--bg)", color: "var(--fg)", border: "1px solid var(--border)", borderRadius: "6px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent)", color: "var(--accent-fg)" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--sans)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--sans)" },
  // the stock completion icons and fold arrow are symbols Inter doesn't have
  ".cm-completionIcon": { display: "none" },
  ".cm-foldGutter span[title='Fold line']": { fontSize: "0" },
  ".cm-foldGutter span[title='Fold line']::before": { content: "'›'", fontSize: "13px", display: "inline-block", transform: "rotate(90deg)" },
});

/**
 * createSqlEditor(parent, { doc, dialect, schema, defaultTable, onRun, onChange, readOnly, lint, sections })
 * lint: async (sql) => [{ from, to, message, severity }]
 */
function createSqlEditor(parent, opts) {
  const lang = new Compartment();
  const langFor = (dialect, schema) =>
    sql({ dialect: dialects[dialect] || StandardSQL, schema: schema || {}, upperCaseKeywords: false });
  const run = () => { opts.onRun && opts.onRun(); return true; };
  let dialectNow = opts.dialect;
  // the selection if there is one, else the whole script; one undo step puts it back
  const format = () => {
    if (view.state.readOnly) return false;
    const s = view.state.selection.main;
    const from = s.empty ? 0 : s.from, to = s.empty ? view.state.doc.length : s.to;
    const text = view.state.sliceDoc(from, to);
    if (!text.trim()) return true;
    const out = formatSql(text, dialectNow, opts.sections);
    if (out !== text) view.dispatch({ changes: { from, to, insert: out }, selection: s.empty ? undefined : { anchor: from, head: from + out.length }, userEvent: "format" });
    return true;
  };
  const formatKey = () => { try { format(); } catch (e) { opts.onFormatError && opts.onFormatError(e); } return true; };
  const extensions = [
    basicSetup,
    Prec.highest(keymap.of([{ key: "Mod-Enter", run, preventDefault: true }, { key: "Shift-Alt-f", run: formatKey, preventDefault: true }])),
    lang.of(langFor(opts.dialect, opts.schema)),
    syntaxHighlighting(highlight),
    theme,
    EditorView.lineWrapping,
  ];
  if (opts.readOnly) extensions.push(EditorState.readOnly.of(true));
  if (opts.onChange) extensions.push(EditorView.updateListener.of((u) => { if (u.docChanged) opts.onChange(); }));
  if (opts.lint) {
    extensions.push(lintGutter(), linter(async (view) => {
      const text = view.state.doc.toString();
      if (!text.trim()) return [];
      try {
        const diags = await opts.lint(text);
        if (view.state.doc.toString() !== text) return [];
        const len = view.state.doc.length;
        return diags.map((d) => ({ ...d, from: Math.min(d.from, len), to: Math.min(Math.max(d.to, d.from + 1), len) }));
      } catch { return []; }
    }, { delay: 600 }));
  }
  const view = new EditorView({ parent, state: EditorState.create({ doc: opts.doc || "", extensions }) });
  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    replace: (from, to, text) => view.dispatch({ changes: { from, to, insert: text } }),
    getSelection: () => { const s = view.state.selection.main; return view.state.sliceDoc(s.from, s.to); },
    focus: () => view.focus(),
    setSchema: (dialect, schema) => { dialectNow = dialect; view.dispatch({ effects: lang.reconfigure(langFor(dialect, schema)) }); },
    /** Format the selection, or the whole script. Throws if the SQL can't be parsed. */
    format,
    relint: () => forceLinting(view),
  };
}

window.StudioCM = { createSqlEditor, formatSql };
