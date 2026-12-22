// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin bus (`worldos-plugin-hosting.md` §3): an MQTT 3.1.1 broker
 * inside the host's own process, for plugin IPC only (§5a). It never
 * carries WorldSync traffic.
 *
 * Every fence is enforced here, in the broker's own hooks, and never left
 * to a client's good behaviour:
 *
 * - only a credential the host issued connects, its client id equal to its
 *   username, one connection at a time, and with no will;
 * - a message's identity is the publishing client's, read in
 *   `authorizePublish`. aedes's server-side subscription callback is given
 *   the packet and not the client, so that is the only place it is known;
 * - the topic rules of §3.1, including filters checked as filters: `#`
 *   matches `wos/…` without naming it;
 * - a request's `reply_to` must name its own publisher, so a plugin cannot
 *   point replies into another plugin's inbox;
 * - `wos/plugin/<name>/request/<verb>` carries visitors' requests, with the
 *   principal the host worked out. Only the host publishes there, and a
 *   plugin subscribes to its own name's only, so what arrives on it came from
 *   the host and no other plugin overhears it.
 *
 * aedes closes a client's connection when it refuses one of its publishes.
 */
import { createServer, type Server } from "node:net";
import { Aedes } from "aedes";
import { clientSegment, decode, encodeReply, MAX_MESSAGE_BYTES, newId, RESERVED, topics, withBytes, type Envelope } from "./wire.js";

export interface BrokerOptions {
  /**
   * Answers a plugin's `wos/host/world/<verb>` request. `principal` is the
   * publishing client's authenticated username. A thrown error with a
   * string `code` becomes an error reply with that code.
   */
  onWorld(principal: string, verb: string, body: unknown): Promise<unknown>;
  /**
   * Answers a plugin's request to another of the host's services,
   * `wos/host/<service>/<verb>`: `visitors` and `files`. The principal is
   * the publishing client's, as for `onWorld`. Absent: the host offers none.
   */
  onService?(principal: string, service: string, verb: string, body: unknown): Promise<unknown>;
  /** Addresses to listen on. Default: loopback only. */
  binds?: string[];
  /** Default: one the system assigns. */
  port?: number;
  /**
   * Told the class of each message the bus accepts: its topic's first
   * segment, or the first two for the bus's own `wos/...` topics.
   */
  onMessage?: (topicClass: string) => void;
}

/** `echo/ask` → `echo`; `wos/reply/<id>/<n>` → `wos/reply`. */
export function topicClass(topic: string): string {
  const [first = "", second] = topic.split("/");
  return first === "wos" && second !== undefined ? `${first}/${second}` : first;
}

export interface Credential {
  username: string;
  password: string;
}

export interface PluginBroker {
  /** `mqtt://127.0.0.1:<port>`. */
  url: string;
  port: number;
  /** A new credential for a plugin's launch, replacing any earlier one. */
  issue(name: string): Credential;
  /** Withdraw a plugin's credential and drop its connection. */
  revoke(name: string): void;
  /** A credential for the host's own client, which the topic rules do not bind. */
  issueHost(): Credential;
  /** Called when a plugin announces it is ready. */
  onReady(cb: (name: string) => void): void;
  close(): Promise<void>;
}

const PLUGIN = "plugin:";
/** The host's services a plugin asks beside the world: telling visitors, publishing files, and holding data. */
const SERVICES = new Set(["visitors", "files", "data"]);
/** The services whose requests carry bytes. */
const CARRY_BYTES = new Set(["files", "data"]);
const HOST = "host:";

type Client = { id: string; close?: () => void };

