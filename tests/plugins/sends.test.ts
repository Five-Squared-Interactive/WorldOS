// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * One-way sends to a world's plugins: `POST plugins/<name>/<verb>` with
 * `Prefer: return=minimal`.
 *
 * A send is a request the visitor wants no answer to: steering, many times
 * a second. The host answers 204 as soon as it has decided the send may go
 * and has read it, and the plugin hears it as it hears any request. Only a
 * verb whose manifest says it takes sends does, and everything that holds a
 * request holds a send: who asks, the page it came from, the plugin's
 * places. A send has its own rate and its own, smaller, size. Against a
 * real `serveFloor` and real plugin processes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { discoverPlugins } from "../../src/host-process/plugins/manifest.js";
import { DEFAULT_SENDS_PER_ASKER_PER_SECOND, MAX_SEND_BYTES } from "../../src/host-process/plugin-routes.js";
import { buildFresh } from "../support/built.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { post, rawRequest, serve, type PluginSpec } from "./served.js";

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
const SEND = { prefer: "return=minimal" };

/** Keeps what it was sent; `heard` answers it. `fly` takes sends from anyone, `steer` from a builder, `ask` takes none. */
const SIM: PluginSpec = {
  requests: {
    fly: { who: "reader", send: true },
    steer: { who: "placement", send: true },
    slow: { who: "reader", send: true },
    ask: { who: "reader" },
    heard: { who: "reader" },
  },
  code: `
const heard = [];
export function start(ctx) {
  ctx.requests.handle("fly", (r) => { heard.push({ verb: "fly", principal: r.principal, body: r.body }); return { status: 200, body: "an answer nobody reads" }; });
  ctx.requests.handle("steer", (r) => { heard.push({ verb: "steer", principal: r.principal, body: r.body }); return { status: 200 }; });
  ctx.requests.handle("slow", (r) => new Promise((ok) => setTimeout(() => { heard.push({ verb: "slow", body: r.body }); ok({ status: 200 }); }, 1500)));
  ctx.requests.handle("ask", (r) => { heard.push({ verb: "ask", body: r.body }); return { status: 200, body: "asked" }; });
  ctx.requests.handle("heard", () => ({ status: 200, body: heard }));
}`,
};

const owned = () => ({
  identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] },
  owner: `${issuer.url}#alice`,
});
const pass = (sub: string) => ({ authorization: `Bearer ${issuer.token(sub)}` });
const heard = async (url: string) => (await (await post(`${url}/plugins/sim/heard`, null)).json()) as Array<{ verb: string; principal?: string | null; body: unknown }>;

describe("a manifest says which verbs take sends", () => {
  function refusal(requests: object): string {
    const dir = mkdtempSync(join(tmpdir(), "wos-manifest-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "plugins", "sim"), { recursive: true });
    writeFileSync(join(dir, "plugins", "sim", "main.mjs"), "export function start() {}");
    writeFileSync(join(dir, "plugins", "sim", "plugin.json"), JSON.stringify({ name: "sim", version: "1", entry: "./main.mjs", runtime: "process:node", scopes: [], requests }));
    return discoverPlugins(dir).refused.find((r) => r.name === "sim")?.reason ?? "";
  }

  it("loads a verb with send true or false, and one that says nothing", () => {
    expect(refusal({ fly: { who: "reader", send: true }, ask: { who: "reader", send: false }, plain: { who: "owner" } })).toBe("");
  });

  it("refuses a send that is not a boolean, with the reason", () => {
    expect(refusal({ fly: { who: "reader", send: "yes" } })).toMatch(/send/);
    expect(refusal({ fly: { who: "reader", send: 1 } })).toMatch(/send/);
  });
});

describe("a send is taken", () => {
  it("answers 204 with no body, and the plugin hears the body and who sent it", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { sim: SIM } });
    const res = await post(`${s.server.url}/plugins/sim/fly`, { stick: [0.5, -1] }, { ...SEND, ...pass("bob") });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await pause(150);
    expect(await heard(s.server.url)).toEqual([{ verb: "fly", principal: `${issuer.url}#bob`, body: { stick: [0.5, -1] } }]);
  });

  it("does not wait for the plugin: a slow handler is answered at once, and still hears it", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const before = Date.now();
    const res = await post(`${s.server.url}/plugins/sim/slow`, 7, SEND);
    expect(res.status).toBe(204);
    expect(Date.now() - before).toBeLessThan(1200);
    await pause(1900);
    expect(await heard(s.server.url)).toEqual([{ verb: "slow", body: 7 }]);
  });

  it("the same verb asked without the header is an ordinary request, answered by the plugin", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const res = await post(`${s.server.url}/plugins/sim/fly`, 1);
    expect(res.status).toBe(200);
    expect(await res.json()).toBe("an answer nobody reads");
  });

  it("answers the preflight with prefer among the headers a page may send", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { sim: SIM } });
    const res = await rawRequest(`${s.server.url}/plugins/sim/fly`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type, prefer" } });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-headers"]).toBe("authorization, content-type, prefer");
  });
});

