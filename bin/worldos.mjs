#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The process host as an operator runs it.
 *
 *   worldos serve <dir>            one world: its directory over HTTP
 *   worldos serve --worlds <dir>   every world under <dir>, at /<id>/...
 *   worldos plugins setup <dir>    make the Python environment of each process:python plugin of
 *                                  the world at <dir>, and install its requirements.txt. `serve`
 *                                  never does this: it refuses a plugin whose environment is
 *                                  missing or out of date. --python <path> names the Python to
 *                                  make environments with (default: python3, then python, then py)
 *
 *   --port <n>    default 8792 (0 picks a free one)
 *   --host <ip>   default 127.0.0.1; 0.0.0.0 inside a container
 *   --store json|sqlite   default sqlite
 *   --changes-address <ws url>        where THIS process reaches every world's changes room
 *                                     (a container's service name); the world's config
 *                                     keeps the public address its description publishes
 *   --changes-credential-file <path>  the credential the room takes writes with
 *   --shutdown-timeout-ms <n>         how long a graceful stop may take (default 10000)
 *
 * GET /healthz answers 200 while the process runs; GET /readyz answers 200
 * once it is accepting, 503 with a reason otherwise.
 *
 * SIGTERM, SIGINT, or the message "shutdown" over an IPC channel (a parent
 * that spawned it with one; the way to stop it gracefully on Windows, where
 * a signal from another process ends it outright) start a graceful stop:
 * new writes are refused with 503, admitted requests finish, plugins are
 * stopped, each store is checkpointed and closed, and the process exits 0.
 * A stop that has not finished within the timeout exits 1.
 *
 * With --worlds, the operator's limits, a ceiling on every world's own:
 *   --limit-store-mb <n>          how much each world's store may hold
 *   --limit-writes-per-minute <n> how fast each world may be written
 *   --limit-plugins <n>           how many plugins each world may run
 *   --request-timeout-ms <n>      how long one request may take (default 30000)
 *   --library <dir>               a shared, read-only library every world offers
 *                                 after its own palette (its library.json lists the items)
 *   --reader-credential-file <f>  the credential of the host in front of this store: a world whose
 *                                 directory holds a `restricted` file answers only requests carrying it
 *
 * What an operator can see:
 *   --metrics      answer GET /metrics with every world's counts and timings, in the Prometheus
 *                  text format (off unless given)
 *   --log json     one JSON line on stdout per write: time, level, world, principal, op, path,
 *                  outcome, and the seq or the refusal's code; never a credential
 *
 * Prints the address it listens on, one line, and stays up until stopped.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";


const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const usage = () => {
  console.error("usage: worldos serve <dir> [--port 8792] [--host 127.0.0.1] [--store sqlite|json]\n       worldos serve --worlds <dir> [--port 8792] [--host 127.0.0.1] [--store sqlite|json]\n       worldos plugins setup <dir> [--python <path>]");
  process.exit(2);
};
if (args[0] === "plugins" && args[1] === "setup") {
  const target = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
  if (!target) {
    console.error("usage: worldos plugins setup <dir> [--python <path>]");
    process.exit(2);
  }
  const { setupPythonPlugins } = await import(new URL("../dist/host-process/plugins/python-env.js", import.meta.url).href);
  const python = flag("--python");
  const results = setupPythonPlugins(resolve(target), { ...(python ? { python } : {}), log: (line) => console.log(`worldos: ${line}`) });
  if (results.length === 0) console.log("worldos: no process:python plugins here");
  for (const r of results) (r.ok ? console.log : console.error)(`worldos: ${r.name}: ${r.detail}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
if (args[0] !== "serve") usage();
const worlds = flag("--worlds");
/** Flags that take no value, so the word after one is not theirs. */
const SWITCHES = new Set(["--metrics"]);
const positional = args.slice(1).filter((a, i, all) => !a.startsWith("--") && !((all[i - 1] ?? "").startsWith("--") && !SWITCHES.has(all[i - 1])));
const logFormat = flag("--log");
if (logFormat !== undefined && logFormat !== "json") {
  console.error(`worldos: --log takes json, not ${JSON.stringify(logFormat)}`);
  process.exit(2);
}
const dir = worlds ?? positional[0];
if (!dir) usage();
const port = Number(flag("--port", "8792"));
const host = flag("--host", "127.0.0.1");
const store = flag("--store", "sqlite");
if (store !== "sqlite" && store !== "json") usage();

const changesAddress = flag("--changes-address");
const changesFile = flag("--changes-credential-file");
let changes;
if (changesAddress || changesFile) {
  changes = {};
  if (changesAddress) changes.address = changesAddress;
  if (changesFile) {
    try {
      changes.credential = readFileSync(changesFile, "utf8").trim();
    } catch (err) {
      console.error(`worldos: --changes-credential-file: ${err.message}`);
      process.exit(2);
    }
  }
}
// The credential of the host in front of this store that decides who may see a restricted world.
const readerFile = flag("--reader-credential-file");
let reader;
if (readerFile) {
  try {
    reader = readFileSync(readerFile, "utf8").trim();
  } catch (err) {
    console.error(`worldos: --reader-credential-file: ${err.message}`);
    process.exit(2);
  }
  if (!reader) {
    console.error("worldos: --reader-credential-file is empty");
    process.exit(2);
  }
}
/** A non-negative number flag, or undefined when absent; anything else is a usage error. */
const count = (name) => {
  const raw = flag(name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`worldos: ${name} takes a non-negative number, not ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return n;
};
const storeMb = count("--limit-store-mb");
const limits = {
  ...(storeMb !== undefined ? { storeBytes: Math.floor(storeMb * 1024 * 1024) } : {}),
  ...(count("--limit-writes-per-minute") !== undefined ? { writesPerMinute: count("--limit-writes-per-minute") } : {}),
  ...(count("--limit-plugins") !== undefined ? { plugins: count("--limit-plugins") } : {}),
};
const requestTimeoutMs = count("--request-timeout-ms");

const dist = (p) => new URL(`../dist/host-process/${p}`, import.meta.url).href;
const opts = {
  dir: resolve(dir),
  port,
  host,
  store,
  ...(changes ? { changes } : {}),
  ...(Object.keys(limits).length > 0 ? { limits } : {}),
  ...(worlds && requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
  ...(worlds && flag("--library") ? { library: resolve(flag("--library")) } : {}),
  ...(worlds && reader ? { reader } : {}),
  ...(args.includes("--metrics") ? { metrics: true } : {}),
  ...(logFormat === "json" ? { log: (line) => process.stdout.write(`${line}\n`) } : {}),
};
const shutdownMs = count("--shutdown-timeout-ms") ?? 10_000;

// Listened for before the host starts, so a stop that arrives while a
// world is opening is not the default kill: it waits for the host, then stops it.
let server;
let stopping = false;
let asked;
const stop = (why) => {
  if (!server) {
    asked ??= why;
    return;
  }
  if (stopping) return;
  stopping = true;
  // A third of the bound for admitted requests; plugins and stores take the rest.
  const done = server.shutdown({ drainMs: Math.min(3_000, Math.floor(shutdownMs / 3)) });
  console.log(`worldos: stopping (${why})`);
  setTimeout(() => {
    console.error(`worldos: not stopped within ${shutdownMs} ms; exiting anyway`);
    process.exit(1);
  }, shutdownMs).unref();
  done.then(
    () => process.exit(0),
    (err) => {
      console.error(`worldos: stopping failed: ${err?.message ?? err}`);
      process.exit(1);
    },
  );
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("message", (m) => {
  if (m === "shutdown") stop("shutdown message");
});

server = worlds ? await (await import(dist("worlds.js"))).serveWorlds(opts) : await (await import(dist("http.js"))).serveFloor(opts);
console.log(`worldos: ${worlds ? "every world under" : "the world at"} ${opts.dir} at ${server.url}`);
if (asked) stop(asked);
