// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The process host's op ingress: HTTP/1.1 + JSON on the namespace paths
 * themselves (§2.0, frozen — "the anti-goal made structural").
 *
 * There is no second entrance. Every request becomes the same §7 envelope
 * the core takes from anywhere else, so nothing can reach the store by a
 * route the pipeline does not see.
 *
 * The status mapping below is a DECISION this file makes: the design
 * enumerates the error set and each code's shell behaviour, but does not
 * pin HTTP statuses. Written down here rather than left to a reader to
 * infer from the numbers.
 */
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { PUBLISHED_FILE, PUBLISHED_TYPES } from "./plugins/files.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkGrant, createWorldOS, type Asker, type WorldOS } from "../index.js";
import { forbidden, invalidRecord, WorldOSError, type ErrorCode } from "../errors.js";
import { blockRoute, wakeRoute } from "../core/namespace.js";
import { createBearerVerifier, type TrustedIssuer } from "./identity.js";
import { createChangesNotifier, type ChangesNotifier, type NoticeSocket } from "./changes.js";
import { createProcessHost, type ProcessHost } from "./index.js";
import { createLabels, type Labels } from "./labels.js";
import { Admission, answerHealth, DRAIN_MS, type Readiness } from "./lifecycle.js";
import { floorPage } from "./page.js";
import { PaletteRefusal, paletteName, removePaletteFile, writePaletteFile } from "./palette-write.js";
import { worldPicture, writeWorldPicture } from "./picture.js";
import { createRateLimiter, effectiveLimits, limitsOf, storeBytesUsed, type RateLimiter, type WorldLimits } from "./limits.js";
import type { PluginHost, PluginLogEntry } from "./plugins/index.js";
import { isDocumentEntry } from "./document-entry.js";
import { BODY_WAIT_MS, handlePluginRoute, pluginSettingsOf, REQUEST_WAIT_MS, vouchedPlugins, type PluginRouteSettings, type PluginRouteWorld } from "./plugin-routes.js";
import type { AclRow, Meter, PaletteManifest, Precondition } from "../types.js";
import { answerMetrics, bothMeters, createRegistry, observeWrites, scopedMeter } from "./metrics.js";

/** Error code -> status. The mapping is ours; the codes are the design's. */
const STATUS: Record<ErrorCode, number> = {
  INVALID_RECORD: 400, // fix client-side
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403, // surface; never retry silently
  NOT_FOUND: 404,
  UNSUPPORTED_PATH: 404, // shell bug; surface loudly
  LEASE_HELD: 423, // WebDAV's Locked — a live foreign lease, not a conflict
  CONFLICT: 412, // a precondition failed, which is what 412 means
  STORE_FAILED: 500,
  RATE_LIMITED: 429, // wait Retry-After, then retry
  QUOTA_EXCEEDED: 507, // the world's store is full: surface to its owner; deleting frees room
  UNAVAILABLE: 503, // no answer in time: a write's outcome is unknown, so retry with the same X-Rid
};

/**
 * The Floor serves every read to `open-world` (§5.1 seeds that grant, and
 * `public_read` is true). A world that grows past the Floor terminates
 * identity through `verifyPrincipal` instead; nothing here is the identity
 * story, and it must not become it.
 */
const FLOOR_PRINCIPAL = "open-world";

/**
 * §7 requires ONE attachment per shell session, and the header is how an
 * HTTP shell says which it is. It matters more than it looks: `rid`
 * dedupe is scoped by attachment, so two shells sharing an attachment id
 * would dedupe each other's writes (see `acksByRid` in the core).
 * Defaulted rather than required so `curl` is usable, and the
 * default is a single shared session, which is exactly what one anonymous
 * caller is.
 */
const attachmentOf = (req: IncomingMessage): string => {
  const claimed = (req.headers["x-attachment"] as string | undefined) ?? "anonymous-shell";
  // The `plugin:` prefix is the plugin host's (worldos-plugin-hosting.md
  // §2.1). A shell presenting a plugin's attachment would share its `rid`
  // dedupe, and once leases exist could release them.
  if (claimed.startsWith("plugin:")) throw new WorldOSError("FORBIDDEN", "attachments starting plugin: belong to the plugin host");
  return claimed;
};

/** The largest body a write is read with; a larger one is refused before it is read whole. */
const MAX_BODY_BYTES = 1024 * 1024;