export async function startBroker(o: BrokerOptions): Promise<PluginBroker> {
  const broker = await Aedes.createBroker();
  const passwords = new Map<string, string>();
  const ready: Array<(name: string) => void> = [];

  // aedes keeps its connected clients here; its type declarations omit it.
  const clients = () => (broker as unknown as { clients: Record<string, (Client & { connected?: boolean }) | undefined> }).clients;
  const nameOf = (username: string) => username.slice(PLUGIN.length);
  const isPlugin = (id: string) => id.startsWith(PLUGIN);

  broker.authenticate = (client, username, password, done) => {
    const expected = username === undefined ? undefined : passwords.get(username);
    const supplied = password === undefined ? undefined : Buffer.from(password).toString("utf8");
    const will = (client as unknown as { _will?: unknown })._will;
    const existing = clients()[client.id];
    const ok =
      expected !== undefined &&
      supplied === expected &&
      client.id === username &&
      !will &&
      !(existing && existing !== (client as unknown) && existing.connected);
    if (ok) return done(null, true);
    const err = Object.assign(new Error("not authorized"), { returnCode: 5 });
    done(err, null);
  };

  broker.authorizeSubscribe = (client, sub, done) => {
    if (!client || !isPlugin(client.id)) return done(null, sub);
    done(null, mayPluginSubscribe(client.id, sub.topic) ? sub : null);
  };

  broker.authorizePublish = (client, packet, decided) => {
    // Every message the bus accepts is counted, by its topic's class.
    const done = (error: Error | null): void => {
      if (error === null) o.onMessage?.(topicClass(packet.topic));
      decided(error);
    };
    // The broker's own publishes (the host's replies) have no client.
    if (!client) return done(null);
    if (packet.topic.startsWith("$")) return done(new Error("$ topics are the broker's"));
    if (packet.retain) return done(new Error("retained messages are not offered"));
    // Before it is parsed: a message past the limit costs the host nothing more than having received it.
    if ((packet.payload as Buffer).length > MAX_MESSAGE_BYTES) return done(new Error(`a message is at most ${MAX_MESSAGE_BYTES} bytes`));
    let env: Envelope;
    try {
      env = decode(packet.payload as Buffer, false);
    } catch {
      return done(new Error("the plugin bus carries JSON envelopes"));
    }
    // A request names its own publisher's inbox, and nobody else's.
    if (env.kind === "request" && env.reply_to !== topics.reply(client.id, env.id)) {
      return done(new Error("reply_to must be the publisher's own"));
    }
    if (client.id.startsWith(HOST)) return done(null);
    const segments = packet.topic.split("/");
    if (segments[0] === RESERVED) {
      if (segments[1] === "reply" && segments.length === 4 && env.kind === "reply") return done(null);
      if (segments[1] === "host" && segments[2] === "ready" && segments.length === 4 && segments[3] === nameOf(client.id)) {
        done(null);
        for (const cb of ready) cb(segments[3]!);
        return;
      }
      if (segments[1] === "host" && segments[2] === "world" && segments.length === 4 && env.kind === "request") {
        done(null);
        void answerWorld(client.id, segments[3]!, env);
        return;
      }
      if (segments[1] === "host" && SERVICES.has(segments[2]!) && segments.length === 4 && env.kind === "request") {
        done(null);
        void answerService(client.id, segments[2]!, segments[3]!, env);
        return;
      }
      return done(new Error(`${packet.topic} is the host's`));
    }
    done(null);
  };

  async function answerWorld(principal: string, verb: string, env: Extract<Envelope, { kind: "request" }>): Promise<void> {
    let payload: Buffer;
    try {
      payload = encodeReply(env.id, { ok: true, body: await o.onWorld(principal, verb, env.body) });
    } catch (e) {
      const code = typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "HOST_ERROR";
      payload = encodeReply(env.id, { ok: false, error: { code, message: (e as Error).message ?? String(e) } });
    }
    broker.publish({ cmd: "publish", topic: env.reply_to, payload, qos: 0, retain: false, dup: false }, () => {});
  }

  async function answerService(principal: string, service: string, verb: string, env: Extract<Envelope, { kind: "request" }>): Promise<void> {
    let payload: Buffer;
    try {
      if (!o.onService) throw Object.assign(new Error(`${service}/${verb} is not offered by this host`), { code: "UNSUPPORTED" });
      // A file's bytes, and data's, are read as bytes; what is told to visitors stays the JSON it was sent as.
      payload = encodeReply(env.id, { ok: true, body: await o.onService(principal, service, verb, CARRY_BYTES.has(service) ? withBytes(env.body) : env.body) });
    } catch (e) {
      const code = typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "HOST_ERROR";
      payload = encodeReply(env.id, { ok: false, error: { code, message: (e as Error).message ?? String(e) } });
    }
    broker.publish({ cmd: "publish", topic: env.reply_to, payload, qos: 0, retain: false, dup: false }, () => {});
  }

  const binds = o.binds && o.binds.length > 0 ? o.binds : ["127.0.0.1"];
  const servers: Server[] = [];
  let port = o.port ?? 0;
  for (const address of binds) {
    const server = createServer(broker.handle);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, address, () => resolve());
    });
    port = (server.address() as { port: number }).port;
    servers.push(server);
  }

  const drop = (id: string) => {
    const c = clients()[id];
    c?.close?.();
  };

  return {
    url: `mqtt://127.0.0.1:${port}`,
    port,
    issue(name) {
      const username = `${PLUGIN}${name}`;
      const password = newId();
      passwords.set(username, password);
      return { username, password };
    },
    revoke(name) {
      const username = `${PLUGIN}${name}`;
      passwords.delete(username);
      drop(username);
    },
    issueHost() {
      const username = `${HOST}${newId().slice(0, 12)}`;
      const password = newId();
      passwords.set(username, password);
      return { username, password };
    },
    onReady(cb) {
      ready.push(cb);
    },
    async close() {
      for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
      await new Promise<void>((r) => broker.close(() => r()));
    },
  };
}

/** §3.1, subscribe column, for a plugin's client. */
function mayPluginSubscribe(clientId: string, filter: string): boolean {
  const s = filter.split("/");
  const me = clientSegment(clientId);
  const name = clientId.slice(PLUGIN.length);
  if (s[0] === RESERVED) {
    if (s[1] === "reply" && s.length === 4 && s[2] === me && (s[3] === "+" || /^[a-z0-9]+$/.test(s[3]!))) return true;
    if (s[1] === "host" && s.length === 4 && s[2] === "stop" && s[3] === name) return true;
    if (s[1] === "host" && s.length === 4 && s[2] === "ready" && (s[3] === "+" || /^[a-z0-9-]+$/.test(s[3]!))) return true;
    // Visitors' requests to this plugin, and to no other: every verb, or one.
    if (s[1] === "plugin" && s.length === 5 && s[2] === name && s[3] === "request" && (s[4] === "+" || /^[a-z0-9-]+$/.test(s[4]!))) return true;
    return false;
  }
  // A wildcard first segment matches `wos/…` without naming it.
  if (s[0] === "+" || s[0] === "#" || s[0] === "" || s[0]!.startsWith("$")) return false;
  return true;
}
