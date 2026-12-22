// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Visitors' requests to a world's plugins: `POST plugins/<name>/<verb>`.
 *
 * The host decides who is asking and whether they may before the plugin
 * hears anything, and the plugin hears it on a topic only the host can
 * publish to. Every limit is the host's, checked before the bus, and a
 * body's size before the body is read. Against a real `serveFloor` and
 * real plugin processes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mqtt from "mqtt";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { startBroker } from "../../src/host-process/plugins/broker.js";
import { connectBus } from "../../src/host-process/plugins/bus-client.js";
import { discoverPlugins } from "../../src/host-process/plugins/manifest.js";
import { encodeRequest, newId } from "../../src/host-process/plugins/wire.js";
import { serveWorlds } from "../../src/host-process/worlds.js";
import { buildFresh } from "../support/built.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { partialPost, post, rawRequest, RUNNER, serve, worldDir, writePlugin, type PluginSpec } from "./served.js";

let issuer: TestIssuer;
beforeAll(async () => {
  buildFresh();
  issuer = await startIssuer();
}, 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KIB = 1024;

/** Answers what it was told, counts its calls, and has verbs of every standing. */
const DESK: PluginSpec = {
  requests: {
    echo: { who: "reader" },
    count: { who: "reader" },
    build: { who: "placement" },
    stock: { who: "palette" },
    reset: { who: "owner" },
    silent: { who: "reader" },
    slow: { who: "reader" },
    big: { who: "reader" },
    odd: { who: "reader" },
    empty: { who: "reader" },
    throws: { who: "reader" },
  },
  code: `
let calls = 0;
const said = (r) => ({ status: 200, body: { principal: r.principal, scopes: r.scopes, body: r.body } });
export function start(ctx) {
  ctx.requests.handle("echo", (r) => { calls += 1; return said(r); });
  ctx.requests.handle("count", () => ({ status: 200, body: { calls } }));
  ctx.requests.handle("build", said);
  ctx.requests.handle("stock", said);
  ctx.requests.handle("reset", said);
  ctx.requests.handle("slow", (r) => new Promise((ok) => setTimeout(() => ok({ status: 200, body: "late" }), (r.body && r.body.ms) || 400)));
  ctx.requests.handle("big", (r) => ({ status: 200, body: "x".repeat(r.body.bytes) }));
  ctx.requests.handle("odd", (r) => (r.body.status === "none" ? { body: 1 } : { status: r.body.status, body: 1 }));
  ctx.requests.handle("empty", () => ({ status: 204 }));
  ctx.requests.handle("throws", () => { throw new Error("no"); });
}`,
};

const owned = () => ({
  identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] },
  owner: `${issuer.url}#alice`,
});
const pass = (sub: string) => ({ authorization: `Bearer ${issuer.token(sub)}` });

