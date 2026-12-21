#!/usr/bin/env node
import "reflect-metadata";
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
  -p, --port <n>           Port (default 5555)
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

function parseArgs(argv: string[]) {
  const out: { dataSource?: string; port: number; host: string; readOnly: boolean; allowedHosts: string[]; token: boolean; runTimeoutMs?: number; open: boolean } = {
    port: 5555,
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
    else if (a === "-p" || a === "--port") out.port = Number(argv[++i]);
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

/** Same lookup rule as the TypeORM CLI: any exported DataSource instance. */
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
  // The one dynamic load in the package: the data-source file the user passed with -d,
  // exactly as the TypeORM CLI does. Nothing else is loaded from a computed path.
  let mod: Record<string, unknown>;
  try {
    mod = require(full);
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_REQUIRE_ESM") throw e;
    mod = await import(pathToFileURL(full).href);
  }
  const candidates = [mod.default, ...Object.values(mod)];
  const ds = candidates.find((v) => v instanceof DataSource || (v && (v as DataSource).constructor?.name === "DataSource"));
  if (!ds) throw new Error(`${file} does not export a DataSource`);
  return ds as DataSource;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dataSource) {
    console.error(HELP);
    process.exit(1);
  }
  const ds = await loadDataSource(args.dataSource);
  if (!ds.isInitialized) await ds.initialize();
  const token = args.token ? createStudioToken() : undefined;
  const server = await startStudio(ds, { port: args.port, host: args.host, readOnly: args.readOnly, allowedHosts: args.allowedHosts, token, runTimeoutMs: args.runTimeoutMs });
  if (!["127.0.0.1", "localhost", "::1"].includes(args.host)) {
    console.warn(
      `Warning: Studio is listening on ${args.host}. Anyone who can reach this address${token ? " and has the link" : ""} can read and change your database${args.readOnly ? "" : " and run SQL"}. Put authentication in front of it or use --read-only.`,
    );
  }
  const port = (server.address() as { port: number }).port;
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
