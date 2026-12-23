#!/usr/bin/env node
import "reflect-metadata";
import * as fs from "fs";
import Module = require("module");
import * as path from "path";
import { spawn } from "child_process";
import { pathToFileURL } from "url";
import { inspect } from "util";
import { DataSource } from "typeorm";
import { createStudioToken, startStudio } from "./server";
import { projectRequire } from "./project-require";

const HELP = `typeorm-studio — browse and edit your TypeORM data in the browser

Usage:
  typeorm-studio -d <path/to/data-source.(ts|js)> [options]

Options:
  -d, --dataSource <path>  File exporting a DataSource (default export or any named export)
  -p, --port <n>           Port (default 5555, or the next free one up to 5564;
                           0 picks any free port)
      --host <host>        Host to bind (default 127.0.0.1)
      --allowed-host <name>
                           Also answer to this host name (repeatable). localhost and IP
                           addresses always work; other names are refused to block DNS
                           rebinding. ".example.com" also allows its subdomains.
      --read-only          Disable edits and the SQL console
      --run-timeout <s>    Stop a procedure or function run from the Objects view
                           after this many seconds (default: no limit)
      --no-token           Don't require the access token in the printed link
                           (anyone who can reach the port can then use Studio)
  -o, --open               Open Studio in your browser once it is up ($BROWSER, if set,
                           names the program to use)
  -v, --version            Print the version
  -h, --help              Show help
`;

const DEFAULT_PORT = 5555;
/** Without -p, ports DEFAULT_PORT … DEFAULT_PORT + PORT_TRIES - 1 are tried in turn. */
const PORT_TRIES = 10;

function parseArgs(argv: string[]) {
  const out: { dataSource?: string; port: number; portGiven: boolean; host: string; readOnly: boolean; allowedHosts: string[]; token: boolean; runTimeoutMs?: number; open: boolean } = {
    port: DEFAULT_PORT,
    portGiven: false,
    host: "127.0.0.1",
    readOnly: false,
    allowedHosts: [],
    token: true,
    open: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (a === "-v" || a === "--version") {
      console.log(version());
      process.exit(0);
    } else if (a === "-o" || a === "--open") out.open = true;
    else if (a === "-d" || a === "--dataSource" || a === "--data-source") out.dataSource = argv[++i];
    else if (a === "-p" || a === "--port") {
      const v = String(argv[++i] ?? "");
      if (!/^\d+$/.test(v) || Number(v) > 65535) {
        console.error(`--port takes a number from 0 to 65535 (got "${v}")`);
        process.exit(1);
      }
      out.port = Number(v);
      out.portGiven = true;
    }
    else if (a === "--host") out.host = argv[++i];
    else if (a === "--read-only") out.readOnly = true;
    else if (a === "--no-token") out.token = false;
    else if (a === "--run-timeout") {
      const seconds = Number(argv[++i]);
      if (!(seconds > 0)) {
        console.error(`--run-timeout takes a number of seconds above 0\n\n${HELP}`);
        process.exit(1);
      }
      out.runTimeoutMs = Math.round(seconds * 1000);
    }
    else if (a === "--allowed-host" || a === "--allowed-hosts") out.allowedHosts.push(...String(argv[++i] ?? "").split(",").map((h) => h.trim()).filter(Boolean));
    else {
      console.error(`Unknown argument ${a}\n\n${HELP}`);
      process.exit(1);
    }
  }
  return out;
}

/**
 * A load error in one line or two: its message, plus where it happened when Node says so. A syntax error's stack
 * starts with "file:line" and the code frame; a missing package names the package and the file that wanted it.
 */