describe("a plugin's manifest names what visitors may ask and hear", () => {
  function folder(manifest: object): string {
    const dir = mkdtempSync(join(tmpdir(), "wos-manifest-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, extra] of Object.entries({ good: { requests: { start: { who: "reader" } }, topics: ["progress"] }, bad: manifest })) {
      mkdirSync(join(dir, "plugins", name), { recursive: true });
      writeFileSync(join(dir, "plugins", name, "main.mjs"), "export function start() {}");
      writeFileSync(join(dir, "plugins", name, "plugin.json"), JSON.stringify({ name, version: "1", entry: "./main.mjs", runtime: "process:node", scopes: [], ...extra }));
    }
    return dir;
  }
  const refusal = (manifest: object): string => {
    const found = discoverPlugins(folder(manifest));
    expect(found.plugins.map((p) => p.name), "the other plugin still loads").toEqual(["good"]);
    return found.refused.find((r) => r.name === "bad")?.reason ?? "";
  };

  it("loads requests and topics", () => {
    const found = discoverPlugins(folder({ requests: { "do-it": { who: "owner" } }, topics: ["a", "b-2"] }));
    expect(found.refused).toEqual([]);
    const bad = found.plugins.find((p) => p.name === "bad")!;
    expect(bad.manifest.requests).toEqual({ "do-it": { who: "owner" } });
    expect(bad.manifest.topics).toEqual(["a", "b-2"]);
  });

  it("refuses a bad verb name, with the reason", () => {
    expect(refusal({ requests: { "Start/../x": { who: "reader" } } })).toMatch(/verb .* is not \[a-z0-9-\]\{1,32\}/);
    expect(refusal({ requests: { ["v".repeat(33)]: { who: "reader" } } })).toMatch(/verb/);
  });

  it("refuses an unknown who", () => {
    expect(refusal({ requests: { start: { who: "everyone" } } })).toMatch(/who .*everyone.* is not one of reader, placement, palette, owner/);
    expect(refusal({ requests: { start: {} } })).toMatch(/who/);
  });

  const verbs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, { who: "reader" }]));
  const topics = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

  it("refuses a sixty-fifth verb, and a seventeenth topic", () => {
    expect(refusal({ requests: verbs(65) })).toMatch(/a manifest declares at most 64 verbs, not 65$/);
    expect(refusal({ topics: topics(17) })).toMatch(/a manifest declares at most 16 topics, not 17$/);
  });

  it("loads sixty-four verbs and sixteen topics, the most of each", () => {
    const found = discoverPlugins(folder({ requests: verbs(64), topics: topics(16) }));
    expect(found.refused).toEqual([]);
    const bad = found.plugins.find((p) => p.name === "bad")!;
    expect(Object.keys(bad.manifest.requests ?? {})).toHaveLength(64);
    expect(bad.manifest.topics).toHaveLength(16);
  });

  it("refuses a topic that is not a name", () => {
    expect(refusal({ topics: [7] })).toMatch(/topic/);
    expect(refusal({ topics: ["a/b"] })).toMatch(/topic/);
    expect(refusal({ topics: "progress" })).toMatch(/topics/);
  });

  it("starts the other plugins of a world where one is refused", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK, wrong: { code: "export function start() {}", requests: { x: { who: "everyone" } } } } });
    expect(s.server.plugins!.names()).toEqual(["desk"]);
    expect(s.server.plugins!.refused().map((r) => r.name)).toEqual(["wrong"]);
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1)).status).toBe(200);
  });
});

describe("a request is answered", () => {
  it("reaches the plugin and returns its status and body", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const res = await post(`${s.server.url}/plugins/desk/echo`, { hello: [1, 2] });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toMatchObject({ body: { hello: [1, 2] } });
    const none = await post(`${s.server.url}/plugins/desk/empty`, null);
    expect(none.status).toBe(204);
    expect(await none.text()).toBe("");
  });

  it("takes a request with no body as a null body", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const res = await fetch(`${s.server.url}/plugins/desk/echo`, { method: "POST" });
    expect(await res.json()).toMatchObject({ body: null });
  });

  it("answers 503 when no handler answers the verb", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK }, floor: { pluginRequestWaitMs: 300 } });
    const res = await post(`${s.server.url}/plugins/desk/silent`, {});
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "UNAVAILABLE" });
  });

  it("refuses a body that is not JSON, or one carrying bytes, as 400", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const bad = await fetch(`${s.server.url}/plugins/desk/echo`, { method: "POST", body: "{not json" });
    expect(bad.status).toBe(400);
    const bytes = await post(`${s.server.url}/plugins/desk/echo`, { deep: [{ $bytes: "AAAA" }] });
    expect(bytes.status).toBe(400);
    expect((await (await post(`${s.server.url}/plugins/desk/count`, null)).json()) as { calls: number }).toEqual({ calls: 0 });
  });

  it("takes only POST", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    expect((await fetch(`${s.server.url}/plugins/desk/echo`)).status).toBe(404);
    expect((await fetch(`${s.server.url}/plugins/desk/echo`, { method: "PUT", body: "1" })).status).toBe(404);
  });
});

