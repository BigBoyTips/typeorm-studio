// The CLI's messages when the data-source file can't be loaded (SQLite runs only: the CLI is the same for every database).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const skip = process.env.TEST_DB && process.env.TEST_DB !== "sqlite" ? "CLI tests run with the SQLite suite" : false;
const CLI = path.join(__dirname, "..", "dist", "cli.js");

function run(file) {
  const r = spawnSync(process.execPath, [CLI, "-d", file, "--no-token", "-p", "0"], { encoding: "utf8", timeout: 20000 });
  return { code: r.status, out: (r.stderr + r.stdout).trim() };
}

test("data-source files that can't be loaded get a one-line reason", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-"));
  try {
    const put = (name, text) => (fs.writeFileSync(path.join(dir, name), text), path.join(dir, name));

    let r = run(path.join(dir, "missing.js"));
    assert.equal(r.code, 1);
    assert.match(r.out, /^Data source file not found: .*missing\.js \(looked for /);
    assert.doesNotMatch(r.out, /Require stack/);

    r = run(put("syntax.js", "module.exports = {\n"));
    assert.equal(r.code, 1);
    assert.match(r.out, /^Could not load .*syntax\.js: SyntaxError: Unexpected end of input \(at .*syntax\.js:2\)$/);

    r = run(put("needs.js", 'require("some-missing-package-xyz");\n'));
    assert.equal(r.code, 1);
    assert.match(r.out, /it needs "some-missing-package-xyz", which is not installed or not found \(required from .*needs\.js\)/);

    r = run(put("throws.js", 'throw new TypeError("config.port is undefined");\n'));
    assert.equal(r.code, 1);
    assert.match(r.out, /^Could not load .*throws\.js: TypeError: config\.port is undefined$/);

    r = run(put("empty.js", "module.exports = { notADataSource: 1 };\n"));
    assert.equal(r.code, 1);
    assert.match(r.out, /empty\.js does not export a DataSource/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