function describeLoadError(e: unknown): string {
  // what ts-node throws for an ES module has no prototype and shows its message only when inspected
  if (!(e instanceof Error)) return typeof e === "object" ? inspect(e).trim() : String(e);
  const err = e as Error & { code?: string; requireStack?: string[] };
  if (err.code === "MODULE_NOT_FOUND" || err.code === "ERR_MODULE_NOT_FOUND") {
    const name = /Cannot find (?:module|package) '([^']+)'/.exec(err.message)?.[1];
    const from = err.requireStack?.[0];
    if (name) return `it needs "${name}", which is not installed or not found${from ? ` (required from ${from})` : ""}`;
  }
  // TypeORM's own text asks for a setting that tsx pays no attention to
  if (err.name === "ColumnTypeUndefinedError" && withTsx) {
    const what = /^Column type for \S+ is not defined/.exec(err.message)?.[0] ?? err.message;
    const instead = newTypeScript() ? `\`ts-node\` with \`${TYPESCRIPT_6}\`` : "`ts-node`";
    return `${what}. Loaded with tsx, columns need their type, as in @Column("varchar"): tsx doesn't pass on the types of properties. Or install ${instead}, which does`;
  }
  const at = e instanceof SyntaxError && err.stack ? /^(.+:\d+)\n/.exec(err.stack)?.[1] : undefined;
  return at ? `${err.name}: ${err.message} (at ${at})` : `${err.name === "Error" ? "" : err.name + ": "}${err.message}`;
}

function version(): string {
  // dist/cli.js → package.json one level up (src/cli.ts too, when run from source)
  return (require(path.join(__dirname, "..", "package.json")) as { version: string }).version;
}

/**
 * Open a URL in the user's browser without waiting for it. $BROWSER wins when set ("none"
 * turns it off), as in many other CLIs. No shell is involved: the URL is one argument.
 */
function openBrowser(url: string) {
  const env = process.env.BROWSER;
  if (env === "none") return;
  const [cmd, args] = env
    ? [env, [url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  const fail = () => console.warn(`Couldn't open a browser (${cmd}). Open the link above yourself.`);
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", fail);
    child.unref();
  } catch {
    fail();
  }
}

/** Whether Node takes a .ts file for an ES module: by its name, else by the `type` of the package it is in. */
function isEsModule(file: string): boolean {
  if (!/\.ts$/.test(file)) return file.endsWith(".mts");
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        return (JSON.parse(fs.readFileSync(pkg, "utf8")) as { type?: string }).type === "module";
      } catch {
        return false;
      }
    }
    if (dir === path.dirname(dir)) return false;
  }
}

let withTsx = false;

function isInstalled(name: string): boolean {
  try {
    return !!projectRequire.resolve(name);
  } catch {
    return false;
  }
}

const TYPESCRIPT_6 = "@typescript/typescript6";

/**
 * ts-node compiles through the API of TypeScript, which version 7 no longer has. Microsoft publishes version 6
 * under another name for that: use it where the project has it and chose no compiler itself.
 */
function chooseCompiler() {
  const compiles = (name: string) => {
    try {
      return typeof (projectRequire(name) as { transpileModule?: unknown }).transpileModule === "function";
    } catch {
      return false;
    }
  };
  if (!process.env.TS_NODE_COMPILER && !compiles("typescript") && compiles(TYPESCRIPT_6)) process.env.TS_NODE_COMPILER = TYPESCRIPT_6;
}