describe("who may ask", () => {
  it("answers a reader verb with no pass, with a null principal", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const res = await post(`${s.server.url}/plugins/desk/echo`, 1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ principal: null, scopes: [], body: 1 });
  });

  it("refuses a pass that does not verify as 401, even for a reader verb", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const res = await post(`${s.server.url}/plugins/desk/echo`, 1, { authorization: "Bearer not.a.pass" });
    expect(res.status).toBe(401);
    expect((await (await post(`${s.server.url}/plugins/desk/count`, null)).json()) as object).toEqual({ calls: 0 });
  });

  it("refuses a scope verb with no pass as 401, and without the scope as 403", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    expect((await post(`${s.server.url}/plugins/desk/build`, 1)).status).toBe(401);
    for (const verb of ["build", "stock", "reset"]) {
      const res = await post(`${s.server.url}/plugins/desk/${verb}`, 1, pass("bob"));
      expect(res.status, verb).toBe(403);
      expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("answers the owner on every verb, and a grantee on the verb of their scope only", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    for (const verb of ["build", "stock", "reset"]) {
      const res = await post(`${s.server.url}/plugins/desk/${verb}`, 1, pass("alice"));
      expect(res.status, verb).toBe(200);
      expect(await res.json()).toMatchObject({ principal: `${issuer.url}#alice`, scopes: ["owner", "palette", "placement"] });
    }
    const grant = await fetch(`${s.server.url}/acl/${encodeURIComponent(`${issuer.url}#bob`)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...pass("alice") },
      body: JSON.stringify({ scopes: ["placement"] }),
    });
    expect(grant.status).toBe(200);
    expect((await post(`${s.server.url}/plugins/desk/build`, 1, pass("bob"))).status).toBe(200);
    expect((await post(`${s.server.url}/plugins/desk/stock`, 1, pass("bob"))).status).toBe(403);
    expect((await post(`${s.server.url}/plugins/desk/reset`, 1, pass("bob"))).status).toBe(403);
  });

  it("in a world with no owner, gives every visitor the open principal's scopes and never owner", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const built = await post(`${s.server.url}/plugins/desk/build`, 1);
    expect(built.status).toBe(200);
    expect(await built.json()).toMatchObject({ principal: null });
    expect((await post(`${s.server.url}/plugins/desk/reset`, 1)).status).toBe(403);
  });
});

describe("the principal is the host's", () => {
  it("gives the plugin the verified name, and leaves a principal the visitor wrote inside the body", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const res = await post(`${s.server.url}/plugins/desk/echo`, { principal: `${issuer.url}#alice`, scopes: ["owner"] }, pass("bob"));
    expect(await res.json()).toEqual({ principal: `${issuer.url}#bob`, scopes: [], body: { principal: `${issuer.url}#alice`, scopes: ["owner"] } });
  });

  it("does not let another plugin put a request on a plugin's topic", async () => {
    // Shortly after it is ready, it forges a request to the other plugin, and says so in its log.
    const forger: PluginSpec = {
      code: `
export function start(ctx) {
  ctx.clock.setTimer(300, () => {
    ctx.log.info("forging");
    ctx.bus.request("wos/plugin/desk/request/echo", { principal: "forged#owner", scopes: ["owner"], body: "forged" }, 500).catch(() => {});
  });
}`,
    };
    const s = await serve(cleanup, { plugins: { desk: DESK, forger } });
    for (let i = 0; i < 40 && !s.logs.some((l) => l.plugin === "forger" && l.msg === "forging"); i++) await pause(100);
    expect(s.logs.some((l) => l.plugin === "forger" && l.msg === "forging")).toBe(true);
    await pause(500);
    expect((await (await post(`${s.server.url}/plugins/desk/count`, null)).json()) as object).toEqual({ calls: 0 });
  });

  it("the broker closes a plugin's connection for that publish, and nobody hears it", async () => {
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const host = await connectBus({ url: broker.url, ...broker.issueHost() });
    cleanup.push(() => host.close());
    const heard: unknown[] = [];
    host.handle("wos/plugin/a/request/x", (b) => void heard.push(b));
    await host.settled();
    const cred = broker.issue("b");
    const c = mqtt.connect(broker.url, { clientId: cred.username, username: cred.username, password: cred.password, reconnectPeriod: 0 });
    await new Promise<void>((ok) => c.once("connect", () => ok()));
    const closed = new Promise<void>((ok) => c.once("close", () => ok()));
    const id = newId();
    c.publish("wos/plugin/a/request/x", encodeRequest(id, `wos/reply/plugin-b/${id}`, { principal: "forged" }));
    await closed;
    await pause(100);
    expect(heard).toEqual([]);
    c.end(true);
  });

  it("does not let a plugin listen to another plugin's requests", async () => {
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const cred = broker.issue("b");
    const c = mqtt.connect(broker.url, { clientId: cred.username, username: cred.username, password: cred.password, reconnectPeriod: 0 });
    cleanup.push(() => void c.end(true));
    await new Promise<void>((ok) => c.once("connect", () => ok()));
    // The client reports a refused subscription as an error; 128 is the refusal's own code.
    const granted = async (filter: string) => (await c.subscribeAsync(filter).catch(() => [{ qos: 128 }]))[0]!.qos;
    expect(await granted("wos/plugin/a/request/+")).toBe(128);
    expect(await granted("wos/plugin/+/request/+")).toBe(128);
    expect(await granted("wos/plugin/#")).toBe(128);
    expect(await granted("wos/plugin/b/request/+")).toBe(0);
    expect(await granted("wos/plugin/b/request/go")).toBe(0);
  });
});

