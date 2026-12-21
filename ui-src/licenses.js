// Writes ui/vendor/LICENSES.txt with the licence of every package bundled into codemirror.js.
const fs = require("fs");
const path = require("path");
// Find a package the way Node does: in node_modules folders walking up from the importer's
// real location. pnpm does not hoist transitive dependencies, so the project root is not enough.
const locate = (name, from) => {
  for (let d = fs.realpathSync(from); ; d = path.dirname(d)) {
    const dir = path.join(d, "node_modules", name);
    if (fs.existsSync(path.join(dir, "package.json"))) return fs.realpathSync(dir);
    if (path.dirname(d) === d) return null;
  }
};
const pkgs = new Map(); // name -> directory
const walk = (name, from) => {
  if (pkgs.has(name)) return;
  const dir = locate(name, from);
  if (!dir) throw new Error(`cannot find ${name} (needed from ${from})`);
  pkgs.set(name, dir);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  Object.keys(pj.dependencies || {}).forEach((dep) => walk(dep, dir));
};
["codemirror", "@codemirror/lang-sql", "@codemirror/lint", "@lezer/highlight", "sql-formatter"].forEach((n) => walk(n, path.join(__dirname, "..")));
const out = ["Third-party code bundled in codemirror.js", "=".repeat(42), ""];
for (const [name, dir] of [...pkgs].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const lic = ["LICENSE", "LICENSE.md", "LICENSE.txt"].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  out.push(`${name}@${pj.version} (${pj.license})`, "-".repeat(40), lic ? fs.readFileSync(lic, "utf8").trim() : "(no licence file)", "");
}
fs.writeFileSync(path.join(__dirname, "..", "ui", "vendor", "LICENSES.txt"), out.join("\n"));
console.log(`wrote licences for ${pkgs.size} packages`);