/** A body past MAX_BODY_BYTES: answered 413, which no error code of the design's names. */
class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<unknown> {
  // Past the limit the rest is read and dropped, so the refusal reaches a client still sending.
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((ok, fail) => {
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    req.on("end", () => ok());
    req.on("error", fail);
  });
  if (size > MAX_BODY_BYTES) throw new BodyTooLarge(`a body is at most ${MAX_BODY_BYTES} bytes`);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new WorldOSError("INVALID_RECORD", "body is not valid JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The precondition, off the wire — ONLY the two spellings §5.3 names.
 *
 *   If-Match: <seq>            -> { match: seq }
 *   ?if_absent=<floor|none>    -> { absent: floor | "none" }
 *
 * `{ tombstone }` has no wire spelling in the design, so this binding
 * gives it none. Inventing one here would put a wire format in a Floor
 * server that no specification describes, and the first client to use
 * it would make it permanent — a worse outcome than the form being
 * briefly unreachable over HTTP while it works through the core.
 *
 * A malformed value is INVALID_RECORD rather than a silently dropped
 * precondition: §7's fail-closed rule means a guard a client asked for
 * and did not get must never look like one that passed.
 */
function preconditionOf(req: IncomingMessage, url: URL): { precondition?: Precondition } {
  const ifMatch = req.headers["if-match"];
  const ifAbsent = url.searchParams.get("if_absent");

  if (ifMatch !== undefined && ifAbsent !== null) {
    throw invalidRecord("If-Match and ?if_absent are mutually exclusive — one precondition per write (§7)");
  }

  if (ifMatch !== undefined) {
    // The seq as an entity-tag (`"41"`, RFC 9110's form and the client-hints
    // profile's), or bare (`41`), which the first shells sent.
    const raw = (Array.isArray(ifMatch) ? ifMatch[0] : ifMatch).trim();
    const seq = Number(/^"(\d+)"$/.exec(raw)?.[1] ?? raw);
    if (!Number.isInteger(seq) || seq < 1) {
      throw invalidRecord(`If-Match must be a positive integer seq, quoted or bare, got ${String(ifMatch)}`);
    }
    return { precondition: { match: seq } };
  }

  if (ifAbsent !== null) {
    if (ifAbsent === "none") return { precondition: { absent: "none" } };
    const floor = Number(ifAbsent);
    if (!Number.isInteger(floor) || floor < 0) {
      throw invalidRecord(`?if_absent must be a retention_floor integer or "none", got ${ifAbsent}`);
    }
    return { precondition: { absent: floor } };
  }

  return {};
}

/** The bus topic the plugin answering for a planet's regions handles block edits on. */
export const BLOCK_EDIT_TOPIC = "planet/block-edit";
/** The bus topic the same plugin handles a wake on: a visitor has arrived in an area, or is still there. */
export const WAKE_TOPIC = "planet/wake";
/** How long a block edit waits for the region's answer before the shell is told to try again. */
const BLOCK_EDIT_WAIT_MS = 5_000;

/** What the ingress needs beyond the core to take a block edit. */
interface BlockEdits {
  /** The writer's name from a bearer token, or null when it does not verify. */
  verify: (token: string) => Promise<string | null>;
  /** Ask the planet's regions on the bus; undefined when the world has no plugins. */
  ask?: (body: unknown) => Promise<unknown>;
  /** Tell the planet's regions a visitor is in an area, on the bus; undefined when the world has no plugins. */
  wake?: (body: unknown) => Promise<unknown>;
  /** The planet descriptions this world takes edits for. */
  planets: string[];
  /** The world documents those descriptions, and the world's placements description, are for. */
  documents: string[];
}

/**
 * Waking an area: a visitor with a pass has arrived in it, or is still
 * there, and the plugin answering for the planet's regions starts the
 * region if it is stopped and keeps it running. It takes the pass a write
 * takes and is verified the same way, so nothing unauthenticated starts a
 * region; it changes no node and fires no action.
 */
async function handleWake(edits: BlockEdits, req: IncomingMessage, res: ServerResponse, target: NonNullable<ReturnType<typeof wakeRoute>>): Promise<void> {
  res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
    });
    res.end();
    return;
  }
  if (req.method !== "POST") throw new WorldOSError("UNSUPPORTED_PATH", `an area is woken with POST, not ${req.method}`);
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const principal = bearer ? await edits.verify(bearer) : null;
  if (!principal) throw new WorldOSError("UNAUTHENTICATED", "waking an area takes a writer's pass: sign in");
  if (!edits.wake) return send(res, 503, { code: "UNAVAILABLE", message: "nothing answers for this planet's regions" });
  let answer: { status?: unknown; body?: unknown };
  try {
    answer = (await edits.wake({ principal, area: target.area })) as typeof answer;
  } catch (error) {
    return send(res, 503, { code: "UNAVAILABLE", message: `the planet's regions did not answer: ${(error as Error).message}` });
  }
  const status = typeof answer?.status === "number" && answer.status >= 200 && answer.status < 600 ? answer.status : 502;
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  return send(res, status, answer?.body ?? null);
}

/**
 * A block edit on a planet: a session write, and so the one route
 * here that takes a bearer token. The writer is verified first, so nothing
 * unauthenticated reaches the region. The edit then goes on the bus to the
 * plugin answering for the planet's regions, which decides it (the planet's
 * policy, reach, rate and the region's own rules) and says what to answer.
 * `If-Match` names, as a quoted tag, the node the shell expects to find, so
 * an edit made against a stale view never changes some other block. CORS is
 * open: a shell on any origin writes with its own token, never a cookie.
 */
async function handleBlockEdit(edits: BlockEdits, req: IncomingMessage, res: ServerResponse, target: NonNullable<ReturnType<typeof blockRoute>>): Promise<void> {
  res.setHeader("access-control-allow-origin", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "PUT, DELETE",
      "access-control-allow-headers": "authorization, content-type, if-match",
      "access-control-max-age": "600",
    });
    res.end();
    return;
  }
  if (req.method !== "PUT" && req.method !== "DELETE") throw new WorldOSError("UNSUPPORTED_PATH", `a block takes PUT or DELETE, not ${req.method}`);
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const principal = bearer ? await edits.verify(bearer) : null;
  if (!principal) throw new WorldOSError("UNAUTHENTICATED", "a block edit is a session write: sign in");
  const tag = /^"([^"]+)"$/.exec(String(req.headers["if-match"] ?? "").trim())?.[1];
  if (!tag) throw invalidRecord('a block edit names the node it expects to find in If-Match, quoted: "air"');
  const body = (await readBody(req)) ?? {};
  if (!edits.ask) return send(res, 503, { code: "UNAVAILABLE", message: "nothing answers for this planet's regions" });
  let answer: { status?: unknown; body?: unknown };
  try {
    answer = (await edits.ask({ principal, method: req.method, area: target.area, pos: target.pos, expect: tag, body })) as typeof answer;
  } catch (error) {
    return send(res, 503, { code: "UNAVAILABLE", message: `the planet's regions did not answer: ${(error as Error).message}` });
  }
  const status = typeof answer?.status === "number" && answer.status >= 200 && answer.status < 600 ? answer.status : 502;
  return send(res, status, answer?.body ?? null);
}

/**
 * The world's identity settings, from `worldos.config.json` in its directory
 * (none when it has no such file), and the planet descriptions it takes
 * edits for (`planets`). Every issuer must name the world's clients there.
 */
