// Starts the real CLI (dist/cli.js) with --open and --version. SQLite runs only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const skip = !!process.env.TEST_DB;
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const DS = path.join(__dirname, "fixtures", "open-data-source.js");
const RECORD = path.join(__dirname, "fixtures", "record-url.js");

test("CLI: --version prints the package version", { skip }, () => {
  const r = spawnSync(process.execPath, [CLI, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), require("../package.json").version);
});

test("CLI: --open hands the printed link, token included, to $BROWSER", { skip: skip || process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-open-"));
  const urlOut = path.join(dir, "url.txt");
  // $BROWSER is one program: a small sh script that runs record-url.js (not on Windows, where a .cmd needs a shell)
  const launcher = path.join(dir, "browser");
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${RECORD}" "$1"\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [CLI, "-d", DS, "-p", "0", "--open"], { env: { ...process.env, BROWSER: launcher, URL_OUT: urlOut }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(urlOut) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 100));
    const printed = /is up on (\S+)/.exec(out);
    assert.ok(printed, out);
    assert.match(printed[1], /\?token=[\w-]+$/);
    assert.equal(fs.readFileSync(urlOut, "utf8"), printed[1]);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: BROWSER=none skips opening", { skip }, async () => {
  const child = spawn(process.execPath, [CLI, "-d", DS, "-p", "0", "--no-token", "--open"], { env: { ...process.env, BROWSER: "none" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const deadline = Date.now() + 20000;
  while (!/is up on/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300));
  child.kill();
  assert.match(out, /is up on/);
  assert.doesNotMatch(err, /Couldn't open a browser/);
});