/** The version of the project's TypeScript, if it is one that ts-node can't compile with. */
function newTypeScript(): string | undefined {
  try {
    const { version = "" } = projectRequire("typescript") as { version?: string };
    return Number(version.split(".")[0]) >= 7 ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lets Node load the TypeScript of an ES module project ("type": "module"), as `typeorm-ts-node-esm` and
 * `tsx` do: the loaders for `require` refuse it, and TypeORM reads such a project's entity globs with `import`.
 */
async function registerEsModules(): Promise<boolean> {
  try {
    Module.register(pathToFileURL(projectRequire.resolve("ts-node/esm")), pathToFileURL(process.cwd() + path.sep));
    return true;
  } catch {
    try {
      await import(pathToFileURL(projectRequire.resolve("tsx/esm")).href); // registers itself; register() of tsx/esm/api fails on Node 20 when it is required
      projectRequire("tsx/cjs");
      return (withTsx = true);
    } catch {
      return false; // neither is there, or in a version without it
    }
  }
}

/**
 * ts-node compiles `import … from "src/users/user.entity"` and other `baseUrl` and `paths` of tsconfig.json
 * as they are. With `tsconfig-paths` in the project, as in one that NestJS made, look there for what Node
 * doesn't find by itself: a folder src/typeorm never stands in for the package.
 */
function registerTsconfigPaths(): boolean {
  type Paths = { loadConfig(cwd: string): { resultType: string; absoluteBaseUrl: string; paths: Record<string, string[]>; addMatchAll?: boolean }; createMatchPath(...args: unknown[]): (name: string) => string | undefined };
  let paths: Paths;
  try {
    paths = projectRequire("tsconfig-paths") as Paths;
  } catch {
    return false;
  }
  const config = paths.loadConfig(process.cwd());
  if (config.resultType !== "success") return true;
  const match = paths.createMatchPath(config.absoluteBaseUrl, config.paths, undefined, config.addMatchAll);
  const loader = Module as unknown as { _resolveFilename(name: string, ...rest: unknown[]): string };
  const resolve = loader._resolveFilename;
  loader._resolveFilename = function (name, ...rest) {
    try {
      return resolve.call(this, name, ...rest);
    } catch (e) {
      const found = (e as { code?: string }).code === "MODULE_NOT_FOUND" && !/^[./]/.test(name) ? match(name) : undefined;
      if (!found) throw e;
      return resolve.call(this, found, ...rest);
    }
  };
  return true;
}

/** A database that begins empty and ends with the process: its tables are there only if TypeORM makes them. */
function inMemory(ds: DataSource): boolean {
  const o = ds.options as { type: string; database?: unknown; location?: unknown };
  return o.type === "sqljs" ? !o.location : /sqlite/.test(o.type) && o.database === ":memory:";
}

/**
 * Opening a database to look at it must not change it: `dropSchema` would empty it and `synchronize` can drop
 * columns, as when the entities are those of another branch. The TypeORM CLI turns the same options off.
 */
const CHANGES_SCHEMA = ["dropSchema", "synchronize", "migrationsRun"] as const;
const turnedOff = new WeakMap<object, string[]>();
function leaveSchema(ds: DataSource) {
  if (ds.isInitialized || inMemory(ds)) return;
  const on = CHANGES_SCHEMA.filter((name) => ds.options[name]);
  if (!on.length) return;
  turnedOff.set(ds, on);
  ds.setOptions(Object.fromEntries(on.map((name) => [name, false])));
}

/** SQLite makes an empty file of a path that isn't there, as when a relative one is opened from another folder. */
const newFiles = new WeakMap<object, string>();
function noteNewFile(ds: DataSource) {
  const { type, database } = ds.options as { type: string; database?: unknown };
  if (!/^(better-)?sqlite3?$/.test(type) || typeof database !== "string" || !database || /^(:memory:$|file:)/.test(database)) return;
  const file = path.resolve(database);
  if (!fs.existsSync(file)) newFiles.set(ds, file);
}

/** Data sources whose driver reached the database: what fails after that is no matter of the connection. */
const reached = new WeakSet<object>();
/** Data sources that their own file has begun to initialize, as TypeORM's guide shows. */
const starting = new WeakMap<object, Promise<unknown>>();
/** Goes before each `initialize()`, and notes who calls it: a second call fails, and `isInitialized` is set before the entities are read. */
function noteInitialize(Source: typeof DataSource) {
  const { initialize } = Source.prototype;
  Source.prototype.initialize = function () {
    leaveSchema(this);
    if (!this.isInitialized) noteNewFile(this);
    const { driver } = this, { connect } = driver;
    driver.connect = async () => {
      await connect.call(driver);
      reached.add(this);
    };
    const done = initialize.call(this);
    // a second call fails: the first is the one to wait for
    if (!starting.has(this)) {
      starting.set(this, done);
      done.catch(() => starting.delete(this));
    }
    return done;
  };
}

/** Same lookup rule as the TypeORM CLI: any exported DataSource instance or promise of one, or the module itself. */
async function loadDataSource(file: string): Promise<DataSource> {
  const full = path.resolve(process.cwd(), file);
  if (/\.(c|m)?ts$/.test(full)) chooseCompiler();
  const esm = isEsModule(full) && (await registerEsModules());
  let hint = "";
  let tsNode = false;
  if (!esm && /\.(c|m)?ts$/.test(full)) {
    // Prefer ts-node: it honours emitDecoratorMetadata, which TypeORM relies on to infer column types.
    try {
      projectRequire("ts-node/register");
      tsNode = true;
    } catch (e) {
      try {
        projectRequire("tsx/cjs");
        withTsx = true;
      } catch {
        if (!isInstalled("ts-node/register")) throw new Error("Loading a .ts data source needs `tsx` or `ts-node` installed in your project.");
        const version = newTypeScript();
        throw new Error(
          version
            ? `ts-node can't compile ${file} with TypeScript ${version}. Install \`${TYPESCRIPT_6}\` next to it in your project, or \`tsx\`, or pass the compiled .js file.`
            : `ts-node could not start: ${describeLoadError(e)}`,
        );
      }
    }
  }
  if (tsNode && !registerTsconfigPaths()) hint = ". If that is a path of your tsconfig.json, install `tsconfig-paths` in the project";
  if (!fs.existsSync(full)) throw new Error(`Data source file not found: ${file} (looked for ${full})`);
  if (fs.statSync(full).isDirectory()) throw new Error(`${file} is a folder. Give the file in it that exports your DataSource`);
  noteInitialize(DataSource);
  try {
    // the project's own copy of TypeORM, where it isn't the one Studio has
    const own = (projectRequire("typeorm") as { DataSource: typeof DataSource }).DataSource;
    if (own !== DataSource) noteInitialize(own);
  } catch {
    /* the file says what is missing */
  }
  // The one dynamic load in the package: the data-source file the user passed with -d,
  // exactly as the TypeORM CLI does. Nothing else is loaded from a computed path.
  let mod: Record<string, unknown>;
  let candidates: unknown[];
  try {
    try {
      mod = esm ? await import(pathToFileURL(full).href) : require(full);
    } catch (e) {
      // an ES module, or one with an `await` outside of its functions
      if (!["ERR_REQUIRE_ESM", "ERR_REQUIRE_ASYNC_MODULE"].includes((e as { code?: string }).code ?? "")) throw e;
      mod = await import(pathToFileURL(full).href);
    }
    // `module.exports = dataSource` (CommonJS) makes the module itself the DataSource
    candidates = await Promise.all([mod, mod.default, ...Object.values(mod)]);
  } catch (e) {
    const reason = describeLoadError(e);
    throw new Error(`Could not load ${file}: ${reason}${/^it needs "(?![./])/.test(reason) ? hint : ""}`);
  }
  const ds = candidates.find((v) => v instanceof DataSource || (v && (v as DataSource).constructor?.name === "DataSource"));
  if (!ds) throw new Error(`${file} does not export a DataSource`);
  return ds as DataSource;
}

/** Where the DataSource points, for messages: host:port, a URL without its password, or a file. */
function describeTarget(ds: DataSource): string {
  const o = ds.options as { url?: string; host?: string; port?: number; database?: unknown };
  if (o.url) {
    try {
      const u = new URL(o.url);
      if (u.password) u.password = "***";
      return u.toString();
    } catch {
      return "";
    }
  }
  if (o.host) return `${o.host}${o.port ? `:${o.port}` : ""}`;
  return typeof o.database === "string" ? o.database : "";
}

/**
 * Connection failures: driver messages say nothing about which database, and Node's
 * AggregateError (e.g. "localhost" refused on both ::1 and 127.0.0.1) has no message at all.
 */
function describeConnectError(e: unknown, ds: DataSource): string {
  if (reached.has(ds)) return `Connected to ${ds.options.type}, but the data source could not start: ${describeLoadError(e)}`;
  const inner = e instanceof AggregateError ? e.errors : [];
  const messages = [...new Set(inner.map((x) => (x as Error)?.message).filter(Boolean))];
  const message = (e as Error)?.message || messages.join("; ") || String(e);
  const refused = (e as { code?: string })?.code === "ECONNREFUSED" || /ECONNREFUSED/.test(message);
  const where = describeTarget(ds);
  return `Could not connect to ${ds.options.type}${where ? ` at ${where}` : ""}: ${message}${refused ? " (is the database server running?)" : ""}`;
}

/** A DataSource without entities is almost always an `entities` glob that matched nothing. */
function warnIfNoEntities(ds: DataSource) {
  if (ds.entityMetadatas.length) return;
  const option = ds.options.entities;
  const globs = (Array.isArray(option) ? option : option ? Object.values(option) : []).filter((x): x is string => typeof x === "string");
  console.warn(
    globs.length
      ? `Warning: no entities were loaded. The entities pattern${globs.length > 1 ? "s" : ""} ${globs.map((g) => JSON.stringify(g)).join(", ")} matched no files; relative patterns are resolved from the current directory (${process.cwd()}).`
      : "Warning: no entities were loaded. Add your entity classes to the DataSource's entities option.",
  );
}

/**
 * With -p, that port or a clear error. Without it, the default port or, when another program
 * (often a second Studio) holds it, the next free one.
 */
async function listenOnFreePort<T>(args: { port: number; portGiven: boolean }, listen: (port: number) => Promise<T>): Promise<T> {
  const tries = args.portGiven ? 1 : PORT_TRIES;
  for (let i = 0; ; i++) {
    try {
      return await listen(args.port + i);
    } catch (e) {
      if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
      if (i + 1 < tries) continue;
      throw new Error(
        args.portGiven
          ? `Port ${args.port} is already in use. Pick another with -p, or -p 0 for any free port.`
          : `Ports ${args.port}–${args.port + tries - 1} are all in use. Pick one with -p, or -p 0 for any free port.`,
      );
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dataSource) {
    console.error(HELP);
    process.exit(1);
  }
  const ds = await loadDataSource(args.dataSource);
  const started = starting.get(ds);
  if (started || !ds.isInitialized) {
    try {
      await (started ?? ds.initialize());
    } catch (e) {
      throw new Error(describeConnectError(e, ds));
    }
  }
  warnIfNoEntities(ds);
  const token = args.token ? createStudioToken() : undefined;
  const server = await listenOnFreePort(args, (port) => startStudio(ds, { port, host: args.host, readOnly: args.readOnly, allowedHosts: args.allowedHosts, token, runTimeoutMs: args.runTimeoutMs }));
  if (!["127.0.0.1", "localhost", "::1"].includes(args.host)) {
    console.warn(
      `Warning: Studio is listening on ${args.host}. Anyone who can reach this address${token ? " and has the link" : ""} can read and change your database${args.readOnly ? "" : " and run SQL"}. Put authentication in front of it or use --read-only.`,
    );
  }
  const port = (server.address() as { port: number }).port;
  if (!args.portGiven && port !== args.port) console.log(`Port ${args.port} is in use, so Studio took ${port}.`);
  const host = args.host.includes(":") ? `[${args.host}]` : args.host;
  const query = token ? `?token=${token}` : "";
  console.log(
    `TypeORM Studio is up on http://${host}:${port}/${query}  (${ds.entityMetadatas.length} ${ds.entityMetadatas.length === 1 ? "entity" : "entities"}, ${ds.options.type}${args.readOnly ? ", read-only" : ""})`,
  );
  const made = newFiles.get(ds);
  if (made) console.warn(`Warning: there was no database file ${made}, so SQLite made an empty one. A relative path starts from the current directory (${process.cwd()}).`);
  const off = turnedOff.get(ds);
  if (off) {
    const names = off.map((name) => `\`${name}\``).join(" and ");
    console.log(`${names} of the data source ${off.length > 1 ? "are" : "is"} off in Studio, which leaves the schema as it is.${off.includes("synchronize") ? " Schema drift in the Visualizer shows what it would change." : ""}`);
  }
  if (args.open) {
    // a wildcard address is not one a browser can open: use loopback on this machine
    const local = ["0.0.0.0", "::", "[::]"].includes(args.host) ? "127.0.0.1" : host;
    openBrowser(`http://${local}:${port}/${query}`);
  }
  const shutdown = async () => {
    server.close();
    await ds.destroy().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
