// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * One process, every world in a directory. `serveWorlds` routes
 * `/<id>/...` to `<dir>/<id>/`, opening each world on its first request
 * and keeping it open: its own store, palette, sequence and owner. A
 * world id is a directory name and nothing else, so nothing climbs out
 * of the root. Creating a world is creating a directory; no restart.
 *
 * One file at the root, `/.well-known/placement-writes.json`, names
 * every world's placements description, because the vouching file lives
 * at the write origin and this process is one origin for all of them.
 *
 * `/healthz` and `/readyz` sit at the root too (lifecycle.ts), so no world
 * is named either. Ready means the root is a directory this process can
 * read, it is not stopping, and no world has been opening for longer than
 * a request may take. A world's own plugins do not count: one world's
 * crashed plugin must not take every other world out of service.
 */
import { vouchedPlugins } from "./plugin-routes.js";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { WorldOSError } from "../errors.js";
import { answerError, closeServer, handle, identityOf, openWorld, VOUCHED_WRITER, type OpenWorld, type OpenWorldOptions, type VouchedRequest } from "./http.js";
import { Admission, answerHealth, DRAIN_MS, RESERVED_NAMES, type Readiness } from "./lifecycle.js";
import { answerMetrics, bothMeters, createRegistry } from "./metrics.js";

/** A directory name a world may have: what the publish service mints, and no separator of any kind. */
const WORLD_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface WorldsServer {
  url: string;
  port: number;
  /** The ids of the worlds open right now (opened on first request). */
  worlds(): string[];
  /**
   * Stop gracefully (lifecycle.ts): refuse new writes and open no new
   * world, finish the requests already admitted (waiting at most
   * `drainMs`, default 3 s), then close every open world, which stops its
   * plugins and then checkpoints and closes its store.
   */
  shutdown(opts?: { drainMs?: number }): Promise<void>;
  /** `shutdown` without waiting for admitted requests; it does wait for every world still opening. */
  close(): Promise<void>;
}

/** How long one request may take before it is answered UNAVAILABLE. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface WorldsOptions extends OpenWorldOptions {
  dir: string;
  port?: number;
  host?: string;
  /**
   * How long one request may take, opening its world included, before it is
   * answered UNAVAILABLE: a world whose store never answers holds only its
   * own requests, never another world's. Default 30 s. A world opening for
   * longer than this makes the host not ready.
   */
  requestTimeoutMs?: number;
  /** Opens one world directory. Default `openWorld`; a test or an embedder may wrap it. */
  open?: (dir: string, opts: OpenWorldOptions) => Promise<OpenWorld>;
  /**
   * The credential of the host in front of this store that decides who may see a restricted world: a world whose
   * directory holds a `restricted` file is answered only to a request whose `X-Store-Reader` header carries it, and to
   * anyone else as a world that is not here. Unset, a restricted world answers nobody.
   */
  reader?: string;
  /** Answer every world's counts at `/metrics`, in the Prometheus text format (metrics.ts). Default: off. */
  metrics?: boolean;
}

/** The file whose presence in a world's directory makes it restricted. */
export const RESTRICTED_FILE = "restricted";

/** The vouching file of a host of many worlds (client-hints profile). */
interface VouchingFile {
  descriptions: string[];
  documents: Record<string, string[]>;
  plugins: Record<string, { address: string; documents: string[] }>;
}

