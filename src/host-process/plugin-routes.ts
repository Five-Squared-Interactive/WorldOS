// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What a world's visitors reach of its plugins, over HTTP:
 *
 *   POST plugins/<name>/<verb>           ask a plugin a verb its manifest declares
 *   GET  plugins/<name>/topics/<topic>   the latest thing it told visitors on a topic
 *   GET  plugins/<name>/data/<data>      the newest bytes it holds under a name
 *
 * A POST that carries `Prefer: return=minimal` is a send: the visitor wants
 * no answer, as when steering many times a second. It is decided exactly
 * as a request is, and then answered 204 as soon as its body is read,
 * without waiting for the plugin. Only a verb whose manifest says
 * `send: true` takes one. Sends have their own rates, counted by the
 * second and apart from the requests', and a smaller body.
 *
 * Everything is decided here, before the plugin hears anything, and in
 * this order: the page and the name the request came by, whether the
 * plugin and the verb exist, the declared size of the body, who is asking,
 * whether they may, the rates, the requests already in flight, and only
 * then the body itself. The plugin is given the principal this file
 * worked out, on a bus topic only the host can publish to, so nothing a
 * visitor writes can pass for it.
 *
 * A world with no owner has no passes to tell visitors apart: everyone is
 * its open principal, and a web page open in a visitor's browser would be
 * too. There a request must come from a page the operator lists (pages on
 * this machine when none are listed), and by a name this host answers to,
 * so a public page that points its own name at this machine reaches
 * nothing.
 */
import { isDocumentEntry } from "./document-entry.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WorldOSError } from "../errors.js";
import type { AclRow } from "../types.js";
import { createRateLimiter, type RateLimiter } from "./limits.js";
import { carriesBytes } from "./plugins/wire.js";
import { VISITOR_NAME, type RequestWho } from "./plugins/visitors.js";
import type { PluginHost } from "./plugins/index.js";

/** The largest body a visitor's request carries. */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** The largest answer a plugin gives a visitor, as JSON. */
export const MAX_ANSWER_BYTES = 256 * 1024;
/** How long a request's body may take to arrive before the request is given up on. */
export const BODY_WAIT_MS = 10_000;
/** How long a request waits for the plugin's answer. */
export const REQUEST_WAIT_MS = 5_000;
/** The most requests one plugin has in flight. */
export const MAX_IN_FLIGHT = 8;
/** Requests a minute for the whole world, and for one asker, unless the world's settings say otherwise. */
export const DEFAULT_REQUESTS_PER_MINUTE = 600;
export const DEFAULT_REQUESTS_PER_ASKER_PER_MINUTE = 60;
/** The largest body a send carries. */
export const MAX_SEND_BYTES = 4096;
/** Sends a second for the whole world, and for one sender, unless the world's settings say otherwise. */
export const DEFAULT_SENDS_PER_SECOND = 300;
export const DEFAULT_SENDS_PER_ASKER_PER_SECOND = 30;
/** Reads of data a minute for the whole world, and for one reader. Counted apart from requests. */
export const DEFAULT_DATA_READS_PER_MINUTE = 2400;
export const DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE = 240;
/** How many askers' rates are remembered at once; past it the oldest is forgotten. */
const MAX_ASKERS = 4096;
/** How much of a refused body is read and dropped, so the refusal reaches a client still sending, before the connection is cut. */
const DRAIN_BYTES = 1024 * 1024;

/** A world's settings for its plugin routes, from `worldos.config.json`'s `plugins`. */
export interface PluginRouteSettings {
  /** The pages (origins) a world with no owner takes requests from. Empty: pages on this machine. */
  origins: string[];
  /** Names beside its own address that a world with no owner answers to, as a `Host` header carries them. */
  hosts: string[];
  requestsPerMinute?: number;
  requestsPerAskerPerMinute?: number;
  /** Sends a second the whole world takes, and one sender; 0 takes none. */
  sendsPerSecond?: number;
  sendsPerAskerPerSecond?: number;
  /** Bytes one plugin's published files may take together. */
  fileBytes?: number;
  /** Bytes one plugin's data may take together. */
  dataBytes?: number;
  /**
   * The public address of this world's plugins, as its placements description gives it. The store vouches
   * for it, and for nothing else, as the description's plugins address.
   */
  address?: string;
  /**
   * The world documents that may use this world's plugins: each a document's URL, or an origin for every
   * document on it. A shell sends nothing here on behalf of any other document. The world's own `documents`
   * unless `plugins.documents` is given, and then that list alone, an empty one included.
   */
  documents: string[];
  /**
   * The addresses of proxies in front of this host whose `X-Forwarded-For` is believed, for telling visitors
   * without a pass apart. Empty: every such visitor is known by the connection's own address, so all who
   * come through one proxy share one rate.
   */
  trustedProxies: string[];
}

