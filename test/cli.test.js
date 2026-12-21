// Starts the real CLI (dist/cli.js). SQLite runs only: the CLI is the same for every database.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");

const skip = !!process.env.TEST_DB;
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const DS = path.join(__dirname, "fixtures", "memory-data-source.js");

/** Runs the CLI until it says it is up (then stops it) or exits. */
function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "-d", DS, "--no-token", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI did not start or exit\n${out}\n${err}`)); }, 20000);
    child.stdout.on("data", (c) => {
      out += c;
      const up = /is up on http:\/\/[^:]+:(\d+)\//.exec(out);
      if (up) { child.kill(); finish({ up: true, port: Number(up[1]), out, err }); }
    });
    child.stderr.on("data", (c) => (err += c));
    child.on("exit", (code) => finish({ up: false, code, out, err }));
    child.on("error", reject);
  });
}

/** Holds a port on 127.0.0.1; resolves null if something else already has it. */
function hold(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(null));
    s.listen(port, "127.0.0.1", () => resolve(s));
  });
}

test("CLI: a port given with -p that is taken is a clear error", { skip }, async () => {
  const s = await hold(0);
  const port = s.address().port;
  try {
    const r = await runCli(["-p", String(port)]);
    assert.equal(r.up, false);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`Port ${port} is already in use\\. Pick another with -p, or -p 0`));
  } finally {
    s.close();
  }
});

test("CLI: -p must be a port number", { skip }, async () => {
  for (const bad of ["abc", "70000", "-1"]) {
    const r = await runCli(["-p", bad]);
    assert.equal(r.code, 1, bad);
    assert.match(r.err, /--port takes a number from 0 to 65535/, bad);
  }
});

test("CLI: without -p, a taken default port moves Studio to the next free one", { skip }, async () => {
  const s = await hold(5555); // null when another program already has it: the same situation
  try {
    const r = await runCli([]);
    assert.equal(r.up, true, r.err);
    assert.ok(r.port > 5555 && r.port < 5565, String(r.port));
    assert.match(r.out, new RegExp(`Port 5555 is in use, so Studio took ${r.port}\\.`));
  } finally {
    s?.close();
  }
});

test("CLI: -p 0 takes any free port", { skip }, async () => {
  const r = await runCli(["-p", "0"]);
  assert.equal(r.up, true, r.err);
  assert.ok(r.port > 0);
  assert.doesNotMatch(r.out, /is in use/);
});