export async function serveWorlds(opts: WorldsOptions): Promise<WorldsServer> {
  const { dir, port: wanted, host: bind = "127.0.0.1", requestTimeoutMs = REQUEST_TIMEOUT_MS, open: opener = openWorld, reader, metrics, ...given } = opts;
  // Asked for, every world's counts are kept here too and answered at /metrics.
  const registry = metrics ? createRegistry() : undefined;
  const meter = bothMeters(given.meter, registry);
  const rest: OpenWorldOptions = { ...given, ...(meter ? { meter } : {}) };
  const restricted = (d: string): boolean => existsSync(join(d, RESTRICTED_FILE));
  /** Whether a request carries the reader credential, compared in constant time. */
  const fromReader = (req: IncomingMessage): boolean => {
    const got = req.headers["x-store-reader"];
    if (!reader || typeof got !== "string") return false;
    const a = Buffer.from(got);
    const b = Buffer.from(reader);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const open = new Map<string, Promise<OpenWorld>>();
  /** When each world still opening began to. */
  const opening = new Map<string, number>();
  const admission = new Admission();

  const worldDir = (id: string): string | null => {
    if (!WORLD_ID.test(id) || RESERVED_NAMES.has(id)) return null;
    const d = join(dir, id);
    return existsSync(d) && statSync(d).isDirectory() ? d : null;
  };
  const worldFor = (id: string): Promise<OpenWorld> | null => {
    const d = worldDir(id);
    if (!d) return null;
    let w = open.get(id);
    if (!w) {
      // A stopping host opens nothing it would then have to close.
      if (admission.stage !== "serving") throw new WorldOSError("UNAVAILABLE", "this host is stopping; retry with the same X-Rid");
      w = opener(d, rest);
      open.set(id, w);
      opening.set(id, Date.now());
      w.then(
        () => opening.delete(id),
        () => {
          opening.delete(id);
          open.delete(id);
        },
      );
    }
    return w;
  };
  const clashesSaid = new Set<string>();
  /**
   * Every world's description with that world's own documents, and its own plugins address and their documents:
   * one world's never stand for another's.
   */
  const vouchingFile = (): VouchingFile => {
    const out: VouchingFile = { descriptions: [], documents: {}, plugins: {} };
    const takenBy = new Map<string, string>();
    // In name order, so which world keeps a description two of them name does not depend on the directory listing.
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (!e.isDirectory() || !WORLD_ID.test(e.name) || RESERVED_NAMES.has(e.name) || restricted(join(dir, e.name))) continue;
      const config = identityOf(join(dir, e.name));
      if (typeof config.description !== "string") continue;
      // A description is one world's. A second world that names it would add its own documents to the first's,
      // which is the borrowing this file exists to stop: it is refused, and said once.
      const first = takenBy.get(config.description);
      if (first !== undefined) {
        const clash = `${e.name}\n${config.description}`;
        if (!clashesSaid.has(clash)) {
          clashesSaid.add(clash);
          console.error(`[worldos] world ${e.name} names the description ${config.description}, which is already world ${first}'s: ${e.name} is not vouched for. Give each world its own description.`);
        }
        continue;
      }
      takenBy.set(config.description, e.name);
      out.descriptions.push(config.description);
      out.documents[config.description] = config.documents;
      Object.assign(out.plugins, vouchedPlugins(config.description, config.plugins));
    }
    return out;
  };

  const readiness = (): Readiness => {
    if (admission.stage !== "serving") return { ready: false, reason: "stopping" };
    try {
      if (!statSync(dir).isDirectory()) return { ready: false, reason: "the worlds root is not a directory" };
      accessSync(dir, constants.R_OK);
    } catch {
      return { ready: false, reason: "the worlds root cannot be read" };
    }
    const now = Date.now();
    for (const [id, since] of opening) {
      if (now - since > requestTimeoutMs) return { ready: false, reason: `world ${id} has been opening for more than ${requestTimeoutMs} ms` };
    }
    return { ready: true };
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/^\/+/, "");
    if (answerHealth(req, res, path, readiness)) return;
    if (answerMetrics(req, res, path, registry)) return;
    if (!admission.admit(req, res)) return;
    // A request that has not answered in time is answered UNAVAILABLE; if it
    // finishes later, answerError sees the response already sent and stops.
    const timer = setTimeout(() => {
      answerError(res, new WorldOSError("UNAVAILABLE", `no answer in ${requestTimeoutMs} ms; a write's outcome is unknown, so retry with the same X-Rid`));
    }, requestTimeoutMs);
    res.once("close", () => clearTimeout(timer));
    (async () => {
      if (req.method === "GET" && path === ".well-known/placement-writes.json") {
        res.setHeader("access-control-allow-origin", "*");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(vouchingFile()));
        return;
      }
      const slash = path.indexOf("/");
      const id = decodeURIComponent(slash < 0 ? path : path.slice(0, slash));
      const rest = slash < 0 ? "" : path.slice(slash + 1);
      // A restricted world is the host's in front of this store to show: to anyone but that host it is not here.
      const d = worldDir(id);
      const world = d && restricted(d) && !fromReader(req) ? null : worldFor(id);
      // A writer that host vouches for is taken from it alone: the mark is set here, where the credential was checked,
      // and no header a client sends can set it. The world's grants still decide what that writer may do.
      const vouched = req.headers["x-store-writer"];
      if (typeof vouched === "string" && vouched !== "" && fromReader(req)) (req as VouchedRequest)[VOUCHED_WRITER] = vouched;
      if (!world) {
        // Said to a page on any origin too, so it learns the world is not
        // here rather than seeing a request its browser blocked.
        res.setHeader("access-control-allow-origin", "*");
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "access-control-allow-methods": "GET, PUT, DELETE, POST",
            "access-control-allow-headers": "authorization, content-type, if-match, x-attachment, x-rid",
            "access-control-max-age": "600",
          });
          res.end();
          return;
        }
        throw new WorldOSError("NOT_FOUND", `no world ${JSON.stringify(id)} here`);
      }
      await handle(await world, req, res, rest, url);
    })().catch((error: unknown) => answerError(res, error));
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(wanted ?? 0, bind, () => {
      server.removeListener("error", fail);
      ok();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  let stopping: Promise<void> | undefined;
  /** Waits `drainMs` for admitted requests and, when `openMs` is given, at most that for a world still opening. */
  const stop = (drainMs: number, openMs?: number): Promise<void> =>
    (stopping ??= (async () => {
      await admission.drain(drainMs);
      admission.close();
      // A world that never finishes opening is left to the process's own exit.
      const given = openMs === undefined ? undefined : new Promise<null>((ok) => setTimeout(() => ok(null), openMs).unref());
      await Promise.all(
        [...open.values()].map(async (w) => {
          const settled = w.catch(() => null);
          const world = await (given ? Promise.race([settled, given]) : settled);
          await world?.close();
        }),
      );
      await closeServer(server);
    })());

  return {
    url: `http://${bind === "0.0.0.0" ? "127.0.0.1" : bind}:${port}`,
    port,
    worlds: () => [...open.keys()],
    shutdown: ({ drainMs = DRAIN_MS } = {}) => stop(drainMs, drainMs),
    close: () => stop(0),
  };
}