/**
 * Reads `plugins` from a world's config, keeping only what is well formed. `worldDocuments` is the world's own
 * `documents`, already checked, which the plugins' list defaults to.
 */
export function pluginSettingsOf(raw: unknown, worldDocuments: string[]): PluginRouteSettings {
  const c = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const web = (v: string): boolean => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" || u.protocol === "http:";
    } catch {
      return false;
    }
  };
  const out: PluginRouteSettings = {
    origins: strings(c.origins),
    hosts: strings(c.hosts).map((h) => h.toLowerCase()),
    documents: Array.isArray(c.documents) ? strings(c.documents).filter(isDocumentEntry) : [...worldDocuments],
    trustedProxies: strings(c.trustedProxies),
  };
  if (typeof c.address === "string" && web(c.address)) out.address = c.address;
  const perMinute = count(c.requestsPerMinute);
  const perAsker = count(c.requestsPerAskerPerMinute);
  const fileBytes = count(c.fileBytes);
  if (perMinute !== undefined) out.requestsPerMinute = perMinute;
  if (perAsker !== undefined) out.requestsPerAskerPerMinute = perAsker;
  const sends = count(c.sendsPerSecond);
  const sendsPerAsker = count(c.sendsPerAskerPerSecond);
  if (sends !== undefined) out.sendsPerSecond = sends;
  if (sendsPerAsker !== undefined) out.sendsPerAskerPerSecond = sendsPerAsker;
  if (fileBytes !== undefined) out.fileBytes = fileBytes;
  const dataBytes = count(c.dataBytes);
  if (dataBytes !== undefined) out.dataBytes = dataBytes;
  return out;
}

/**
 * What the store vouches for about a description's plugins, in `.well-known/placement-writes.json`: the one
 * address they are at, and the documents that may use them. A description is a public file anyone can copy
 * the address of, so listing the description alone would let any world name it and spend its visitors'
 * standing here; a shell asks only on behalf of a document listed, and only at the address given.
 */
export function vouchedPlugins(description: string | undefined, s: PluginRouteSettings): Record<string, { address: string; documents: string[] }> {
  return description && s.address ? { [description]: { address: s.address, documents: s.documents } } : {};
}

/** What the routes need of an open world. */
export interface PluginRouteWorld {
  /** The identity that owns the world, or undefined for a world with no owner. */
  owner?: string;
  settings: PluginRouteSettings;
  plugins?: PluginHost;
  /** A pass's holder, or null when it does not verify. */
  verify(token: string): Promise<string | null>;
  scopesOf(asker: { principal: string; signedIn?: boolean }): Promise<AclRow["scope"][]>;
  /** The principal every visitor of a world with no owner is. */
  openPrincipal: string;
  /** How long a request waits for the plugin. */
  waitMs: number;
  /** How long a request's body may take to arrive. */
  bodyWaitMs: number;
}