describe("what is not declared is not there", () => {
  it("answers 404 for an unknown plugin or verb, and puts nothing on the bus", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1)).status).toBe(200);
    const before = s.busMessages();
    expect(before).toBeGreaterThan(0);
    for (const path of ["nobody/echo", "desk/undeclared", "desk/Echo", "desk/echo/extra", "desk", "desk/..%2Fecho", "%2e%2e/echo"]) {
      const res = await post(`${s.server.url}/plugins/${path}`, 1);
      expect(res.status, path).toBe(404);
    }
    await pause(100);
    expect(s.busMessages()).toBe(before);
  });

  it("answers 404 in a world with no plugins at all", async () => {
    const s = await serve(cleanup, { plugins: {} });
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1)).status).toBe(404);
  });
});

describe("the limits", () => {
  it("refuses a body one byte over as 413, and takes one at the limit", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const at = JSON.stringify("a".repeat(64 * KIB - 2));
    expect(Buffer.byteLength(at)).toBe(64 * KIB);
    expect((await fetch(`${s.server.url}/plugins/desk/echo`, { method: "POST", body: at })).status).toBe(200);
    const over = await fetch(`${s.server.url}/plugins/desk/echo`, { method: "POST", body: JSON.stringify("a".repeat(64 * KIB - 1)) });
    expect(over.status).toBe(413);
  });

  it("refuses an oversized body before it is read whole: by its declared length", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    // The rest of the body is never sent, so only a host that answers from the length answers at all.
    expect(await partialPost(`${s.server.url}/plugins/desk/echo`, [`Content-Length: ${64 * KIB + 1}`], '"aaaa', 3000)).toBe("413");
  });

  it("refuses an oversized body before it is read whole: with no declared length", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const chunk = "a".repeat(70 * KIB);
    // One chunk past the limit and no end of body.
    expect(await partialPost(`${s.server.url}/plugins/desk/echo`, ["Transfer-Encoding: chunked"], `${chunk.length.toString(16)}\r\n${chunk}\r\n`, 3000)).toBe("413");
  });

  it("refuses before the body, in order: who asks, then the size", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    expect(await partialPost(`${s.server.url}/plugins/desk/reset`, [`Content-Length: 10`], "", 3000)).toBe("401");
  });

  it("answers 502 for a reply over the cap, and passes one under it", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    expect((await post(`${s.server.url}/plugins/desk/big`, { bytes: 200 * KIB })).status).toBe(200);
    const res = await post(`${s.server.url}/plugins/desk/big`, { bytes: 256 * KIB });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "BAD_PLUGIN_ANSWER" });
  });

  it("answers 502 for a status of 99, 600, a fraction or none, and for a handler that throws", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    for (const status of [99, 600, 200.5, "200", "none"]) {
      expect((await post(`${s.server.url}/plugins/desk/odd`, { status })).status, String(status)).toBe(502);
    }
    expect((await post(`${s.server.url}/plugins/desk/odd`, { status: 599 })).status).toBe(599);
    expect((await post(`${s.server.url}/plugins/desk/odd`, { status: 418 })).status).toBe(418);
    expect((await post(`${s.server.url}/plugins/desk/throws`, null)).status).toBe(502);
  });

  it("answers 503 when the plugin does not answer within the wait", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK }, floor: { pluginRequestWaitMs: 150 } });
    const res = await post(`${s.server.url}/plugins/desk/slow`, { ms: 600 });
    expect(res.status).toBe(503);
  });

  it("answers 429 with a retry time past the asker's rate", async () => {
    const s = await serve(cleanup, { config: { plugins: { requestsPerAskerPerMinute: 3 } }, plugins: { desk: DESK } });
    for (let i = 0; i < 3; i++) expect((await post(`${s.server.url}/plugins/desk/echo`, i)).status).toBe(200);
    const res = await post(`${s.server.url}/plugins/desk/echo`, 4);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await res.json()).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("answers 429 past the world's rate, whoever asks", async () => {
    const s = await serve(cleanup, {
      config: { ...owned(), plugins: { requestsPerMinute: 2, requestsPerAskerPerMinute: 100 } },
      plugins: { desk: DESK },
    });
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1, pass("alice"))).status).toBe(200);
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1, pass("bob"))).status).toBe(200);
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1, pass("carol"))).status).toBe(429);
  });

  it("answers 503 past eight requests in flight for one plugin", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const held = Array.from({ length: 8 }, () => post(`${s.server.url}/plugins/desk/slow`, { ms: 800 }));
    await pause(250);
    const ninth = await post(`${s.server.url}/plugins/desk/echo`, 1);
    expect(ninth.status).toBe(503);
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(8).fill(200));
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1)).status).toBe(200);
  });
});