export interface WorldConfig {
  issuers: TrustedIssuer[];
  planets: string[];
  /** The one identity (`<issuer>#<sub>`) whose pass writes placements; none means the open Floor. */
  owner?: string;
  /** The absolute URL of this world's placements description, vouched for at `.well-known/placement-writes.json`. */
  description?: string;
  /**
   * The world documents this world's descriptions are for: each a document's URL, or an origin for every
   * document on it. The vouching files list them, and a shell uses a visitor's pass here only for a world it
   * finds among them. A description is a public file any world can name; without this list a world that named
   * this one's description would have its visitors' passes used here in its own name. Empty: no world is
   * vouched for, and no shell that checks offers editing.
   */
  documents: string[];
  /** Entries of `documents`, the world's or its plugins', that are not addresses written in full, and so are not listed. */
  documentsIgnored?: string[];
  /** The room this world's writes are told in (client-hints profile, **The change notice**), and the topic they name. */
  changes?: { address: string; session: string; credential?: string; topic?: string };
  /** The world's own limits; the operator's cap them (limits.ts). */
  limits: WorldLimits;
  /**
   * Where the world's plugin bus listens, when not loopback only. A plugin that runs in another container (a
   * planet's Luanti proxy) dials the bus by this host's name, which loopback never answers.
   */
  bus?: { binds: string[] };
  /** The world's settings for what visitors reach of its plugins (plugin-routes.ts). */
  plugins: PluginRouteSettings;
}

/** The members of a `documents` list that are not addresses written in full, as the operator is told them. */
function notEntries(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((d) => typeof d !== "string" || !isDocumentEntry(d)).map((d) => (typeof d === "string" ? d : JSON.stringify(d)));
}

/**
 * The folders from `root` down to `file`, ending in the file's own name, or null when `file` is not under
 * `root`. Both are given as they really are, links followed. A file on another drive or share has no way to it
 * from `root`: the platform then gives its whole address, which does not begin with `..` and may well have a
 * folder of any name in it, so that is refused before anything is read from the parts.
 */
export function placeUnder(root: string, file: string, p: Pick<typeof import("node:path"), "relative" | "isAbsolute" | "sep"> = { relative, isAbsolute, sep }): string[] | null {
  const way = p.relative(root, file);
  if (way === "" || p.isAbsolute(way)) return null;
  const parts = way.split(p.sep);
  return parts[0] === ".." ? null : parts;
}

/**
 * The world's settings, from `worldos.config.json` in its directory (none
 * when it has no such file): the identity settings, the planet
 * descriptions it takes edits for (`planets`), who owns its placements
 * (`owner`) and where its own description is (`description`). Every issuer
 * must name the world's clients.
 */
export function identityOf(dir: string): WorldConfig {
  const file = join(dir, "worldos.config.json");
  if (!existsSync(file)) return { issuers: [], planets: [], documents: [], limits: {}, plugins: pluginSettingsOf(undefined, []) };
  const c = JSON.parse(readFileSync(file, "utf8")) as { identity?: { issuers?: TrustedIssuer[] }; planets?: unknown; documents?: unknown; owner?: unknown; description?: unknown; changes?: { address?: unknown; session?: unknown; credential?: unknown; topic?: unknown }; limits?: unknown; bus?: { binds?: unknown }; plugins?: unknown };
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const issuers = (c.identity?.issuers ?? []).filter((i) => typeof i?.issuer === "string");
  for (const i of issuers) {
    if (!Array.isArray(i.clients) || i.clients.length === 0) throw new Error(`worldos.config.json: issuer ${i.issuer} names no clients; a token is taken only when issued to one of the world's own clients`);
  }
  const binds = strings(c.bus?.binds);
  const documents = strings(c.documents).filter(isDocumentEntry);
  // One list for the world: what may edit it may use its plugins, unless the plugins are given a list of their own.
  const plugins = pluginSettingsOf(c.plugins, documents);
  const ignored = [...notEntries(c.documents), ...notEntries((c.plugins as { documents?: unknown } | null | undefined)?.documents)];
  return {
    issuers,
    planets: strings(c.planets),
    documents,
    ...(ignored.length > 0 ? { documentsIgnored: ignored } : {}),
    limits: limitsOf(c.limits),
    plugins,
    ...(binds.length > 0 ? { bus: { binds } } : {}),
    ...(typeof c.owner === "string" && c.owner ? { owner: c.owner } : {}),
    ...(typeof c.description === "string" && c.description ? { description: c.description } : {}),
    ...(c.changes && typeof c.changes.address === "string" && typeof c.changes.session === "string"
      ? {
          changes: {
            address: c.changes.address,
            session: c.changes.session,
            ...(typeof c.changes.credential === "string" ? { credential: c.changes.credential } : {}),
            ...(typeof c.changes.topic === "string" && c.changes.topic ? { topic: c.changes.topic } : {}),
          },
        }
      : {}),
  };
}

/**
 * What a vouching file says: the descriptions this store takes writes for, and for each the documents it is
 * for. One world's documents are listed under its own descriptions only.
 */
export function vouching(descriptions: string[], documents: string[]): { descriptions: string[]; documents: Record<string, string[]> } {
  return { descriptions, documents: Object.fromEntries(descriptions.map((d) => [d, documents])) };
}

/**
 * The topic a world's notices name, read from its config as each is told: whoever keeps the world's access may give
 * it one or take it away while the store runs. A config caught mid-write keeps the last topic read.
 */
function liveTopic(dir: string, first: string | undefined): () => string | undefined {
  let last = first;
  return () => {
    try {
      last = identityOf(dir).changes?.topic;
    } catch {
      /* mid-write, or broken: the last topic stands */
    }
    return last;
  };
}

/**
 * An open world: its core, what the ingress needs beyond it, and who may
 * write its placements. One per directory; `serveFloor` serves one and
 * `serveWorlds` (worlds.ts) serves every directory under a root.
 */
export interface OpenWorld {
  /** The world's directory. */
  dir: string;
  wos: WorldOS;
  edits: BlockEdits;
  config: WorldConfig;
  host: ProcessHost;
  plugins?: PluginHost;
  /** Tells the world's changes room of a write, when the config names one. */
  changes?: ChangesNotifier;
  /** The limits in force: the world's own, capped by the operator's. */
  limits: WorldLimits;
  /** Paces the world's writes, when it has a write rate. */
  rate?: RateLimiter;
  /** The names the owner knows the people they shared with by, for a world with an owner. */
  labels?: Labels;
  /** The shared library's folder, when the operator gives one. */
  library?: string;
  /** What the plugin routes need of this world: its settings, its plugins, and how a visitor is known. */
  pluginRoutes: PluginRouteWorld;
  close(): Promise<void>;
}

