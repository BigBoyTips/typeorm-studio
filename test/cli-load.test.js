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

test("a TypeScript data source of an ES module project loads, with its entity globs", { skip }, () => {
  // inside this package, so that its tsx and typeorm are found
  const dir = fs.mkdtempSync(path.join(__dirname, "esm-"));
  try {
    const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
    put("package.json", '{ "type": "module" }');
    put("tsconfig.json", '{ "compilerOptions": { "module": "es2022", "target": "es2022", "moduleResolution": "node", "allowSyntheticDefaultImports": true, "skipLibCheck": true, "experimentalDecorators": true } }');
    put("user.entity.ts", 'import { Column, Entity, PrimaryColumn } from "typeorm";\n@Entity()\nexport class User {\n  @PrimaryColumn("int") id!: number;\n  @Column("varchar") name!: string;\n}\n');
    put("data-source.ts", 'import path from "path";\nimport { fileURLToPath } from "url";\nimport { DataSource } from "typeorm";\nimport { User } from "./user.entity.js";\nconst here = path.dirname(fileURLToPath(import.meta.url));\nconst database: string = await Promise.resolve(":memory:");\nexport const AppDataSource = new DataSource({ type: "better-sqlite3", database, entities: [here + "/*.entity.ts"] });\nif (User.name !== "User") throw new Error("not loaded");\n');
    put("wrong.ts", 'throw new Error("no luck");\n');
    const file = path.join(dir, "data-source.ts");
    // stops once Studio says that it is up
    const script = `process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); process.exit(); }; require(${JSON.stringify(CLI)});`;
    const load = (f) => spawnSync(process.execPath, ["-e", script, "-", "-d", f, "--no-token", "-p", "0"], { cwd: dir, encoding: "utf8", timeout: 30000 }); // tsx reads the tsconfig.json there
    const r = load(file);
    assert.match(r.stdout, /is up on http.*\(1 entities, better-sqlite3\)/, r.stderr);
    assert.match(load(path.join(dir, "wrong.ts")).stderr, /Could not load .*wrong\.ts: no luck/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