describe("the page that asks, and the name it asked by", () => {
  const origin = (s: { server: { url: string } }, value: string | undefined, extra: Record<string, string> = {}) =>
    rawRequest(`${s.server.url}/plugins/desk/echo`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(value === undefined ? {} : { origin: value }), ...extra },
      body: "1",
    });

  it("answers the preflight for POST with authorization, content-type and prefer", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const res = await rawRequest(`${s.server.url}/plugins/desk/echo`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-methods"]).toBe("POST");
    expect(res.headers["access-control-allow-headers"]).toBe("authorization, content-type, prefer");
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("in a world with no owner, refuses an origin the operator did not list", async () => {
    const s = await serve(cleanup, { config: { plugins: { origins: ["https://app.example"] } }, plugins: { desk: DESK } });
    const unlisted = await origin(s, "https://elsewhere.example");
    expect(unlisted.status).toBe(403);
    expect(unlisted.headers["access-control-allow-origin"]).toBeUndefined();
    const listed = await origin(s, "https://app.example");
    expect(listed.status).toBe(200);
    expect(listed.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(String(listed.headers.vary)).toMatch(/origin/i);
    expect((await origin(s, undefined)).status).toBe(200);
    // A page on this machine is not on the list either, once there is a list.
    expect((await origin(s, "http://localhost:5173")).status).toBe(403);
    expect((await (await post(`${s.server.url}/plugins/desk/count`, null)).json()) as object).toEqual({ calls: 2 });
  });

  it("with no list, takes pages on this machine and no others, and never the null origin", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    for (const ok of ["http://localhost:5173", "http://127.0.0.1:8080", "https://localhost", "http://[::1]:3000"]) expect((await origin(s, ok)).status, ok).toBe(200);
    for (const no of ["https://elsewhere.example", "http://localhost.elsewhere.example", "http://127.0.0.1.elsewhere.example:80", "null", "file://"]) {
      expect((await origin(s, no)).status, no).toBe(403);
    }
  });

  it("refuses the null origin even when the operator lists it", async () => {
    // Every sandboxed frame and local file has it, so listing it would list them all.
    const s = await serve(cleanup, { config: { plugins: { origins: ["null", "https://app.example"] } }, plugins: { desk: DESK } });
    expect((await origin(s, "null")).status).toBe(403);
    expect((await origin(s, "https://app.example")).status).toBe(200);
  });

  it("refuses a request a browser says came from another site, even with no origin named", async () => {
    // A browser marks where a request came from. One that says another site, and names no origin to check, is not
    // taken for a request no page made.
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    expect((await origin(s, undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await origin(s, undefined, { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await origin(s, undefined, { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await origin(s, undefined, { "sec-fetch-site": "none" })).status).toBe(200);
    expect((await origin(s, "http://localhost:5173", { "sec-fetch-site": "cross-site" })).status).toBe(200);
  });

  it("refuses the preflight of an unlisted origin too", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const res = await rawRequest(`${s.server.url}/plugins/desk/echo`, { method: "OPTIONS", headers: { origin: "https://elsewhere.example", "access-control-request-method": "POST" } });
    expect(res.status).toBe(403);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("refuses a Host that is not the address it listens on", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const port = new URL(s.server.url).port;
    expect((await origin(s, undefined, { host: `elsewhere.example:${port}` })).status).toBe(403);
    expect((await origin(s, undefined, { host: `127.0.0.1:${Number(port) + 1}` })).status).toBe(403);
    expect((await origin(s, undefined, { host: `127.0.0.1:${port}` })).status).toBe(200);
    expect((await origin(s, undefined, { host: `localhost:${port}` })).status).toBe(200);
    // A topic read is held to the same name: a page whose own name was pointed here reads nothing.
    const read = await rawRequest(`${s.server.url}/plugins/desk/topics/none`, { headers: { host: `elsewhere.example:${port}` } });
    expect(read.status).toBe(403);
  });

  it("takes a Host the operator lists", async () => {
    const s = await serve(cleanup, { config: { plugins: { hosts: ["worlds.example"] } }, plugins: { desk: DESK } });
    expect((await origin(s, undefined, { host: "worlds.example" })).status).toBe(200);
    expect((await origin(s, undefined, { host: "other.example" })).status).toBe(403);
  });

  it("holds a world with an owner to neither: its passes are the check", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const res = await origin(s, "https://elsewhere.example", { host: "worlds.example" });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("a world with an owner answers a frame with no origin of its own: by the visitor's pass, or as a reader without one", async () => {
    // A shell that runs a world in a frame with no rights sends `Origin: null`. A world with no owner refuses
    // that; one with an owner has the pass to go by, so the same frame is answered.
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    const ask = (verb: string, headers: Record<string, string> = {}) =>
      rawRequest(`${s.server.url}/plugins/desk/${verb}`, { method: "POST", headers: { "content-type": "application/json", origin: "null", ...headers }, body: "1" });
    const reader = await ask("echo");
    expect(reader.status).toBe(200);
    expect(reader.headers["access-control-allow-origin"]).toBe("*");
    expect(JSON.parse(reader.text)).toEqual({ principal: null, scopes: [], body: 1 });
    const owner = await ask("reset", pass("alice"));
    expect(owner.status).toBe(200);
    expect(owner.headers["access-control-allow-origin"]).toBe("*");
    expect(JSON.parse(owner.text)).toMatchObject({ principal: `${issuer.url}#alice` });
    expect((await ask("build")).status).toBe(401);
    expect((await ask("build", pass("bob"))).status).toBe(403);
    // The browser's question before a request that carries a pass.
    const before = await rawRequest(`${s.server.url}/plugins/desk/reset`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
    expect(before.status).toBe(204);
    expect(before.headers["access-control-allow-origin"]).toBe("*");
    expect(String(before.headers["access-control-allow-headers"])).toMatch(/authorization/);
    // The same frame, and a world with no owner: refused, whatever it carries.
    const open = await serve(cleanup, { plugins: { desk: DESK } });
    const refused = await rawRequest(`${open.server.url}/plugins/desk/echo`, { method: "POST", headers: { "content-type": "application/json", origin: "null" }, body: "1" });
    expect(refused.status).toBe(403);
  });
});

describe("many worlds", () => {
  it("a request reaches only its own world's plugin", async () => {
    const root = mkdtempSync(join(tmpdir(), "wos-many-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const named = (world: string): PluginSpec => ({
      requests: { who: { who: "reader" } },
      code: `export function start(ctx) { ctx.requests.handle("who", () => ({ status: 200, body: ${JSON.stringify(world)} })); }`,
    });
    for (const world of ["garden", "loft"]) {
      mkdirSync(join(root, world, "assets"), { recursive: true });
      writePlugin(join(root, world), "desk", named(world));
    }
    mkdirSync(join(root, "bare", "assets"), { recursive: true });
    const server = await serveWorlds({ dir: root, store: "json", pluginRunner: RUNNER, pluginLog: () => {} });
    cleanup.push(() => server.close());
    const ask = async (world: string) => {
      for (let i = 0; i < 80; i++) {
        const res = await post(`${server.url}/${world}/plugins/desk/who`, null);
        if (res.status !== 503) return { status: res.status, body: (await res.json()) as unknown };
        await pause(250);
      }
      throw new Error(`${world}'s plugin never answered`);
    };
    expect(await ask("garden")).toEqual({ status: 200, body: "garden" });
    expect(await ask("loft")).toEqual({ status: 200, body: "loft" });
    expect((await post(`${server.url}/bare/plugins/desk/who`, null)).status).toBe(404);
  });
});

void worldDir;