describe("what holds a request holds a send", () => {
  it("refuses a verb that does not take sends as 403, and the plugin hears nothing", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const res = await post(`${s.server.url}/plugins/sim/ask`, 1, SEND);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "FORBIDDEN" });
    await pause(100);
    expect(await heard(s.server.url)).toEqual([]);
  });

  it("answers 404 for a verb or plugin that is not there", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    expect((await post(`${s.server.url}/plugins/sim/nothing`, 1, SEND)).status).toBe(404);
    expect((await post(`${s.server.url}/plugins/other/fly`, 1, SEND)).status).toBe(404);
  });

  it("holds a send to the verb's who: no pass is 401, a pass without the scope 403, a bad pass 401", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { sim: SIM } });
    expect((await post(`${s.server.url}/plugins/sim/steer`, 1, SEND)).status).toBe(401);
    expect((await post(`${s.server.url}/plugins/sim/steer`, 1, { ...SEND, ...pass("bob") })).status).toBe(403);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, { ...SEND, authorization: "Bearer not.a.pass" })).status).toBe(401);
    expect((await post(`${s.server.url}/plugins/sim/steer`, 2, { ...SEND, ...pass("alice") })).status).toBe(204);
    await pause(150);
    expect(await heard(s.server.url)).toEqual([{ verb: "steer", principal: `${issuer.url}#alice`, body: 2 }]);
  });

  it("in a world with no owner, refuses a send from a page the operator did not list", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const res = await rawRequest(`${s.server.url}/plugins/sim/fly`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", ...SEND }, body: "1" });
    expect(res.status).toBe(403);
    await pause(100);
    expect(await heard(s.server.url)).toEqual([]);
  });

  it("refuses a body that is not JSON as 400", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const res = await fetch(`${s.server.url}/plugins/sim/fly`, { method: "POST", headers: SEND, body: "{not json" });
    expect(res.status).toBe(400);
  });
});

describe("a send's own limits", () => {
  it("takes a body at the size and refuses one a byte over as 413, by its declared length and without one", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const at = JSON.stringify("x".repeat(MAX_SEND_BYTES - 2));
    const over = JSON.stringify("x".repeat(MAX_SEND_BYTES - 1));
    const send = (body: string) => fetch(`${s.server.url}/plugins/sim/fly`, { method: "POST", headers: { "content-type": "application/json", ...SEND }, body });
    expect((await send(at)).status).toBe(204);
    expect((await send(over)).status).toBe(413);
    const undeclared = await rawRequest(`${s.server.url}/plugins/sim/fly`, { method: "POST", headers: { "content-type": "application/json", "transfer-encoding": "chunked", ...SEND }, body: over });
    expect(undeclared.status).toBe(413);
    // The same body is an ordinary request's to carry.
    expect((await fetch(`${s.server.url}/plugins/sim/fly`, { method: "POST", headers: { "content-type": "application/json" }, body: over })).status).toBe(200);
  });

  it("takes thirty a second from one sender by default, where an ordinary request is held to sixty a minute", async () => {
    expect(DEFAULT_SENDS_PER_ASKER_PER_SECOND).toBe(30);
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const statuses: number[] = [];
    // Two seconds of steering at thirty a second: every one is taken.
    for (let i = 0; i < 60; i++) {
      statuses.push((await post(`${s.server.url}/plugins/sim/fly`, i, SEND)).status);
      await pause(33);
    }
    expect(statuses).toEqual(Array(60).fill(204));
  });

  it("answers 429 with a retry time past the sender's rate, and takes sends again as time passes", async () => {
    const s = await serve(cleanup, { config: { plugins: { sendsPerAskerPerSecond: 2 } }, plugins: { sim: SIM } });
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, SEND)).status).toBe(204);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 2, SEND)).status).toBe(204);
    const res = await post(`${s.server.url}/plugins/sim/fly`, 3, SEND);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await res.json()).toMatchObject({ code: "RATE_LIMITED" });
    await pause(1100);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 4, SEND)).status).toBe(204);
  });

  it("answers 429 past the world's rate for sends, whoever sends", async () => {
    const s = await serve(cleanup, { config: { ...owned(), plugins: { sendsPerSecond: 2, sendsPerAskerPerSecond: 50 } }, plugins: { sim: SIM } });
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, { ...SEND, ...pass("alice") })).status).toBe(204);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, { ...SEND, ...pass("bob") })).status).toBe(204);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, { ...SEND, ...pass("carol") })).status).toBe(429);
  });

  it("keeps the two rates apart: sends spend none of the requests', and requests none of the sends'", async () => {
    const s = await serve(cleanup, { config: { plugins: { requestsPerAskerPerMinute: 2, sendsPerAskerPerSecond: 3 } }, plugins: { sim: SIM } });
    for (let i = 0; i < 3; i++) expect((await post(`${s.server.url}/plugins/sim/fly`, i, SEND)).status).toBe(204);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 9, SEND)).status).toBe(429);
    expect((await post(`${s.server.url}/plugins/sim/ask`, 1)).status).toBe(200);
    expect((await post(`${s.server.url}/plugins/sim/ask`, 2)).status).toBe(200);
    expect((await post(`${s.server.url}/plugins/sim/ask`, 3)).status).toBe(429);
  });

  it("an operator who sets the sends' rate to nothing takes none", async () => {
    const s = await serve(cleanup, { config: { plugins: { sendsPerAskerPerSecond: 0 } }, plugins: { sim: SIM } });
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1, SEND)).status).toBe(429);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 1)).status).toBe(200);
  });

  it("holds a place among the plugin's requests until its handler is done: past eight, the next is 503", async () => {
    const s = await serve(cleanup, { plugins: { sim: SIM } });
    const first = await Promise.all(Array.from({ length: 8 }, (_, i) => post(`${s.server.url}/plugins/sim/slow`, i, SEND)));
    expect(first.map((r) => r.status)).toEqual(Array(8).fill(204));
    const ninth = await post(`${s.server.url}/plugins/sim/fly`, 9, SEND);
    expect(ninth.status).toBe(503);
    await pause(1900);
    expect((await post(`${s.server.url}/plugins/sim/fly`, 10, SEND)).status).toBe(204);
  });
});
