// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin bus (`worldos-plugin-hosting.md` §3, §6).
 *
 * Run against the real broker in this process and real MQTT clients, so
 * every fence is the broker's own decision and not a fake's. The raw
 * `mqtt` client stands in for a plugin written in another language, which
 * follows the wire convention without the TypeScript bus underneath.
 */
import { networkInterfaces } from "node:os";
import mqtt, { type MqttClient } from "mqtt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startBroker, type PluginBroker } from "../../src/host-process/plugins/broker.js";
import { connectBus, type BusClient } from "../../src/host-process/plugins/bus-client.js";
import { decode, encodeRequest, newId, topicMatches } from "../../src/host-process/plugins/wire.js";

let broker: PluginBroker;
const open: Array<{ close(): Promise<void> | void }> = [];
const worldCalls: Array<{ principal: string; verb: string; body: unknown }> = [];

beforeEach(async () => {
  worldCalls.length = 0;
  broker = await startBroker({
    onWorld: async (principal, verb, body) => {
      worldCalls.push({ principal, verb, body });
      return { verb, principal };
    },
  });
});

afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  await broker.close();
});

async function plugin(name: string): Promise<BusClient> {
  const c = await connectBus({ url: broker.url, ...broker.issue(name) });
  open.push(c);
  return c;
}

/** A raw client: connects or reports why not. */
function raw(opts: { username?: string; password?: string; clientId?: string; will?: mqtt.IClientOptions["will"]; url?: string }): Promise<MqttClient> {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(opts.url ?? broker.url, {
      clientId: opts.clientId ?? opts.username ?? "anon",
      username: opts.username,
      password: opts.password,
      will: opts.will,
      reconnectPeriod: 0,
      connectTimeout: 2000,
    });
    c.once("connect", () => {
      open.push({ close: () => new Promise<void>((r) => c.end(true, {}, () => r())) });
      resolve(c);
    });
    c.once("error", (e) => {
      c.end(true);
      reject(e);
    });
  });
}

const closed = (c: MqttClient) => new Promise<void>((r) => c.once("close", () => r()));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the wire convention", () => {
  it("mints 128-bit ids in [a-z0-9]", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{25,}$/);
  });

  it("matches MQTT filters", () => {
    expect(topicMatches("a/+/c", "a/b/c")).toBe(true);
    expect(topicMatches("a/#", "a/b/c")).toBe(true);
    expect(topicMatches("a/+", "a/b/c")).toBe(false);
    expect(topicMatches("a/b", "a/b")).toBe(true);
    expect(topicMatches("a/b", "a/c")).toBe(false);
  });

  it("refuses a body that would not survive JSON, at the sender", async () => {
    const a = await plugin("a");
    // Bytes are carried (files.test.ts); a function, a symbol and a bigint still are not.
    expect(() => a.publish("t/x", { s: Symbol("x") })).toThrow(TypeError);
    expect(() => a.publish("t/x", { n: 1n })).toThrow(TypeError);
    expect(() => a.publish("t/x", { f: () => 1 })).toThrow(TypeError);
  });
});

describe("requests and replies (#516 test 2)", () => {
  it("delivers a publish to subscribers, and a request to the handler", async () => {
    const a = await plugin("a");
    const b = await plugin("b");
    const seen: unknown[] = [];
    b.subscribe("t/note", (body) => void seen.push(body));
    b.handle("t/ask", (body) => ({ got: body }));
    await b.settled();
    a.publish("t/note", { n: 1 });
    await expect(a.request("t/ask", { n: 2 }, 2000)).resolves.toEqual({ got: { n: 2 } });
    await pause(50);
    expect(seen).toEqual([{ n: 1 }]);
  });

  it("never lets a passive subscriber answer a request", async () => {
    const a = await plugin("a");
    const b = await plugin("b");
    b.subscribe("t/ask", (body) => body);
    await b.settled();
    await expect(a.request("t/ask", {}, 300)).rejects.toThrow(/timed out/);
  });

  it("times out when nobody handles the topic", async () => {
    const a = await plugin("a");
    const started = Date.now();
    await expect(a.request("t/nobody", {}, 250)).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
  });

  it("matches concurrent requests to their own replies", async () => {
    const a = await plugin("a");
    const b = await plugin("b");
    b.handle("t/slow", async (body) => {
      const { n } = body as { n: number };
      await pause(n === 1 ? 150 : 10);
      return n;
    });
    await b.settled();
    const [one, two] = await Promise.all([a.request("t/slow", { n: 1 }, 2000), a.request("t/slow", { n: 2 }, 2000)]);
    expect([one, two]).toEqual([1, 2]);
  });

  it("gives PLUGIN_ERROR when the handler throws", async () => {
    const a = await plugin("a");
    const b = await plugin("b");
    b.handle("t/bad", () => {
      throw new Error("nope");
    });
    await b.settled();
    await expect(a.request("t/bad", {}, 2000)).rejects.toMatchObject({ code: "PLUGIN_ERROR", message: "nope" });
  });

  it("refuses a second handler for one topic in one plugin", async () => {
    const b = await plugin("b");
    b.handle("t/one", () => 1);
    expect(() => b.handle("t/one", () => 2)).toThrow();
  });

  it("drops a late reply and a reply for an unknown id", async () => {
    const a = await plugin("a");
    const b = await plugin("b");
    b.handle("t/late", async () => {
      await pause(300);
      return "late";
    });
    await b.settled();
    await expect(a.request("t/late", {}, 100)).rejects.toThrow(/timed out/);
    // The late reply arrives after the timeout and must not throw or resolve anything.
    await pause(350);
    // An unknown id published straight at a's inbox is dropped too.
    const lone = await raw({ ...broker.issue("lone") });
    lone.publish(`wos/reply/plugin-a/${newId()}`, JSON.stringify({ id: newId(), ok: true, body: 1 }));
    await pause(100);
    b.handle("t/after", () => "fine");
    await b.settled();
    await expect(a.request("t/after", {}, 2000)).resolves.toBe("fine");
  });
});

