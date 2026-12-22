// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A block edit on a planet's region, over the namespace: a session
 * write. The ingress verifies who is writing, then hands the edit to the
 * plugin that answers for the planet's regions on the bus, and answers with
 * what that plugin decided. Nothing here knows what a block is.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { DIST, buildFresh } from "../support/built.js";
import { makeWorldDir, removeWorldDir } from "./fixture.js";

const RUNNER = join(DIST, "host-process", "plugins", "runner.js");
beforeAll(() => buildFresh(), 120_000);

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** An OIDC issuer on loopback publishing one RSA key. */
async function issuer(): Promise<{ url: string; token(sub: string): string }> {
  const server: Server = createServer((req, res) => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    if (req.url === "/.well-known/openid-configuration") res.end(JSON.stringify({ issuer: url, jwks_uri: `${url}keys` }));
    else if (req.url === "/keys") res.end(JSON.stringify({ keys: [{ ...(rsa.publicKey.export({ format: "jwk" }) as object), kid: "k", alg: "RS256" }] }));
    else res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanup.push(() => new Promise<void>((ok) => server.close(() => ok())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  return {
    url,
    token(sub) {
      const input = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: url, sub, exp: Math.floor(Date.now() / 1000) + 600, client_id: "planet-client" })}`;
      return `${input}.${sign("sha256", Buffer.from(input), rsa.privateKey).toString("base64url")}`;
    },
  };
}

/** A stand-in for the plugin answering for a planet's regions: answers each edit with what it was given. */
const BACKEND = `
export async function start(ctx) {
  ctx.bus.handle("planet/block-edit", (edit) => edit.pos.x === 99 ? { status: 403, body: { reason: "protected" } } : { status: 200, body: { got: edit } });
  ctx.bus.handle("planet/wake", (wake) => wake.area === "nx-9-9" ? { status: 404, body: { reason: "no-such-region" } } : { status: 202, body: { waking: true, got: wake } });
}`;

async function serve(o: { backend?: boolean; issuer?: string; planets?: string[] } = {}): Promise<FloorServer> {
  const dir = makeWorldDir();
  cleanup.push(() => removeWorldDir(dir));
  if (o.backend !== false) {
    const folder = join(dir, "plugins", "planet-regions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "main.mjs"), BACKEND);
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "planet-regions", version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
  }
  if (o.issuer) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify({ identity: { issuers: [{ issuer: o.issuer, clients: ["planet-client"] }] }, ...(o.planets ? { planets: o.planets } : {}) }));
  const server = await serveFloor({ dir, store: "json", pluginRunner: RUNNER, pluginLog: () => {} });
  cleanup.push(() => server.close());
  if (o.backend !== false) await server.plugins!.waitFor("planet-regions", "running", 30_000);
  return server;
}

const edit = (server: FloorServer, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  fetch(`${server.url}/${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("a block edit over the namespace", () => {
  it("is a session write: no token, or one that does not verify, is refused before anything is asked of the region", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const none = await edit(server, "PUT", "area/pz-0-1/node/1_2_3", { "if-match": '"air"' }, { node: "mcl_core:stone" });
    expect(none.status).toBe(401);
    expect((await none.json()).code).toBe("UNAUTHENTICATED");
    const forged = await edit(server, "PUT", "area/pz-0-1/node/1_2_3", { authorization: `Bearer ${id.token("v").slice(0, -4)}AAAA`, "if-match": '"air"' }, { node: "mcl_core:stone" });
    expect(forged.status).toBe(401);
  }, 60_000);

  it("is handed to the planet's regions with the verified writer, the node it expects to find, and the body; their answer is the reply", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const res = await edit(server, "PUT", "area/pz-0-1/node/-4_20_7", { authorization: `Bearer ${id.token("visitor-1")}`, "if-match": '"air"' }, { node: "mcl_core:stone", param2: 0, from: [-4, 22, 4] });
    expect(res.status).toBe(200);
    expect((await res.json()).got).toEqual({
      principal: `${id.url}#visitor-1`,
      method: "PUT",
      area: "pz-0-1",
      pos: { x: -4, y: 20, z: 7 },
      expect: "air",
      body: { node: "mcl_core:stone", param2: 0, from: [-4, 22, 4] },
    });
    const dig = await edit(server, "DELETE", "area/pz-0-1/node/99_0_0", { authorization: `Bearer ${id.token("visitor-1")}`, "if-match": '"mcl_core:stone"' }, { from: [99, 2, 0] });
    expect(dig.status).toBe(403);
    expect(await dig.json()).toEqual({ reason: "protected" });
  }, 60_000);

  it("names the block it expects as a quoted tag; an edit without one, or a malformed position, is refused as invalid", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const auth = { authorization: `Bearer ${id.token("visitor-1")}` };
    expect((await edit(server, "PUT", "area/pz-0-1/node/1_2_3", auth, { node: "a:b" })).status).toBe(400);
    expect((await edit(server, "PUT", "area/pz-0-1/node/1_2", { ...auth, "if-match": '"air"' }, { node: "a:b" })).status).toBe(404);
    expect((await edit(server, "PUT", "area/pz-0-1/node/1_2_3", { ...auth, "if-match": "air" }, { node: "a:b" })).status).toBe(400);
  }, 60_000);

  it("answers 503 when no plugin answers for the planet's regions", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url, backend: false });
    const res = await edit(server, "DELETE", "area/pz-0-1/node/1_2_3", { authorization: `Bearer ${id.token("v")}`, "if-match": '"a:b"' }, {});
    expect(res.status).toBe(503);
  }, 60_000);

  it("refuses every writer when the world trusts no issuer", async () => {
    const id = await issuer();
    const server = await serve();
    expect((await edit(server, "DELETE", "area/pz-0-1/node/1_2_3", { authorization: `Bearer ${id.token("v")}`, "if-match": '"a:b"' }, {})).status).toBe(401);
  }, 60_000);
});