/** The counts kept per world between requests. */
interface Pacing {
  world: RateLimiter;
  askers: Map<string, RateLimiter>;
  /** The same two for sends, each bucket holding one second's worth. */
  worldSends: RateLimiter;
  senders: Map<string, RateLimiter>;
  /** The same two for reads of data. */
  worldReads: RateLimiter;
  readers: Map<string, RateLimiter>;
  inFlight: Map<string, number>;
}
const pacing = new WeakMap<object, Pacing>();
function pacingOf(key: object, s: PluginRouteSettings): Pacing {
  let p = pacing.get(key);
  if (!p) {
    const sends = s.sendsPerSecond ?? DEFAULT_SENDS_PER_SECOND;
    p = {
      world: createRateLimiter(s.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE),
      askers: new Map(),
      worldSends: createRateLimiter(sends * 60, sends),
      senders: new Map(),
      worldReads: createRateLimiter(DEFAULT_DATA_READS_PER_MINUTE),
      readers: new Map(),
      inFlight: new Map(),
    };
    pacing.set(key, p);
  }
  return p;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;
const isLoopback = (address: string) => address === "127.0.0.1" || address === "::1" || address.startsWith("127.");

/** The names a connection's own address answers to, as a `Host` header spells them. */
function ownHosts(req: IncomingMessage): Set<string> {
  const raw = req.socket.localAddress ?? "";
  // An IPv4 connection to a socket listening on IPv6 is reported as `::ffff:a.b.c.d`.
  const address = raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
  const port = req.socket.localPort;
  const names = [address.includes(":") ? `[${address}]` : address];
  if (isLoopback(address)) names.push("localhost", "127.0.0.1", "[::1]");
  const out = new Set<string>();
  for (const name of names) {
    out.add(`${name}:${port}`);
    if (port === 80) out.add(name);
  }
  return out;
}

/**
 * Whether a request to a world with no owner comes from a page, and by a
 * name, the world takes. Answers the origin to allow in the response, or
 * undefined for a request no page made. Throws FORBIDDEN otherwise.
 */
function admitUnowned(world: PluginRouteWorld, req: IncomingMessage): string | undefined {
  const host = String(req.headers.host ?? "").toLowerCase();
  if (!ownHosts(req).has(host) && !world.settings.hosts.includes(host)) {
    throw new WorldOSError("FORBIDDEN", "this world's plugins answer only by this host's own address, or a name its settings list (plugins.hosts)");
  }
  const origin = req.headers.origin;
  if (origin === undefined) {
    // No origin named: a program, not a page, unless the browser itself says the request came from another
    // site. That is refused: there is no origin to hold it to.
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || site === "same-site") {
      throw new WorldOSError("FORBIDDEN", "this world's plugins take requests only from the pages its settings list (plugins.origins)");
    }
    return undefined;
  }
  const listed = world.settings.origins;
  // `null` is the origin of every sandboxed frame and local file alike, so it names no page.
  const taken = origin !== "null" && (listed.length > 0 ? listed.includes(origin) : LOOPBACK_ORIGIN.test(origin));
  if (!taken) throw new WorldOSError("FORBIDDEN", "this world's plugins take requests only from the pages its settings list (plugins.origins)");
  return origin;
}

/** Sets who may read the answer from a page, or throws when the page may not ask at all. */
function admit(world: PluginRouteWorld, req: IncomingMessage, res: ServerResponse): void {
  if (world.owner) {
    // A world with an owner tells visitors apart by their passes, which no page can send for them.
    res.setHeader("access-control-allow-origin", "*");
    return;
  }
  const origin = admitUnowned(world, req);
  if (origin !== undefined) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
  }
}

function preflight(world: PluginRouteWorld, req: IncomingMessage, res: ServerResponse, method: string): void {
  // A browser asks this before letting a page on the public web reach a host on this machine or network.
  // Yes only for a page the operator lists; in a world with no owner the page has already been held to that
  // list, or to this machine's own pages.
  const origin = req.headers.origin;
  const mayReach = req.headers["access-control-request-private-network"] === "true" && origin !== undefined && (world.owner ? world.settings.origins.includes(origin) : true);
  res.writeHead(204, {
    "access-control-allow-methods": method,
    "access-control-allow-headers": "authorization, content-type, prefer",
    "access-control-max-age": "600",
    ...(mayReach ? { "access-control-allow-private-network": "true" } : {}),
  });
  res.end();
}

/** Who asks, as the plugin will be told: the verified name or null, and the scopes they hold here. */
async function askerOf(world: PluginRouteWorld, req: IncomingMessage, vouched: string | undefined): Promise<{ principal: string | null; scopes: AclRow["scope"][] }> {
  if (world.owner && vouched !== undefined) return { principal: vouched, scopes: await world.scopesOf({ principal: vouched, signedIn: true }) };
  const header = req.headers.authorization;
  let principal: string | null = null;
  if (header !== undefined) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    principal = bearer ? await world.verify(bearer) : null;
    // A pass that was shown and does not verify is refused, never taken as no pass.
    if (!principal) throw new WorldOSError("UNAUTHENTICATED", "this pass does not verify here");
  }
  if (!world.owner) return { principal, scopes: await world.scopesOf({ principal: world.openPrincipal }) };
  return { principal, scopes: principal ? await world.scopesOf({ principal, signedIn: true }) : [] };
}

/** A body past the limit: answered 413. */
class TooLarge extends Error {}
/** A body that did not arrive in time: answered 408. */
class TooSlow extends Error {}