const LIBRARY_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A style's name, as the client-hints profile has it: lower-case letters, digits and `-`. */
const STYLE_NAME = /^[a-z0-9-]{1,32}$/;

/**
 * The library's items as palette entries: `library.json`'s `items`, each
 * kept only with a `ref` under `library/`, and its `styles` only where the
 * key is a style name and the value a file under `library/` (client-hints
 * profile, **Styles**). Read on each
 * palette read, so a library put in place while the store runs is offered
 * without a restart; a missing or broken `library.json` offers nothing.
 */
function libraryEntries(dir: string | undefined): unknown[] {
  if (!dir) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "library.json"), "utf8"));
  } catch {
    return [];
  }
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const inLibrary = (v: unknown): v is string => typeof v === "string" && /^library\/[^/]+$/.test(v);
  return items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const i = item as Record<string, unknown>;
    if (!inLibrary(i.ref)) return [];
    const styles =
      i.styles && typeof i.styles === "object" && !Array.isArray(i.styles)
        ? Object.fromEntries(Object.entries(i.styles as Record<string, unknown>).filter(([k, v]) => STYLE_NAME.test(k) && inLibrary(v)))
        : {};
    return [
      {
        ref: i.ref,
        asset: i.ref,
        label: typeof i.label === "string" && i.label ? i.label : i.ref.slice("library/".length).replace(/\.[^.]*$/, ""),
        ...(inLibrary(i.thumbnail) ? { thumbnail: i.thumbnail } : {}),
        ...(Object.keys(styles).length > 0 ? { styles } : {}),
        defaults: {},
      },
    ];
  });
}

/** A write past the world's rate is refused before it reaches the core. */
function paced(world: OpenWorld): void {
  const taken = world.rate?.take();
  if (taken && !taken.ok) {
    throw new WorldOSError("RATE_LIMITED", `this world takes at most ${world.limits.writesPerMinute} writes a minute`, { retry_after_s: taken.retryAfterS });
  }
}

/** A put that would take the store past its size is refused; reads and deletes go on, so an owner can free room. */
function roomFor(world: OpenWorld, body: unknown): void {
  const limit = world.limits.storeBytes;
  if (limit === undefined) return;
  const used = storeBytesUsed(world.dir);
  const adding = Buffer.byteLength(JSON.stringify(body ?? null));
  if (used + adding > limit) {
    throw new WorldOSError("QUOTA_EXCEEDED", `this world's store is full (${used} of ${limit} bytes)`, { limit, used });
  }
}

/**
 * Where a host serving many worlds (`serveWorlds`) puts the writer the host in front of it vouches for, once it has
 * checked that host's reader credential. A symbol, so no header a client sends can set it.
 */
export const VOUCHED_WRITER = Symbol("vouched writer");
/** A request that may carry a vouched writer. */
export type VouchedRequest = IncomingMessage & { [VOUCHED_WRITER]?: string };

/**
 * Who a request is, for a world with an owner: the bearer must verify
 * against the world's issuers, and the principal it names is who the op
 * runs as, so the grants table decides what they may do (§5.2). Identity
 * terminates here, at the door. A world with no owner is the open Floor,
 * and every request is its `open-world` principal. A writer the host in
 * front of the store vouches for (VOUCHED_WRITER) is that writer, held to
 * the same grants.
 */
async function askerOf(world: OpenWorld, req: IncomingMessage): Promise<Asker> {
  if (!world.config.owner) return { principal: FLOOR_PRINCIPAL };
  const vouched = (req as VouchedRequest)[VOUCHED_WRITER];
  if (vouched !== undefined) return { principal: vouched, signedIn: true };
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const principal = bearer ? await world.edits.verify(bearer) : null;
  if (!principal) throw new WorldOSError("UNAUTHENTICATED", "sign in to edit this world");
  return { principal, signedIn: true };
}

/** The scopes an `acl/` body asks for, held to what a grant may give. */
function scopesIn(body: unknown, target: string): AclRow["scope"][] {
  const scopes = (body as { scopes?: unknown } | undefined)?.scopes;
  checkGrant(target, scopes);
  return scopes;
}

/**
 * The grants routes: §5.2's `acl/*`, which need `owner`, and the
 * self-read, which needs only a verified principal. A grant may carry the
 * name the owner knows the person by. Answers and returns true for an
 * `acl` path, false for any other.
 */
async function handleAcl(world: OpenWorld, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  if (path !== "acl" && !path.startsWith("acl/")) return false;
  const { wos } = world;
  const asker = await askerOf(world, req);

  if (req.method === "GET" && path === "acl/self") {
    // Private and never cached: it varies by who asks, and the snapshot must not (§3.5).
    const payload = JSON.stringify({ scopes: await wos.scopesOf(asker) });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "private, no-store", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
    return true;
  }
  if (req.method === "GET" && path === "acl") {
    const grants = (await wos.grants(asker)).map((g) => {
      const label = world.labels?.get(g.principal);
      return label ? { ...g, label } : g;
    });
    send(res, 200, { grants });
    return true;
  }

  const target = path.startsWith("acl/") ? decodeURIComponent(path.slice("acl/".length)) : "";
  if (target !== "" && target !== "self" && (req.method === "PUT" || req.method === "DELETE")) {
    const body = req.method === "PUT" ? ((await readBody(req)) as { scopes?: unknown; label?: unknown } | undefined) : undefined;
    const label = body?.label;
    if (label !== undefined && typeof label !== "string") throw invalidRecord("a grant's label is text");
    const scopes = req.method === "DELETE" ? [] : scopesIn(body, target);
    await wos.grant(asker, target, scopes);
    if (scopes.length === 0) world.labels?.remove(target);
    else if (label !== undefined) world.labels?.set(target, label);
    send(res, 200, { principal: target, scopes: [...new Set(scopes)].sort() });
    return true;
  }
  throw new WorldOSError("UNSUPPORTED_PATH", `no backend routes ${req.method} /${path}`);
}

