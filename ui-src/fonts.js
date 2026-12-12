// Copies the Inter variable font (the typeface of the Minimal UI kit) from
// @fontsource-variable/inter into ui/vendor/, and writes ui/vendor/inter.css.
// The fonts are served by Studio itself: its Content-Security-Policy allows no
// third-party origins, so a font CDN would be blocked.
const fs = require("fs");
const path = require("path");

const pkgDir = path.dirname(require.resolve("@fontsource-variable/inter/package.json"));
const vendor = path.join(__dirname, "..", "ui", "vendor");
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));

// index.css holds the upright weight-axis faces (100–900), one per unicode subset.
const css = fs.readFileSync(path.join(pkgDir, "index.css"), "utf8");
for (const old of fs.readdirSync(vendor).filter((f) => /^inter-.*\.woff2$/.test(f))) fs.unlinkSync(path.join(vendor, old));
const files = [];
const out = css.replace(/url\(\.\/files\/([\w.-]+\.woff2)\)/g, (_, file) => {
  fs.copyFileSync(path.join(pkgDir, "files", file), path.join(vendor, file));
  files.push(file);
  return `url(${file})`;
});
fs.writeFileSync(
  path.join(vendor, "inter.css"),
  `/* Inter ${pkg.version}, from ${pkg.name}. SIL Open Font License 1.1: see inter-LICENSE.txt */\n${out}`,
);
fs.copyFileSync(path.join(pkgDir, "LICENSE"), path.join(vendor, "inter-LICENSE.txt"));
console.log(`copied ${files.length} Inter font files`);