/**
 * The request's JSON body, or undefined when it has none. A body past
 * `limit` is refused as soon as that is known: from its declared length
 * before a byte is read, or else at the byte that passes it. One that has
 * not arrived whole within `waitMs` is given up on, so a client that opens
 * a request and sends nothing holds nothing here for longer than that.
 */
function readJson(req: IncomingMessage, limit: number, waitMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => reject(new TooSlow()), waitMs);
    req.once("end", () => clearTimeout(late));
    req.once("close", () => clearTimeout(late));
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (refused) {
        if (size > limit + DRAIN_BYTES) req.destroy();
        return;
      }
      if (size > limit) {
        refused = true;
        chunks.length = 0;
        reject(new TooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (refused) return;
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new WorldOSError("INVALID_RECORD", "body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

/** Refuses a request whose body is not going to be read, and stops reading it soon after. */
function refuseUnread(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  let dropped = 0;
  req.on("data", (chunk: Buffer) => {
    dropped += chunk.length;
    if (dropped > DRAIN_BYTES) req.destroy();
  });
  req.resume();
  json(res, status, body, { connection: "close", ...headers });
}

const plainAddress = (a: string): string => (a.startsWith("::ffff:") ? a.slice("::ffff:".length) : a);

/**
 * The address a visitor without a pass is known by. The connection's own, unless it comes from a proxy the
 * operator names: then the last address in `X-Forwarded-For` that is not such a proxy, which is the one the
 * nearest trusted proxy saw. Anything further left in that header is the client's own claim, and is not read.
 */
function clientAddress(req: IncomingMessage, trustedProxies: string[]): string {
  const peer = plainAddress(req.socket.remoteAddress ?? "");
  if (!trustedProxies.includes(peer)) return peer;
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((a) => plainAddress(a.trim()))
    .filter((a) => a !== "");
  for (let i = forwarded.length - 1; i >= 0; i--) if (!trustedProxies.includes(forwarded[i]!)) return forwarded[i]!;
  return peer;
}

/** A token bucket for one asker, the least recently made forgotten past MAX_ASKERS. `holds` is how much it lets through at once. */
function askerRate(askers: Map<string, RateLimiter>, key: string, perMinute: number, holds: number = perMinute): RateLimiter {
  let limiter = askers.get(key);
  if (!limiter) {
    if (askers.size >= MAX_ASKERS) askers.delete(askers.keys().next().value as string);
    limiter = createRateLimiter(perMinute, holds);
    askers.set(key, limiter);
  }
  return limiter;
}

/** Whether a request says its sender wants no answer (RFC 7240). */
const wantsNoAnswer = (req: IncomingMessage): boolean =>
  String(req.headers.prefer ?? "")
    .split(/[,;]/)
    .some((part) => part.trim().toLowerCase() === "return=minimal");

/**
 * Answers a request under `plugins/`, and returns true; false for any
 * other path. `key` is the object the world's counts are kept against, and
 * `vouched` the writer a host in front of this one vouches for, if any.
 */
export async function handlePluginRoute(key: object, world: PluginRouteWorld, req: IncomingMessage, res: ServerResponse, path: string, vouched: string | undefined): Promise<boolean> {
  if (path !== "plugins" && !path.startsWith("plugins/")) return false;
  const segments = path.split("/").slice(1);
  admit(world, req, res);

  if (segments.length === 2) {
    await handleRequest(key, world, req, res, segments[0]!, segments[1]!, vouched);
    return true;
  }
  if (segments.length === 3 && segments[1] === "topics") {
    // What a plugin told visitors is read by anyone who can read the world, with no pass.
    if (req.method === "OPTIONS") {
      preflight(world, req, res, "GET");
      return true;
    }
    const [name, , topic] = segments as [string, string, string];
    const latest = VISITOR_NAME.test(name) && VISITOR_NAME.test(topic) ? world.plugins?.told(name, topic) : undefined;
    if (!latest) throw new WorldOSError("NOT_FOUND", "no plugin here tells visitors on that topic");
    if (req.method !== "GET") throw new WorldOSError("UNSUPPORTED_PATH", `a topic is read with GET, not ${req.method}`);
    json(res, 200, latest);
    return true;
  }
  if (segments.length === 3 && segments[1] === "data") {
    await handleData(key, world, req, res, segments[0]!, segments[2]!, vouched);
    return true;
  }
  if (req.method === "OPTIONS") {
    preflight(world, req, res, "POST");
    return true;
  }
  throw new WorldOSError("NOT_FOUND", "no plugin answers here");
}

async function handleRequest(key: object, world: PluginRouteWorld, req: IncomingMessage, res: ServerResponse, name: string, verb: string, vouched: string | undefined): Promise<void> {
  if (req.method === "OPTIONS") return preflight(world, req, res, "POST");
  const host = world.plugins;
  const rule = VISITOR_NAME.test(name) && VISITOR_NAME.test(verb) ? host?.offer(name)?.requests?.[verb] : undefined;
  if (!host || !rule) throw new WorldOSError("NOT_FOUND", "no plugin here offers that");
  if (req.method !== "POST") throw new WorldOSError("UNSUPPORTED_PATH", `a plugin is asked with POST, not ${req.method}`);

  const send = wantsNoAnswer(req);
  const limit = send ? MAX_SEND_BYTES : MAX_REQUEST_BYTES;
  const tooLarge = { code: "INVALID_RECORD", message: `a ${send ? "send" : "request"}'s body is at most ${limit} bytes` };
  const declared = Number(req.headers["content-length"]);
  const refuse = (error: WorldOSError): void => {
    const status = { UNAUTHENTICATED: 401, FORBIDDEN: 403, RATE_LIMITED: 429, UNAVAILABLE: 503 }[error.code as string] ?? 500;
    const retry = (error.detail as { retry_after_s?: number } | undefined)?.retry_after_s;
    refuseUnread(req, res, status, { code: error.code, message: error.message }, retry === undefined ? {} : { "retry-after": String(retry) });
  };

  // Everything from here to the body is decided without reading it.
  if (send && rule.send !== true) return refuse(new WorldOSError("FORBIDDEN", `the verb ${verb} does not take sends`));
  if (declared > limit) return refuseUnread(req, res, 413, tooLarge);
  let asker: Awaited<ReturnType<typeof askerOf>>;
  try {
    asker = await askerOf(world, req, vouched);
    checkWho(world, rule.who, asker);
  } catch (error) {
    if (error instanceof WorldOSError) return refuse(error);
    throw error;
  }
  const p = pacingOf(key, world.settings);
  const askerKey = asker.principal ?? `at:${clientAddress(req, world.settings.trustedProxies)}`;
  const perSender = world.settings.sendsPerAskerPerSecond ?? DEFAULT_SENDS_PER_ASKER_PER_SECOND;
  const perAsker = world.settings.requestsPerAskerPerMinute ?? DEFAULT_REQUESTS_PER_ASKER_PER_MINUTE;
  // A send is counted by the second, and only against sends.
  const rates = send ? [askerRate(p.senders, askerKey, perSender * 60, perSender).take(), p.worldSends.take()] : [askerRate(p.askers, askerKey, perAsker).take(), p.world.take()];
  for (const taken of rates) {
    if (!taken.ok) return refuse(new WorldOSError("RATE_LIMITED", `too many ${send ? "sends" : "requests"} to this world's plugins`, { retry_after_s: taken.retryAfterS }));
  }
  if (host.state(name) !== "running") return refuse(new WorldOSError("UNAVAILABLE", `the plugin ${name} is not running`));
  if ((p.inFlight.get(name) ?? 0) >= MAX_IN_FLIGHT) return refuse(new WorldOSError("UNAVAILABLE", `the plugin ${name} is busy`, { retry_after_s: 1 }));

  // The body is read before a place among the plugin's requests is taken: a place is held only while the
  // plugin works, never while a client is slow to send.
  let body: unknown;
  try {
    body = (await readJson(req, limit, world.bodyWaitMs)) ?? null;
  } catch (error) {
    if (error instanceof TooLarge) return json(res, 413, tooLarge, { connection: "close" });
    if (error instanceof TooSlow) {
      // Answered, and the connection cut: whatever the client still means to send is not waited for.
      res.once("finish", () => req.socket.destroy());
      return json(res, 408, { code: "UNAVAILABLE", message: `a request's body arrives within ${world.bodyWaitMs} ms` }, { connection: "close" });
    }
    throw error;
  }
  const flying = p.inFlight.get(name) ?? 0;
  if (flying >= MAX_IN_FLIGHT) return json(res, 503, { code: "UNAVAILABLE", message: `the plugin ${name} is busy` }, { "retry-after": "1" });

  p.inFlight.set(name, flying + 1);
  const release = (): void => {
    const left = (p.inFlight.get(name) ?? 1) - 1;
    if (left > 0) p.inFlight.set(name, left);
    else p.inFlight.delete(name);
  };
  if (send) {
    if (carriesBytes(body)) {
      release();
      throw new WorldOSError("INVALID_RECORD", "a send's body is JSON, and carries no $bytes");
    }
    // The plugin hears it as it hears a request, and keeps its place until its handler is done; whatever it
    // answers is dropped. The visitor is answered now.
    void host
      .ask(name, verb, { principal: asker.principal, scopes: asker.scopes, body }, world.waitMs)
      .catch(() => undefined)
      .finally(release);
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return;
  }
  try {
    if (carriesBytes(body)) throw new WorldOSError("INVALID_RECORD", "a request's body is JSON, and carries no $bytes");

    let answer: { status?: unknown; body?: unknown } | null;
    try {
      answer = (await host.ask(name, verb, { principal: asker.principal, scopes: asker.scopes, body }, world.waitMs)) as typeof answer;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "TIMEOUT") return json(res, 503, { code: "UNAVAILABLE", message: `the plugin ${name} did not answer in ${world.waitMs} ms` });
      return json(res, 502, { code: "BAD_PLUGIN_ANSWER", message: `the plugin ${name} failed to answer` });
    }
    const status = answer?.status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
      return json(res, 502, { code: "BAD_PLUGIN_ANSWER", message: `the plugin ${name} answered with no status from 200 to 599` });
    }
    if (status === 204) {
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
      return;
    }
    const payload = JSON.stringify(answer?.body ?? null);
    if (Buffer.byteLength(payload) > MAX_ANSWER_BYTES) {
      return json(res, 502, { code: "BAD_PLUGIN_ANSWER", message: `the plugin ${name}'s answer is over ${MAX_ANSWER_BYTES} bytes` });
    }
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(payload);
  } finally {
    release();
  }
}

/**
 * Answers a read of a plugin's data: the newest bytes it holds under a name, as plain bytes. Decided as a request
 * is, in the same order: the name must be one the manifest declares, then who is asking and whether they may, then
 * the rate. Only then is it said whether anything is held, so a visitor who may not read learns nothing of it. The
 * bytes change under the same address, so nothing may keep a copy of the answer.
 */
async function handleData(key: object, world: PluginRouteWorld, req: IncomingMessage, res: ServerResponse, name: string, data: string, vouched: string | undefined): Promise<void> {
  if (req.method === "OPTIONS") return preflight(world, req, res, "GET");
  const host = world.plugins;
  const rule = VISITOR_NAME.test(name) && VISITOR_NAME.test(data) ? host?.offer(name)?.data?.[data] : undefined;
  if (!host || !rule || !Object.hasOwn(host.offer(name)!.data!, data)) throw new WorldOSError("NOT_FOUND", "no plugin here holds data of that name");
  if (req.method !== "GET") throw new WorldOSError("UNSUPPORTED_PATH", `data is read with GET, not ${req.method}`);
  const asker = await askerOf(world, req, vouched);
  checkWho(world, rule.who, asker);
  const p = pacingOf(key, world.settings);
  const askerKey = asker.principal ?? `at:${clientAddress(req, world.settings.trustedProxies)}`;
  for (const taken of [askerRate(p.readers, askerKey, DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE).take(), p.worldReads.take()]) {
    if (!taken.ok) throw new WorldOSError("RATE_LIMITED", "too many reads of this world's plugins' data", { retry_after_s: taken.retryAfterS });
  }
  const bytes = host.held(name, data);
  if (!bytes) throw new WorldOSError("NOT_FOUND", `the plugin ${name} holds nothing under that name yet`);
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(bytes);
}

/** Throws unless the asker may use a verb open to `who`. */
function checkWho(world: PluginRouteWorld, who: RequestWho, asker: { principal: string | null; scopes: AclRow["scope"][] }): void {
  if (who === "reader") return;
  // In a world with an owner a scope is held by a named visitor: no pass is no name.
  if (world.owner && asker.principal === null) throw new WorldOSError("UNAUTHENTICATED", "sign in to ask this");
  if (!asker.scopes.includes(who)) throw new WorldOSError("FORBIDDEN", `this needs the ${who} scope in this world`);
}