/**
 * A write to a palette file (`PUT` or `DELETE` of `assets/<name>`), which
 * needs the `palette` scope. The body is checked for what it is and how
 * big (palette-write.ts). A write that lands is published as
 * `prefab-changed` naming the file, and told in the changes room. It
 * writes no row, so `world_seq` does not advance and the event carries the
 * current one (§3.5). CORS is open: a shell or page on any origin writes
 * with its own pass, never a cookie.
 */
async function handlePaletteWrite(world: OpenWorld, req: IncomingMessage, res: ServerResponse, target: NonNullable<ReturnType<typeof paletteName>>): Promise<void> {
  const asker = await askerOf(world, req);
  if (!(await world.wos.scopesOf(asker)).includes("palette")) throw forbidden(asker.principal, "palette");
  paced(world);
  if (req.method === "PUT") {
    try {
      await writePaletteFile(world.dir, target, req);
    } catch (error) {
      if (error instanceof PaletteRefusal) return send(res, error.status, { code: "INVALID_RECORD", message: error.message });
      throw error;
    }
  } else if (!removePaletteFile(world.dir, target.name)) {
    throw new WorldOSError("NOT_FOUND", `no palette file at /assets/${target.name}`);
  }
  const ref = `assets/${target.name}`;
  const worldSeq = Number((await world.host.store.meta("world_seq")) ?? "0");
  await world.host.publish({ kind: "prefab-changed", world_seq: worldSeq, ref });
  world.changes?.paletteChanged(ref, worldSeq);
  return send(res, 200, { ref });
}

/** A write of the world's own picture, which only its owner makes. */
async function handlePictureWrite(world: OpenWorld, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const asker = await askerOf(world, req);
  if (!(await world.wos.scopesOf(asker)).includes("owner")) throw forbidden(asker.principal, "owner");
  paced(world);
  try {
    return send(res, 200, { type: await writeWorldPicture(world.dir, req) });
  } catch (error) {
    if (error instanceof PaletteRefusal) return send(res, error.status, { code: "INVALID_RECORD", message: error.message });
    throw error;
  }
}

/** A browser's preflight for a palette write: PUT and DELETE, with a pass. */
function palettePreflight(res: ServerResponse): void {
  res.writeHead(204, {
    "access-control-allow-methods": "GET, PUT, DELETE",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "600",
  });
  res.end();
}

/** The palette as the wire carries it: an entry's thumbnail and bindings only when it has them. */
function paletteWire(manifest: PaletteManifest): unknown {
  return {
    ...manifest,
    prefabs: manifest.prefabs.map(({ bindings, ...entry }) => (bindings.length > 0 ? { ...entry, bindings } : entry)),
  };
}

/** A path segment decoded, or undefined when its escapes are not valid. */
function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** The content type a palette file is served with, by its kind. */
function assetType(file: string): string {
  if (file.endsWith(".glb")) return "model/gltf-binary";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  if (file.endsWith(".webp")) return "image/webp";
  if (file.endsWith(".veml")) return "application/xml";
  return "application/octet-stream";
}

/**
 * One request against one world. `path` is the namespace path with the
 * leading slashes (and, under `serveWorlds`, the world's own segment)
 * removed; `url` is the request's, for its query.
 */
