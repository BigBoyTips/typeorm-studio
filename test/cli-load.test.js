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
    assert.match(r.stdout, /is up on http.*\(1 entity, better-sqlite3\)/, r.stderr);
    assert.match(load(path.join(dir, "wrong.ts")).stderr, /Could not load .*wrong\.ts: no luck/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a data source that its file initializes itself, a promise of one, and a module with top-level await load", { skip }, () => {
  // inside this package, so that its typeorm is found
  const dir = fs.mkdtempSync(path.join(__dirname, "own-"));
  try {
    const put = (name, text) => (fs.writeFileSync(path.join(dir, name), text), path.join(dir, name));
    const make = `new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true } } })] })`;
    const typeorm = `const { DataSource, EntitySchema } = require("typeorm");\n`;
    // stops once Studio says that it is up; a driver that takes its time to connect, as one over the network does
    const script = `const { BetterSqlite3Driver: D } = require("typeorm/driver/better-sqlite3/BetterSqlite3Driver"); const c = D.prototype.connect; D.prototype.connect = async function () { await new Promise((r) => setTimeout(r, 50)); return c.call(this); };
      process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); if (/is up/.test(a[0])) process.exit(); }; require(${JSON.stringify(CLI)});`;
    const load = (file) => spawnSync(process.execPath, ["-e", script, "-", "-d", file, "--no-token", "-p", "0"], { cwd: __dirname, encoding: "utf8", timeout: 20000 });
    const files = [
      put("starts.js", `${typeorm}const ds = ${make};\nds.initialize().then(() => console.log("connected"));\nmodule.exports.AppDataSource = ds;\n`),
      put("promise.js", `${typeorm}module.exports = Promise.resolve(${make});\n`),
      put("named.js", `${typeorm}exports.AppDataSource = (async () => ${make})();\n`),
      put("awaits.mjs", `import { DataSource, EntitySchema } from "typeorm";\nconst ds = ${make};\nawait ds.initialize();\nexport default ds;\n`),
    ];
    for (const file of files) {
      const r = load(file);
      assert.match(r.stdout, /is up on http.*\(1 entity, better-sqlite3\)/, `${file}: ${r.stderr}`);
    }
    const failed = load(put("fails.js", `module.exports = Promise.reject(new Error("the vault is closed"));\n`));
    assert.match(failed.stderr, /^Could not load .*fails\.js: the vault is closed$/m);
    assert.match(load(dir).stderr, /is a folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("with ts-node, the paths of tsconfig.json lead to the project's files, and never past a package", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-paths-"));
  try {
    const put = (name, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    };
    const link = (name) => fs.symlinkSync(fs.realpathSync(path.join(__dirname, "..", "node_modules", name)), path.join(dir, "node_modules", name), "junction");
    // stand-ins for the two packages, with the parts that Studio uses
    const typescript = JSON.stringify(require.resolve("typescript"));
    put("node_modules/ts-node/register.js", `const ts = require(${typescript}); require.extensions[".ts"] = (m, f) => m._compile(ts.transpileModule(require("fs").readFileSync(f, "utf8"), { compilerOptions: { module: "commonjs", target: "es2022", experimentalDecorators: true, esModuleInterop: true } }).outputText, f);`);
    put("node_modules/tsconfig-paths/index.js", `const path = require("path"), fs = require("fs");
      exports.loadConfig = (cwd) => ({ resultType: "success", absoluteBaseUrl: path.join(cwd, "src"), paths: { "@app/*": ["*"] } });
      exports.createMatchPath = (base) => (name) => [name.replace(/^@app\\//, ""), name].map((n) => path.join(base, n)).find((f) => fs.existsSync(f + ".ts") || fs.existsSync(f + "/index.ts"));`);
    for (const name of ["typeorm", "better-sqlite3"]) link(name);
    put("src/typeorm/index.ts", 'throw new Error("this is not the package");');
    put("src/users/user.entity.ts", 'import { Column, Entity, PrimaryColumn } from "typeorm";\n@Entity()\nexport class User {\n  @PrimaryColumn("int") id!: number;\n  @Column("varchar") name!: string;\n}\n');
    put("src/users/role.entity.ts", 'import { Entity, ManyToOne, PrimaryColumn } from "typeorm";\nimport { User } from "@app/users/user.entity";\n@Entity()\nexport class Role {\n  @PrimaryColumn("int") id!: number;\n  @ManyToOne(() => User) user!: User;\n}\n');
    put("src/data-source.ts", 'import { DataSource } from "typeorm";\nimport { User } from "users/user.entity";\nif (!User) throw new Error("no user");\nexport const AppDataSource = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [__dirname + "/users/*.entity.ts"] });\n');
    const script = `process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); process.exit(); }; require(${JSON.stringify(CLI)});`;
    const load = () => spawnSync(process.execPath, ["-e", script, "-", "-d", "src/data-source.ts", "--no-token", "-p", "0"], { cwd: dir, encoding: "utf8", timeout: 30000 });
    let r = load();
    assert.match(r.stdout, /is up on http.*\(2 entities, better-sqlite3\)/, r.stderr);

    // an entity that fails is no matter of the connection
    put("src/users/wrong.entity.ts", 'throw new Error("no luck");');
    assert.match(load().stderr, /^Connected to better-sqlite3, but the data source could not start: no luck$/m);

    fs.rmSync(path.join(dir, "node_modules/tsconfig-paths"), { recursive: true });
    assert.match(load().stderr, /it needs "users\/user\.entity", which is not installed or not found .*install `tsconfig-paths` in the project/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TypeScript 7, which ts-node can't compile with: version 6 is used when it is there, else the message says what to do", { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-ts7-"));
  try {
    const put = (name, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    };
    // stand-ins: that TypeScript has its version only, and ts-node fails with it as soon as it starts
    const compile = (metadata) => `const file = require("fs").readFileSync(f, "utf8"); m._compile(ts.transpileModule(file, { compilerOptions: { module: "commonjs", target: "es2022", experimentalDecorators: true, emitDecoratorMetadata: ${metadata} } }).outputText, f);`;
    const typescript = `require(${JSON.stringify(require.resolve("typescript"))})`;
    put("node_modules/typescript/index.js", 'exports.version = "7.1.2";');
    put("node_modules/ts-node/register.js", `const ts = require(process.env.TS_NODE_COMPILER || "typescript"); if (!ts.sys) throw new TypeError("Cannot read properties of undefined (reading 'fileExists')"); require.extensions[".ts"] = (m, f) => { ${compile(true)} };`);
    for (const name of ["typeorm", "better-sqlite3"]) fs.symlinkSync(fs.realpathSync(path.join(__dirname, "..", "node_modules", name)), path.join(dir, "node_modules", name), "junction");
    const reflect = JSON.stringify(require.resolve("reflect-metadata", { paths: [fs.realpathSync(path.join(__dirname, "..", "node_modules", "typeorm"))] }));
    const source = (type) => put("data-source.ts", `import ${reflect};\nimport { Column, DataSource, Entity, PrimaryColumn } from "typeorm";\n@Entity()\nclass User {\n  @PrimaryColumn("int") id!: number;\n  @Column(${type}) name!: string;\n}\nexport const ds = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [User] });\n`);
    source("");
    const script = `process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); process.exit(); }; require(${JSON.stringify(CLI)});`;
    const env = { ...process.env };
    delete env.TS_NODE_COMPILER;
    const load = () => spawnSync(process.execPath, ["-e", script, "-", "-d", "data-source.ts", "--no-token", "-p", "0"], { cwd: dir, encoding: "utf8", timeout: 30000, env });
    let r = load();
    assert.match(r.stderr, /^ts-node can't compile data-source\.ts with TypeScript 7\.1\.2\. Install `@typescript\/typescript6` next to it/m, r.stdout);

    // tsx needs no TypeScript, and passes on no types
    put("node_modules/tsx/cjs.js", `const ts = ${typescript}; require.extensions[".ts"] = (m, f) => { ${compile(false)} };`);
    r = load();
    assert.match(r.stderr, /Column type for User#name is not defined\. Loaded with tsx, columns need their type, .* Or install `ts-node` with `@typescript\/typescript6`/, r.stdout);
    source('"varchar"');
    assert.match(load().stdout, /is up on http.*\(1 entity, better-sqlite3\)/);

    source("");
    put("node_modules/@typescript/typescript6/index.js", `module.exports = ${typescript};`);
    r = load();
    assert.match(r.stdout, /is up on http.*\(1 entity, better-sqlite3\)/, r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("opening a database leaves its schema and its rows as they are, whatever the data source is set to", { skip }, () => {
  // inside this package, so that its typeorm is found
  const dir = fs.mkdtempSync(path.join(__dirname, "own-"));
  const Database = require("better-sqlite3");
  try {
    const file = path.join(dir, "data.db");
    const db = new Database(file);
    db.exec("CREATE TABLE p (id integer PRIMARY KEY NOT NULL, old text); INSERT INTO p VALUES (1, 'precious'); CREATE TABLE theirs (a text); INSERT INTO theirs VALUES ('x')");
    const state = () => JSON.stringify([db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(), db.prepare("SELECT * FROM p").all(), db.prepare("SELECT * FROM theirs").all()]);
    const before = state();
    const script = `process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); if (/off in Studio/.test(a[0])) process.exit(); }; require(${JSON.stringify(CLI)});`;
    const load = (name, options, own) => {
      fs.writeFileSync(path.join(dir, name), `const { DataSource, EntitySchema } = require("typeorm");
        class Late { async up(r) { await r.query("CREATE TABLE late (a text)"); } async down() {} }
        Object.defineProperty(Late, "name", { value: "Late1700000000000" });
        const ds = new DataSource({ type: "better-sqlite3", database: ${JSON.stringify(file)}, migrations: [Late], ${options}, entities: [new EntitySchema({ name: "P", columns: { id: { type: Number, primary: true }, extra: { type: String, nullable: true } } })] });
        ${own ? "ds.initialize();" : ""} module.exports = ds;`);
      return spawnSync(process.execPath, ["-e", script, "-", "-d", path.join(dir, name), "--no-token", "-p", "0"], { cwd: __dirname, encoding: "utf8", timeout: 20000 });
    };
    for (const own of [false, true]) {
      let r = load(`sync${own}.js`, "synchronize: true", own);
      assert.match(r.stdout, /^`synchronize` of the data source is off in Studio, .*Schema drift/m, r.stderr);
      assert.equal(state(), before);
      r = load(`drop${own}.js`, "dropSchema: true, migrationsRun: true", own);
      assert.match(r.stdout, /^`dropSchema` and `migrationsRun` of the data source are off/m, r.stderr);
      assert.equal(state(), before);
    }
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a SQLite file that wasn't there is named, with the folder its path starts from", { skip }, () => {
  // inside this package, so that its typeorm is found
  const dir = fs.mkdtempSync(path.join(__dirname, "own-"));
  try {
    const file = path.join(dir, "data-source.js");
    fs.writeFileSync(file, 'const { DataSource } = require("typeorm");\nmodule.exports = new DataSource({ type: "better-sqlite3", database: process.env.STUDIO_TEST_DB, entities: [] });\n');
    const script = `process.argv.splice(1, 1, ${JSON.stringify(CLI)}); const log = console.log; console.log = (...a) => { log(...a); setTimeout(process.exit, 50); }; require(${JSON.stringify(CLI)});`;
    const load = (db) => spawnSync(process.execPath, ["-e", script, "-", "-d", file, "--no-token", "-p", "0"], { cwd: dir, encoding: "utf8", timeout: 20000, env: { ...process.env, STUDIO_TEST_DB: db } }).stderr;
    const first = load("data.db");
    assert.ok(first.includes(`there was no database file ${path.join(fs.realpathSync(dir), "data.db")}, so SQLite made an empty one`), first);
    assert.doesNotMatch(load("data.db"), /no database file/);
    assert.doesNotMatch(load(":memory:"), /no database file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
