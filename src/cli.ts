#!/usr/bin/env node
import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { pathToFileURL } from "url";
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
  if (!(e instanceof Error)) return String(e);
  const err = e as Error & { code?: string; requireStack?: string[] };
  if (err.code === "MODULE_NOT_FOUND" || err.code === "ERR_MODULE_NOT_FOUND") {
    const name = /Cannot find (?:module|package) '([^']+)'/.exec(err.message)?.[1];
    const from = err.requireStack?.[0];
    if (name) return `it needs "${name}", which is not installed or not found${from ? ` (required from ${from})` : ""}`;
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

/** Same lookup rule as the TypeORM CLI: any exported DataSource instance, or the module itself. */
async function loadDataSource(file: string): Promise<DataSource> {
  const full = path.resolve(process.cwd(), file);
  if (/\.(c|m)?ts$/.test(full)) {
    // Prefer ts-node: it honours emitDecoratorMetadata, which TypeORM relies on to infer column types.
    try {
      projectRequire("ts-node/register");
    } catch {
      try {
        projectRequire("tsx/cjs");
      } catch {
        throw new Error("Loading a .ts data source needs `tsx` or `ts-node` installed in your project.");
      }
    }
  }
  if (!fs.existsSync(full)) throw new Error(`Data source file not found: ${file} (looked for ${full})`);
  // The one dynamic load in the package: the data-source file the user passed with -d,
  // exactly as the TypeORM CLI does. Nothing else is loaded from a computed path.
  let mod: Record<string, unknown>;
  try {
    try {
      mod = require(full);
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_REQUIRE_ESM") throw e;
      mod = await import(pathToFileURL(full).href);
    }
  } catch (e) {
    throw new Error(`Could not load ${file}: ${describeLoadError(e)}`);
  }
  // `module.exports = dataSource` (CommonJS) makes the module itself the DataSource
  const candidates = [mod, mod.default, ...Object.values(mod)];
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
  if (!ds.isInitialized) {
    try {
      await ds.initialize();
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
    `TypeORM Studio is up on http://${host}:${port}/${query}  (${ds.entityMetadatas.length} entities, ${ds.options.type}${args.readOnly ? ", read-only" : ""})`,
  );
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