export async function handle(world: OpenWorld, req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
  const { wos, edits } = world;

  // The planet descriptions this world takes edits for: a shell signs in and writes only for a planet listed here.
  if (req.method === "GET" && path === ".well-known/planet-writes.json") {
    res.setHeader("access-control-allow-origin", "*");
    return send(res, 200, vouching(edits.planets, edits.documents));
  }
  // The placements description this world is the store for (client-hints profile): a shell writes only for one listed here.
  if (req.method === "GET" && path === ".well-known/placement-writes.json") {
    res.setHeader("access-control-allow-origin", "*");
    // With it, which documents may use the description's plugins, and at which address (plugin-routes.ts).
    return send(res, 200, {
      ...vouching(world.config.description ? [world.config.description] : [], world.config.documents),
      plugins: vouchedPlugins(world.config.description, world.config.plugins),
    });
  }
  // The world's own picture: anyone reads it, fetched again on each load; only the owner writes it.
  if (path === "picture") {
    res.setHeader("access-control-allow-origin", "*");
    if (req.method === "OPTIONS") return palettePreflight(res);
    if (req.method === "PUT") return handlePictureWrite(world, req, res);
    if (req.method === "GET" || req.method === "HEAD") {
      const picture = worldPicture(world.dir);
      if (!picture) throw new WorldOSError("NOT_FOUND", "this world has no picture yet");
      res.writeHead(200, { "content-type": picture.type, "content-length": statSync(picture.file).size, "cache-control": "no-cache" });
      if (req.method === "HEAD") return void res.end();
      createReadStream(picture.file).pipe(res);
      return;
    }
  }
  // A palette file's own name takes writes. Any other name under assets/
  // is no palette file, said so to a page on any origin too; its preflight
  // is answered, so the page reads the 404 rather than a blocked request.
  if (path.startsWith("assets/") && (req.method === "PUT" || req.method === "DELETE" || req.method === "OPTIONS")) {
    const name = decoded(path.slice("assets/".length));
    const target = name === undefined ? undefined : paletteName(name);
    res.setHeader("access-control-allow-origin", "*");
    if (req.method === "OPTIONS") return palettePreflight(res);
    if (target) return handlePaletteWrite(world, req, res, target);
    throw new WorldOSError("NOT_FOUND", `no palette file is named /${path}`);
  }
  // The palette's files: what a prefab reference resolves to (client-hints
  // profile: on the store's own origin). Read from the world's assets/ and
  // nowhere else.
  if (req.method === "GET" && path.startsWith("assets/")) {
    res.setHeader("access-control-allow-origin", "*");
    const assets = resolve(world.dir, "assets");
    const file = resolve(assets, decodeURIComponent(path.slice("assets/".length)));
    if (!file.startsWith(assets + sep) || !existsSync(file) || !statSync(file).isFile()) throw new WorldOSError("NOT_FOUND", `no asset at /${path}`);
    // A file a plugin published (plugins/files.ts): named by the hash of its bytes, so it never changes, and
    // served as the type the host checked it to be. Nothing else under assets/plugins/ is served at all.
    // Judged by where the file really is, its folder's name in any case: on a file system that ignores case,
    // `assets/PLUGINS/…` is the same folder, and must not be served by the looser rule below.
    const under = placeUnder(realpathSync.native(assets), realpathSync.native(file));
    if (!under) throw new WorldOSError("NOT_FOUND", `no asset at /${path}`);
    if (under[0]!.toLowerCase() === "plugins") {
      const published = under.length === 3 ? PUBLISHED_FILE.exec(under[2]!) : null;
      if (!published) throw new WorldOSError("NOT_FOUND", `no asset at /${path}`);
      res.writeHead(200, {
        "content-type": PUBLISHED_TYPES[published[1]!]!,
        "content-length": statSync(file).size,
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      });
      createReadStream(file).pipe(res);
      return;
    }
    res.writeHead(200, {
      "content-type": assetType(file),
      "content-length": statSync(file).size,
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    });
    createReadStream(file).pipe(res);
    return;
  }
  // The shared library's files, from the one folder under every world.
  // Read-only: nothing writes there through any world.
  if (path.startsWith("library/")) {
    res.setHeader("access-control-allow-origin", "*");
    const name = decoded(path.slice("library/".length));
    if (!world.library || name === undefined || !LIBRARY_FILE.test(name)) throw new WorldOSError("NOT_FOUND", `no library file at /${path}`);
    if (req.method !== "GET" && req.method !== "HEAD") throw new WorldOSError("FORBIDDEN", "the library is read-only");
    const file = join(world.library, name);
    if (!existsSync(file) || !statSync(file).isFile()) throw new WorldOSError("NOT_FOUND", `no library file at /${path}`);
    res.writeHead(200, {
      "content-type": assetType(file),
      "content-length": statSync(file).size,
      "cache-control": "public, max-age=86400",
    });
    if (req.method === "HEAD") return void res.end();
    createReadStream(file).pipe(res);
    return;
  }
  // A shell on any origin reads, and writes with its own pass, never a cookie.
  if (path === "palette" || path === "entities" || path.startsWith("entities/") || path === "acl" || path.startsWith("acl/")) {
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
  }

  // What visitors reach of the world's plugins.
  if (await handlePluginRoute(world, world.pluginRoutes, req, res, path, (req as VouchedRequest)[VOUCHED_WRITER])) return;

  const block = blockRoute(path);
  if (block) return handleBlockEdit(edits, req, res, block);
  const wake = wakeRoute(path);
  if (wake) return handleWake(edits, req, res, wake);
  if (await handleAcl(world, req, res, path)) return;

  if (req.method === "GET" && path === "") {
    // Content negotiation, not a second surface: a browser gets the page,
    // everything else gets the same JSON the page itself fetches.
    const wantsHtml = (req.headers.accept ?? "").includes("text/html");
    if (wantsHtml) {
      const page = floorPage();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(page) });
      res.end(page);
      return;
    }
    return send(res, 200, await landing(wos));
  }
  if (req.method === "GET" && path === "palette") {
    // The world's own items first, then the shared library's.
    const own = paletteWire(await wos.palette()) as { prefabs: unknown[] };
    return send(res, 200, { ...own, prefabs: [...own.prefabs, ...libraryEntries(world.library)] });
  }
  if (req.method === "GET" && path === "entities") return send(res, 200, await wos.snapshot());

  if (req.method === "PUT" && path.startsWith("entities/")) {
    const asker = await askerOf(world, req);
    paced(world);
    const body = await readBody(req);
    roomFor(world, body);
    const ack = await wos.submit({
      ...asker,
      attachment: attachmentOf(req),
      // A client-chosen correlator, carried in a header so the body stays
      // the record and nothing else (§3.3).
      rid: req.headers["x-rid"] as string | undefined,
      op: "put",
      path,
      body,
      ...preconditionOf(req, url),
    });
    world.changes?.changed(ack.seq);
    return send(res, 200, ack);
  }

  if (req.method === "DELETE" && path.startsWith("entities/")) {
    const asker = await askerOf(world, req);
    paced(world);
    // A delete carries NO body: §3.2 makes a tombstone a stamp on the row
    // that is already there, not a re-statement of it. Found missing by
    // driving the built server for real — the core gained the op and the
    // only network surface could not express it, so a delete was
    // unreachable outside a test.
    const ack = await wos.submit({
      ...asker,
      attachment: attachmentOf(req),
      rid: req.headers["x-rid"] as string | undefined,
      op: "delete",
      path,
      ...preconditionOf(req, url),
    });
    world.changes?.changed(ack.seq);
    return send(res, 200, ack);
  }

  throw new WorldOSError("UNSUPPORTED_PATH", `no backend routes ${req.method} /${path}`);
}

async function landing(wos: WorldOS) {
  const snapshot = await wos.snapshot();
  return {
    world_seq: snapshot.world_seq,
    placements: snapshot.placements.length,
    tombstones: snapshot.tombstones.length,
    routes: {
      "GET /palette": "the palette — one prefab per .glb, enriched by its .glb.veml sidecar when there is one",
      "PUT /assets/<name>": "add or replace a palette file (.glb, .glb.veml, .png, .jpg, .webp); needs the palette scope",
      "DELETE /assets/<name>": "remove a palette file; needs the palette scope",
      "GET /entities": "the snapshot: world_seq, every live placement, recent tombstones and the two floors (§3.5)",
      "(no /resolved)": "the authority serves sparse placements and prefab documents; the MERGE is the shell's, from @fivesqd/worldos/resolve (§2.1)",
      "PUT /entities/<id>": "place something; body is a placement-wire record",
      "DELETE /entities/<id>": "tombstone it — the row is retained and stamped, never erased (§3.2)",
    },
    headers: {
      "X-Attachment": "your shell session (§7: one attachment per session)",
      "X-Rid": "optional client correlator; dedupes YOUR retry, scoped to your attachment",
    },
  };
}