describe("waking an area over the namespace", () => {
  it("takes a POST at the area's wake route with the writer's pass, hands the verified writer and the area to the planet's regions, and relays their answer", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const res = await edit(server, "POST", "area/pz-0-1/wake", { authorization: `Bearer ${id.token("visitor-1")}` });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ waking: true, got: { principal: `${id.url}#visitor-1`, area: "pz-0-1" } });
    const none = await edit(server, "POST", "area/nx-9-9/wake", { authorization: `Bearer ${id.token("visitor-1")}` });
    expect(none.status).toBe(404);
  }, 60_000);

  it("is a session write's door: no pass, or one that does not verify, is refused before anything is asked; a preflight is answered for POST", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const none = await edit(server, "POST", "area/pz-0-1/wake");
    expect(none.status).toBe(401);
    expect((await none.json()).code).toBe("UNAUTHENTICATED");
    expect((await edit(server, "POST", "area/pz-0-1/wake", { authorization: `Bearer ${id.token("v").slice(0, -4)}AAAA` })).status).toBe(401);
    expect((await edit(server, "GET", "area/pz-0-1/wake", { authorization: `Bearer ${id.token("v")}` })).status).toBe(404);
    const pre = await fetch(`${server.url}/area/pz-0-1/wake`, { method: "OPTIONS", headers: { origin: "https://shell.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
  }, 60_000);
});

describe("a block edit over the namespace, from another origin", () => {
  it("lets a shell on another origin write: the preflight names the methods and headers, and every answer carries CORS", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url });
    const pre = await fetch(`${server.url}/area/pz-0-1/node/1_2_3`, { method: "OPTIONS", headers: { origin: "http://localhost:5221", "access-control-request-method": "PUT" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-methods")).toMatch(/PUT/);
    expect(pre.headers.get("access-control-allow-methods")).toMatch(/DELETE/);
    expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toMatch(/authorization/);
    expect(pre.headers.get("access-control-allow-headers")?.toLowerCase()).toMatch(/if-match/);
    const res = await edit(server, "PUT", "area/pz-0-1/node/1_2_3", { "if-match": '"air"' }, { node: "a:b" });
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  }, 60_000);

  it("takes no body larger than a write needs: it is refused, and never held in memory", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url, backend: false });
    const big = await fetch(`${server.url}/entities/a`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }) });
    expect(big.status).toBe(413);
    const edit2 = await edit(server, "PUT", "area/pz-0-1/node/1_2_3", { authorization: `Bearer ${id.token("v")}`, "if-match": '"air"' }, { node: "a:b", pad: "x".repeat(2 * 1024 * 1024) });
    expect(edit2.status).toBe(413);
  }, 60_000);
});

describe("what the world takes writes for", () => {
  it("says, at a well-known address on its own origin, which planet descriptions it takes edits for", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url, backend: false, planets: ["https://planet.example/planet.json"] });
    const res = await fetch(`${server.url}/.well-known/planet-writes.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ descriptions: ["https://planet.example/planet.json"], documents: { "https://planet.example/planet.json": [] } });
    const none = await serve({ issuer: id.url, backend: false });
    expect(await (await fetch(`${none.url}/.well-known/planet-writes.json`)).json()).toEqual({ descriptions: [], documents: {} });
  }, 60_000);

  it("will not start with an issuer it names without its clients: every token of that issuer would be refused, or worse, taken", async () => {
    const dir = makeWorldDir();
    cleanup.push(() => removeWorldDir(dir));
    writeFileSync(join(dir, "worldos.config.json"), JSON.stringify({ identity: { issuers: [{ issuer: "https://id.example/", audience: "planet" }] } }));
    await expect(serveFloor({ dir, store: "json" })).rejects.toThrow(/clients/);
  }, 60_000);
});

describe("signing in", () => {
  it("serves no sign-in return page: a visitor signs in with the shell, and the world only ever sees a pass", async () => {
    const id = await issuer();
    const server = await serve({ issuer: id.url, backend: false });
    expect((await fetch(`${server.url}/signin-done.html?code=c1&state=s1`)).status).toBe(404);
  }, 60_000);
});
