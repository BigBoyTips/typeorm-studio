// The CLI's messages when the database can't be reached or no entities load.
// Runs with the SQLite suite only: it starts the real CLI, which doesn't depend on TEST_DB.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const skip = process.env.TEST_DB && process.env.TEST_DB !== "sqlite" ? "runs with the SQLite suite" : false;
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const TYPEORM = JSON.stringify(require.resolve("typeorm"));
let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-cli-"));
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), `const { DataSource } = require(${TYPEORM});\n${body}\n`);
  // port 1 is never listening: the connection is refused at once
  write("refused.js", `exports.ds = new DataSource({ type: "postgres", host: "127.0.0.1", port: 1, username: "u", password: "p", database: "d" });`);
  write("url.js", `exports.ds = new DataSource({ type: "postgres", url: "postgres://me:s3cret-pw@127.0.0.1:1/app" });`);
  // what "localhost" gives when both ::1 and 127.0.0.1 refuse: an AggregateError with no message
  write("aggregate.js", `class Both extends DataSource { async initialize() { throw new AggregateError([new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")]); } }
exports.ds = new Both({ type: "postgres", host: "localhost", port: 5432 });`);
  write("no-entities.js", `exports.ds = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: ["nowhere/**/*.entity.js"] });`);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs the CLI until it exits, or until it says it is up (then stops it). */
function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "-d", path.join(dir, file), "-p", "0", "--no-token"], { cwd: dir });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; if (/is up on/.test(out)) child.kill(); });
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => resolve({ code, out, err: err.trim() }));
  });
}

test("a refused connection names the database and asks if it is running", { skip }, async () => {
  const r = await run("refused.js");
  assert.equal(r.code, 1);
  assert.match(r.err, /^Could not connect to postgres at 127\.0\.0\.1:1: .*ECONNREFUSED.* \(is the database server running\?\)$/);
});

test("a connection URL is shown without its password", { skip }, async () => {
  const r = await run("url.js");
  assert.equal(r.code, 1);
  assert.match(r.err, /at postgres:\/\/me:\*\*\*@127\.0\.0\.1:1\/app:/);
  assert.doesNotMatch(r.err, /s3cret-pw/);
});

test("an AggregateError (no message of its own) shows its inner errors", { skip }, async () => {
  const r = await run("aggregate.js");
  assert.equal(r.code, 1);
  assert.equal(r.err, "Could not connect to postgres at localhost:5432: connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432 (is the database server running?)");
});

test("no entities: a warning names the pattern and the directory it was resolved from", { skip }, async () => {
  const r = await run("no-entities.js");
  assert.match(r.out, /is up on .*\(0 entities/);
  assert.ok(r.err.includes(`"nowhere/**/*.entity.js" matched no files`), r.err);
  assert.ok(r.err.includes(fs.realpathSync(dir)) || r.err.includes(dir), r.err);
});