export interface FloorServer {
  url: string;
  port: number;
  host: ProcessHost;
  /** The world's plugin host, when it has a `plugins/` folder. */
  plugins?: PluginHost;
  /**
   * Stop gracefully (lifecycle.ts): refuse new writes, finish the requests
   * already admitted (waiting at most `drainMs`, default 3 s), stop the
   * plugins through their supervisor, then checkpoint and close the store.
   * Plugins stop before the store closes, so what they write while stopping
   * is kept.
   */
  shutdown(opts?: { drainMs?: number }): Promise<void>;
  /** `shutdown` without waiting for admitted requests. */
  close(): Promise<void>;
}

/** Why a world's host is not ready, or undefined when every plugin it loaded is running. */
function pluginsNotRunning(world: OpenWorld): string | undefined {
  const plugins = world.plugins;
  if (!plugins) return undefined;
  for (const name of plugins.names()) {
    const state = plugins.state(name);
    if (state !== "running") return `plugin ${name} is ${state}`;
  }
  return undefined;
}

/** Stops listening and ends every connection, idle or not. */
export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((ok) => {
    server.close(() => ok());
    server.closeAllConnections();
  });
}

export interface OpenWorldOptions {
  /** Which store binding to open. Defaults to the host's own default. */
  store?: "json" | "sqlite";
  /** Where plugin log lines go. Default: the console. */
  pluginLog?: (e: PluginLogEntry) => void;
  /** The `process:node` plugin runner. Default: the built one beside the plugin host. */
  pluginRunner?: string;
  /** The issuers whose tokens a session write is taken with. Default: `worldos.config.json`'s `identity.issuers`. */
  issuers?: TrustedIssuer[];
  /** How the changes room is reached. Default: the runtime's WebSocket. */
  openSocket?: (url: string) => NoticeSocket;
  /**
   * The operator's own view of every world's changes room: the address the
   * store reaches it at (inside a container, the service name rather than
   * the public host) and the credential the room takes writes with. Either
   * overrides what a world's config says; the session stays the world's.
   */
  changes?: { address?: string; credential?: string };
  /** The operator's limits: a ceiling on every world's own (limits.ts). */
  limits?: WorldLimits;
  /**
   * A shared library: a folder whose `library.json` lists items every world
   * offers after its own palette, each served at `/<id>/library/<file>` from
   * the one folder. Read-only to every world.
   */
  library?: string;
  /**
   * Where every world's counts and timings go, each scoped with the world's
   * id (metrics.ts). An OpenTelemetry `Meter` can be given as it is.
   */
  meter?: Meter;
  /** Where one JSON line per write goes. Absent: writes are not logged. */
  log?: (line: string) => void;
  /** How long a visitor's request waits for a plugin's answer. Default: 5 s. */
  pluginRequestWaitMs?: number;
  /** How long a visitor's request body may take to arrive. Default: 10 s. */
  pluginBodyWaitMs?: number;
}

/** Opens one world directory: its settings, its core, and its plugins when it has any. */
export async function openWorld(dir: string, opts: OpenWorldOptions = {}): Promise<OpenWorld> {
  // Read first: a world whose identity settings are unsafe does not start at all.
  const config = identityOf(dir);
  const limits = effectiveLimits(config.limits, opts.limits);
  // A world with an owner starts with the owner holding every scope a
  // person can, and nothing open: seeding is a host act (§5.1).
  const ownerScopes: AclRow["scope"][] = ["owner", "palette", "placement"];
  const seed = config.owner ? ownerScopes.map((scope) => ({ principal: config.owner!, scope })) : undefined;
  // Every count this world makes carries its id, so two worlds are never counted together.
  const worldId = basename(dir);
  const meter = opts.meter ? scopedMeter(opts.meter, { world: worldId }) : undefined;
  const host = await createProcessHost({ dir, ...(opts.store ? { store: opts.store } : {}), ...(seed ? { seed } : {}), ...(meter ? { meter } : {}) });
  const wos = observeWrites(createWorldOS(host), { world: worldId, dir, now: () => host.clock.now(), ...(meter ? { meter } : {}), ...(opts.log ? { log: opts.log } : {}) });
  // A store made before it had an owner (as the open Floor) is given one
  // when it is opened with one, and stops being open.
  if (config.owner && !(await wos.scopesOf({ principal: config.owner })).includes("owner")) {
    await wos.setGrants(config.owner, ownerScopes);
    await wos.setGrants(FLOOR_PRINCIPAL, []);
  }
  const labels = config.owner ? createLabels(dir) : undefined;

  // Loaded only for a world that has plugins, as `node:sqlite` is only for a
  // SQLite store: a world without plugins never loads the broker.
  let plugins: PluginHost | undefined;
  let told: ChangesNotifier | undefined;
  if (existsSync(join(dir, "plugins"))) {
    const { startPluginHost } = await import("./plugins/index.js");
    plugins = await startPluginHost({
      dir,
      wos,
      store: host.store,
      ...(opts.pluginLog ? { log: opts.pluginLog } : {}),
      ...(opts.pluginRunner ? { runner: opts.pluginRunner } : {}),
      ...(limits.plugins !== undefined ? { maxPlugins: limits.plugins } : {}),
      ...(config.bus ? { binds: config.bus.binds } : {}),
      ...(meter ? { meter } : {}),
      // The room is joined after the plugins start, so it is looked up when something is told.
      onTold: (plugin, topic, n) => told?.pluginTold(plugin, topic, n),
      ...(config.plugins.fileBytes !== undefined ? { fileBytes: config.plugins.fileBytes } : {}),
      ...(config.plugins.dataBytes !== undefined ? { dataBytes: config.plugins.dataBytes } : {}),
    });
  }

  if (config.documentsIgnored) {
    console.warn(
      `[worldos] ${dir}: these "documents" entries are ignored: ${config.documentsIgnored.join(", ")}. ` +
        `Write each as a browser shows it: https, the host in lower case, no port it does not need, no "..", nothing after a #.`,
    );
  }
  // Said once, where an operator looks: without the list, no shell that checks offers editing here.
  if ((config.description || config.planets.length > 0) && config.documents.length === 0) {
    console.warn(
      `[worldos] ${dir}: this world names no documents, so it vouches for no world and shells offer no editing in it. ` +
        `Add "documents": ["<the world document's URL, or its origin>"] to its worldos.config.json.`,
    );
  }
  // A world that trusts no issuer takes no session writes at all.
  const issuers = opts.issuers ?? config.issuers;
  const edits: BlockEdits = {
    verify: issuers.length > 0 ? createBearerVerifier({ issuers }) : async () => null,
    planets: config.planets,
    documents: config.documents,
    ...(plugins
      ? {
          ask: async (body: unknown) => (await plugins!.client()).request(BLOCK_EDIT_TOPIC, body, BLOCK_EDIT_WAIT_MS),
          wake: async (body: unknown) => (await plugins!.client()).request(WAKE_TOPIC, body, BLOCK_EDIT_WAIT_MS),
        }
      : {}),
  };
  // A world that names a changes room and its own description tells its writes there.
  const changes = config.changes && config.description
    ? createChangesNotifier({
        ...config.changes,
        ...(opts.changes?.address ? { address: opts.changes.address } : {}),
        ...(opts.changes?.credential ? { credential: opts.changes.credential } : {}),
        description: config.description,
        topic: liveTopic(dir, config.changes.topic),
        log: (line) => console.warn(`[worldos] ${line}`),
        ...(opts.openSocket ? { openSocket: opts.openSocket } : {}),
      })
    : undefined;
  told = changes;
  return {
    dir,
    wos,
    edits,
    config,
    host,
    ...(plugins ? { plugins } : {}),
    ...(changes ? { changes } : {}),
    limits,
    ...(limits.writesPerMinute !== undefined ? { rate: createRateLimiter(limits.writesPerMinute) } : {}),
    ...(labels ? { labels } : {}),
    ...(opts.library ? { library: opts.library } : {}),
    pluginRoutes: {
      ...(config.owner ? { owner: config.owner } : {}),
      settings: config.plugins,
      ...(plugins ? { plugins } : {}),
      verify: edits.verify,
      scopesOf: (asker) => wos.scopesOf(asker),
      openPrincipal: FLOOR_PRINCIPAL,
      waitMs: opts.pluginRequestWaitMs ?? REQUEST_WAIT_MS,
      bodyWaitMs: opts.pluginBodyWaitMs ?? BODY_WAIT_MS,
    },
    close: async () => {
      changes?.close();
      await plugins?.stop();
      await host.close();
    },
  };
}