describe("writes reach the host with the authenticated principal", () => {
  it("answers wos/host/world/* as the publishing plugin, whatever the body says", async () => {
    const a = await plugin("writer");
    await expect(a.request("wos/host/world/put", { principal: "open-world", path: "entities/x" }, 2000)).resolves.toEqual({
      verb: "put",
      principal: "plugin:writer",
    });
    expect(worldCalls).toEqual([{ principal: "plugin:writer", verb: "put", body: { principal: "open-world", path: "entities/x" } }]);
  });
});

describe("the bus is fenced (#516 test 7)", () => {
  it("listens on loopback only", async () => {
    expect(new URL(broker.url).hostname).toBe("127.0.0.1");
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && i.family === "IPv4" && !i.internal);
    if (!lan) return; // a machine with no other interface has nothing to reach
    const url = new URL(broker.url);
    await expect(raw({ ...broker.issue("lan"), url: `mqtt://${lan.address}:${url.port}` })).rejects.toThrow();
  });

  it("refuses a client without a launched credential, and a wrong password", async () => {
    await expect(raw({ username: "plugin:ghost", password: "x" })).rejects.toThrow(/Not authorized|not authori[sz]ed|Bad username/i);
    const cred = broker.issue("a");
    await expect(raw({ username: cred.username, password: cred.password + "x" })).rejects.toThrow();
    await expect(raw({ clientId: "anon" })).rejects.toThrow();
  });

  it("refuses a client id that is not the username", async () => {
    const cred = broker.issue("a");
    await expect(raw({ ...cred, clientId: "plugin:other" })).rejects.toThrow();
  });

  it("refuses a second connection with the same credential", async () => {
    const cred = broker.issue("a");
    const first = await raw(cred);
    await expect(raw(cred)).rejects.toThrow();
    expect(first.connected).toBe(true);
  });

  it("refuses a will", async () => {
    await expect(raw({ ...broker.issue("a"), will: { topic: "t/x", payload: Buffer.from("{}"), qos: 0, retain: false } })).rejects.toThrow();
  });

  it("refuses a revoked credential", async () => {
    const cred = broker.issue("a");
    broker.revoke("a");
    await expect(raw(cred)).rejects.toThrow();
  });

  for (const topic of ["wos/host/stop/a", "wos/host/ready/other", "wos/anything", "$SYS/x"]) {
    it(`closes a plugin that publishes to ${topic}`, async () => {
      const c = await raw(broker.issue("a"));
      const gone = closed(c);
      c.publish(topic, JSON.stringify({ body: 1 }));
      await gone;
    });
  }

  it("lets a plugin announce only its own readiness", async () => {
    const readies: string[] = [];
    broker.onReady((name) => readies.push(name));
    const c = await raw(broker.issue("a"));
    c.publish("wos/host/ready/a", JSON.stringify({ body: null }));
    await pause(100);
    expect(readies).toEqual(["a"]);
    expect(c.connected).toBe(true);
  });

  it("closes a plugin that publishes a retained message", async () => {
    const c = await raw(broker.issue("a"));
    const gone = closed(c);
    c.publish("t/x", JSON.stringify({ body: 1 }), { retain: true });
    await gone;
  });

  it("closes a plugin that publishes something that is not JSON", async () => {
    const c = await raw(broker.issue("a"));
    const gone = closed(c);
    c.publish("t/x", Buffer.from([0xff, 0x00, 0x01]));
    await gone;
  });

  it("refuses a request whose reply_to names another client", async () => {
    const c = await raw(broker.issue("a"));
    const gone = closed(c);
    const id = newId();
    c.publish("t/ask", encodeRequest(id, `wos/reply/plugin-b/${id}`, {}));
    await gone;
  });

  for (const filter of ["#", "+/x", "+", "wos/host/world/+", "wos/reply/plugin-b/+", "wos/#", "$SYS/#", "wos/host/stop/b"]) {
    it(`refuses a subscription to ${filter}`, async () => {
      const c = await raw(broker.issue("a"));
      const granted = await c.subscribeAsync(filter).catch(() => [{ qos: 128 }]);
      expect(granted[0]!.qos).toBe(128);
    });
  }

  for (const filter of ["wos/reply/plugin-a/+", "wos/host/stop/a", "wos/host/ready/+", "planet/p/#", "t/+"]) {
    it(`allows a subscription to ${filter}`, async () => {
      const c = await raw(broker.issue("a"));
      const granted = await c.subscribeAsync(filter);
      expect(granted[0]!.qos).not.toBe(128);
    });
  }

  it("decodes the three envelope kinds", () => {
    expect(decode(Buffer.from(JSON.stringify({ body: 1 })))).toEqual({ kind: "publish", body: 1 });
    expect(decode(Buffer.from(JSON.stringify({ id: "i", reply_to: "wos/reply/a/i", body: 2 })))).toEqual({
      kind: "request",
      id: "i",
      reply_to: "wos/reply/a/i",
      body: 2,
    });
    expect(decode(Buffer.from(JSON.stringify({ id: "i", ok: false, error: { code: "X", message: "m" } })))).toEqual({
      kind: "reply",
      id: "i",
      ok: false,
      error: { code: "X", message: "m" },
    });
  });
});
