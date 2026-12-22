// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A client of the plugin bus: what `ctx.bus` is in a `process:node`
 * plugin, and the host's own client. It speaks the wire convention of
 * `wire.ts` and nothing else, so a plugin in another language that follows
 * the same convention is indistinguishable from it.
 *
 * - A request goes to `handle` registrations only, and a publish to
 *   `subscribe` callbacks only, so a passive subscriber never answers.
 * - Replies arrive on the client's own inbox, subscribed once, by wildcard,
 *   before the client is handed out: no reply can beat its subscription.
 * - MQTT subscriptions take effect when the broker acknowledges them.
 *   `settled()` waits for every one asked for so far; the runner calls it
 *   before announcing a plugin ready, so a ready plugin's handlers are live.
 */
import mqtt, { type MqttClient } from "mqtt";
import { decode, encodePublish, encodeReply, encodeRequest, newId, topicMatches, topics } from "./wire.js";

export interface BusClient {
  readonly username: string;
  publish(topic: string, body: unknown): void;
  subscribe(topic: string, cb: (body: unknown) => void): () => void;
  request(topic: string, body: unknown, timeoutMs?: number): Promise<unknown>;
  handle(topic: string, fn: (body: unknown) => unknown): () => void;
  /** Resolves once every subscription asked for so far is in force. */
  settled(): Promise<void>;
  close(): Promise<void>;
}

/** An error reply, as the asker sees it. */
export class BusError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BusError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

export async function connectBus(o: { url: string; username: string; password: string }): Promise<BusClient> {
  const client: MqttClient = mqtt.connect(o.url, {
    clientId: o.username,
    username: o.username,
    password: o.password,
    protocolVersion: 4,
    clean: true,
    reconnectPeriod: 1000,
    connectTimeout: 10_000,
  });

  const subscribers: Array<{ filter: string; cb: (body: unknown) => void }> = [];
  const handlers = new Map<string, (body: unknown) => unknown>();
  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const inFlight = new Set<Promise<void>>();
  const inbox = topics.replies(o.username);

  const subscribeMqtt = (filter: string) => {
    const done = new Promise<void>((resolve, reject) => {
      client.subscribe(filter, { qos: 0 }, (err, granted) => {
        if (err) return reject(err);
        if (granted?.some((g) => g.qos === 128)) return reject(new Error(`the bus refused a subscription to ${filter}`));
        resolve();
      });
    });
    inFlight.add(done);
    void done.finally(() => inFlight.delete(done)).catch(() => {});
    return done;
  };

  client.on("message", (topic, payload) => {
    let env;
    try {
      env = decode(payload);
    } catch {
      return;
    }
    if (env.kind === "reply") {
      if (!topicMatches(inbox, topic)) return;
      const p = pending.get(env.id);
      if (!p) return; // late, or never ours
      pending.delete(env.id);
      clearTimeout(p.timer);
      if (env.ok) p.resolve(env.body);
      else p.reject(new BusError(env.error.code, env.error.message));
      return;
    }
    if (env.kind === "request") {
      const fn = [...handlers.entries()].find(([filter]) => topicMatches(filter, topic))?.[1];
      if (!fn) return;
      const { id, reply_to } = env;
      void (async () => {
        let reply: Buffer;
        try {
          reply = encodeReply(id, { ok: true, body: await fn(env.body) });
        } catch (e) {
          // A coded error keeps its code, so a handler relaying the
          // world's FORBIDDEN is answered FORBIDDEN; anything else is the
          // plugin's own failure.
          const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "PLUGIN_ERROR";
          reply = encodeReply(id, { ok: false, error: { code, message: (e as Error)?.message ?? String(e) } });
        }
        client.publish(reply_to, reply);
      })();
      return;
    }
    for (const s of subscribers) if (topicMatches(s.filter, topic)) s.cb(env.body);
  });

  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("error", (e) => reject(e));
  });
  await subscribeMqtt(inbox);

  return {
    username: o.username,
    publish(topic, body) {
      client.publish(topic, encodePublish(body));
    },
    subscribe(topic, cb) {
      const entry = { filter: topic, cb };
      subscribers.push(entry);
      void subscribeMqtt(topic).catch(() => {});
      return () => {
        const i = subscribers.indexOf(entry);
        if (i >= 0) subscribers.splice(i, 1);
      };
    },
    request(topic, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
      const id = newId();
      let payload: Buffer;
      try {
        payload = encodeRequest(id, topics.reply(o.username, id), body);
      } catch (e) {
        // A body the bus cannot carry fails the request, as any other failure of it does.
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new BusError("TIMEOUT", `request to ${topic} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        client.publish(topic, payload);
      });
    },
    handle(topic, fn) {
      if (handlers.has(topic)) throw new Error(`${topic} already has a handler in this plugin`);
      handlers.set(topic, fn);
      void subscribeMqtt(topic).catch(() => {});
      return () => void handlers.delete(topic);
    },
    async settled() {
      await Promise.allSettled([...inFlight]);
    },
    close() {
      for (const p of pending.values()) clearTimeout(p.timer);
      return new Promise<void>((resolve) => client.end(true, {}, () => resolve()));
    },
  };
}