/** Answers a failed request: the code travels in the body as well as the status, because the status is a coarsening. */
export function answerError(res: ServerResponse, error: unknown): void {
  // Already answered: a request that timed out, finishing late.
  if (res.headersSent || res.writableEnded) return;
  if (error instanceof BodyTooLarge) return send(res, 413, { code: "INVALID_RECORD", message: error.message });
  if (error instanceof WorldOSError) {
    const retry = (error.detail as { retry_after_s?: unknown } | undefined)?.retry_after_s;
    if (error.code === "RATE_LIMITED" && typeof retry === "number") res.setHeader("retry-after", String(retry));
    // 404 covers both "no such placement" and "no backend behind this
    // prefix", and those are different bugs.
    return send(res, STATUS[error.code], { code: error.code, message: error.message, detail: error.detail });
  }
  send(res, 500, { code: "STORE_FAILED", message: String(error) });
}

export interface FloorOptions extends OpenWorldOptions {
  dir: string;
  port?: number;
  host?: string;
  /** Opens the world directory. Default `openWorld`; a test or an embedder may wrap it. */
  open?: (dir: string, opts: OpenWorldOptions) => Promise<OpenWorld>;
  /** Told the address as soon as it listens, before the world has opened. */
  onListening?: (url: string) => void;
  /** Answer the world's counts at `/metrics`, in the Prometheus text format (metrics.ts). Default: off. */
  metrics?: boolean;
}

/**
 * Serves one world directory over the namespace. It listens before the
 * world opens, so `/healthz` answers at once; `/readyz` waits for the
 * store to open and every plugin it loads to be running. Resolves once the
 * world is open.
 */
export async function serveFloor(opts: FloorOptions): Promise<FloorServer> {
  const { dir, port: wanted, host: bind = "127.0.0.1", open: opener = openWorld, onListening, metrics, ...given } = opts;
  // Asked for, the world's counts are kept here too and answered at /metrics.
  const registry = metrics ? createRegistry() : undefined;
  const meter = bothMeters(given.meter, registry);
  const rest: OpenWorldOptions = { ...given, ...(meter ? { meter } : {}) };
  const admission = new Admission();
  let world: OpenWorld | undefined;
  const readiness = (): Readiness => {
    if (admission.stage !== "serving") return { ready: false, reason: "stopping" };
    if (!world) return { ready: false, reason: "opening the world" };
    const waiting = pluginsNotRunning(world);
    return waiting ? { ready: false, reason: waiting } : { ready: true };
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/^\/+/, "");
    if (answerHealth(req, res, path, readiness)) return;
    if (answerMetrics(req, res, path, registry)) return;
    if (!admission.admit(req, res)) return;
    if (!world) return answerError(res, new WorldOSError("UNAVAILABLE", "the world is still opening"));
    handle(world, req, res, path, url).catch((error: unknown) => answerError(res, error));
  });

  // Surface a listen failure as a rejected promise rather than an
  // unhandled 'error' event, which is a raw stack trace at the console of
  // whoever is trying this for the first time.
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(wanted ?? 0, bind, () => {
      server.removeListener("error", fail);
      ok();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = `http://${bind === "0.0.0.0" ? "127.0.0.1" : bind}:${port}`;
  onListening?.(url);

  let opened: OpenWorld;
  try {
    opened = await opener(dir, rest);
  } catch (error) {
    await closeServer(server);
    throw error;
  }
  world = opened;
  const { host, plugins } = opened;

  let stopping: Promise<void> | undefined;
  const shutdown = ({ drainMs = DRAIN_MS }: { drainMs?: number } = {}): Promise<void> =>
    (stopping ??= (async () => {
      await admission.drain(drainMs);
      admission.close();
      await opened.close();
      await closeServer(server);
    })());

  return {
    url,
    port,
    host,
    ...(plugins ? { plugins } : {}),
    shutdown,
    close: () => shutdown({ drainMs: 0 }),
  };
}
