// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What a hostile world, a slow client or a curious plugin must not get from
 * the plugin routes, each against a real `serveFloor`:
 *
 * - the store says which documents may use a description's plugins, and at
 *   which address, so a world cannot borrow another world's description;
 * - a body that never arrives holds no place among a plugin's requests;
 * - a plugin's process is given a short list of the host's environment;
 * - nothing under `assets/plugins/` is served but a published file, however
 *   the folder's name is cased;
 * - a browser is told it may reach this host from the public web only for
 *   the pages the operator lists;
 * - visitors without a pass are told apart by a forwarded address only when
 *   the operator names the proxy that forwards.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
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
const owned = () => ({ identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] }, owner: `${issuer.url}#alice` });

const DESK: PluginSpec = {
  requests: { echo: { who: "reader" }, env: { who: "reader" }, put: { who: "reader" } },
  code: `
export function start(ctx) {
  ctx.requests.handle("echo", (r) => ({ status: 200, body: r.body }));
  ctx.requests.handle("env", () => ({ status: 200, body: { secret: process.env.WOS_TEST_SECRET ?? null, passed: process.env.WOS_TEST_PASSED ?? null, names: Object.keys(process.env) } }));
  ctx.requests.handle("put", async () => ({ status: 200, body: await ctx.files.put("x", Buffer.from("published"), "txt") }));
}`,
};

const DESC = "https://worlds.example/w/garden/placements.json";
const ADDRESS = "https://store.example/w/garden/plugins";
const DOCUMENTS = ["https://worlds.example/w/garden/index.veml", "https://mirror.example"];

describe("the store says which documents may use a description's plugins", () => {
  it("lists, for its description, the plugins address and the documents", async () => {
    const s = await serve(cleanup, { config: { description: DESC, plugins: { address: ADDRESS, documents: DOCUMENTS } }, plugins: { desk: DESK } });
    const vouching = (await (await fetch(`${s.server.url}/.well-known/placement-writes.json`)).json()) as unknown;
    expect(vouching).toEqual({ descriptions: [DESC], documents: { [DESC]: [] }, plugins: { [DESC]: { address: ADDRESS, documents: DOCUMENTS } } });
  });

  // One list says which worlds are this description's own: what may edit the world may use its plugins.
  it("the plugins' documents are the world's own documents unless the plugins are given a list", async () => {
    const file = async (config: Record<string, unknown>) => {
      const s = await serve(cleanup, { config, plugins: { desk: DESK } });
      return (await (await fetch(`${s.server.url}/.well-known/placement-writes.json`)).json()) as unknown;
    };
    expect(await file({ description: DESC, documents: DOCUMENTS, plugins: { address: ADDRESS } })).toEqual({
      descriptions: [DESC],
      documents: { [DESC]: DOCUMENTS },
      plugins: { [DESC]: { address: ADDRESS, documents: DOCUMENTS } },
    });
    // A list of their own stands alone, narrower or wider, and an empty one shuts the plugins to every world.
    expect(await file({ description: DESC, documents: DOCUMENTS, plugins: { address: ADDRESS, documents: ["https://mirror.example"] } })).toEqual({
      descriptions: [DESC],
      documents: { [DESC]: DOCUMENTS },
      plugins: { [DESC]: { address: ADDRESS, documents: ["https://mirror.example"] } },
    });
    expect(await file({ description: DESC, documents: DOCUMENTS, plugins: { address: ADDRESS, documents: [] } })).toEqual({
      descriptions: [DESC],
      documents: { [DESC]: DOCUMENTS },
      plugins: { [DESC]: { address: ADDRESS, documents: [] } },
    });
    // Something that is not a list is not a list of their own.
    expect(((await file({ description: DESC, documents: DOCUMENTS, plugins: { address: ADDRESS, documents: "https://mirror.example" } })) as { plugins: Record<string, { documents: string[] }> }).plugins[DESC]!.documents).toEqual(DOCUMENTS);
  });

  it("the plugins' documents are held to the same form as the world's: an entry that only tidies into an address is dropped", async () => {
    const odd = ["https://worlds.example/w/..", "https://worlds.example/%2e%2e/x.veml", "https://user:pw@worlds.example/a.veml", "https://worlds.example:443/a.veml", "https://Worlds.Example/a.veml", "https://worlds.example/a.veml#spawn"];
    const s = await serve(cleanup, { config: { description: DESC, plugins: { address: ADDRESS, documents: [...odd, "https://worlds.example/a.veml", "https://mirror.example"] } }, plugins: { desk: DESK } });
    const read = (await (await fetch(`${s.server.url}/.well-known/placement-writes.json`)).json()) as { plugins: Record<string, { documents: string[] }> };
    expect(read.plugins[DESC]!.documents).toEqual(["https://worlds.example/a.veml", "https://mirror.example"]);
  });

  it("vouches for no document where the operator lists none, or gives no address", async () => {
    const none = await serve(cleanup, { config: { description: DESC, plugins: { address: ADDRESS } }, plugins: { desk: DESK } });
    expect(await (await fetch(`${none.server.url}/.well-known/placement-writes.json`)).json()).toEqual({ descriptions: [DESC], documents: { [DESC]: [] }, plugins: { [DESC]: { address: ADDRESS, documents: [] } } });
    const bare = await serve(cleanup, { config: { description: DESC, plugins: { documents: DOCUMENTS } }, plugins: { desk: DESK } });
    expect(await (await fetch(`${bare.server.url}/.well-known/placement-writes.json`)).json()).toEqual({ descriptions: [DESC], documents: { [DESC]: [] }, plugins: {} });
  });

  it("keeps only documents that are absolute http(s) URLs, and an address that is one", async () => {
    const s = await serve(cleanup, {
      config: { description: DESC, plugins: { address: ADDRESS, documents: ["https://worlds.example/a.veml", "*", "", 7, "javascript:alert(1)", "worlds.example"] } },
      plugins: { desk: DESK },
    });
    expect(((await (await fetch(`${s.server.url}/.well-known/placement-writes.json`)).json()) as { plugins: Record<string, { documents: string[] }> }).plugins[DESC]!.documents).toEqual(["https://worlds.example/a.veml"]);
    const bad = await serve(cleanup, { config: { description: DESC, plugins: { address: "/w/garden/plugins", documents: DOCUMENTS } }, plugins: { desk: DESK } });
    expect(((await (await fetch(`${bad.server.url}/.well-known/placement-writes.json`)).json()) as { plugins: object }).plugins).toEqual({});
  });

  it("on a host of many worlds, each description has its own address and documents", async () => {
    const root = mkdtempSync(join(tmpdir(), "wos-many-vouch-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    for (const id of ["a", "b"]) {
      mkdirSync(join(root, id, "assets"), { recursive: true });
      writeFileSync(
        join(root, id, "worldos.config.json"),
        JSON.stringify({ description: `https://worlds.example/${id}/placements.json`, plugins: { address: `https://store.example/${id}/plugins`, documents: [`https://worlds.example/${id}/index.veml`] } }),
      );
    }
    const server = await serveWorlds({ dir: root, store: "json", pluginRunner: RUNNER, pluginLog: () => {} });
    cleanup.push(() => server.close());
    const vouching = (await (await fetch(`${server.url}/.well-known/placement-writes.json`)).json()) as { plugins: Record<string, unknown> };
    expect(vouching.plugins).toEqual({
      "https://worlds.example/a/placements.json": { address: "https://store.example/a/plugins", documents: ["https://worlds.example/a/index.veml"] },
      "https://worlds.example/b/placements.json": { address: "https://store.example/b/plugins", documents: ["https://worlds.example/b/index.veml"] },
    });
  });
});

describe("a body that never arrives", () => {
  it("holds no place among a plugin's requests: eight stalled bodies, and the next visitor is still answered", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK }, floor: { pluginBodyWaitMs: 4000 } });
    const stalled = Array.from({ length: 8 }, () => partialPost(`${s.server.url}/plugins/desk/echo`, ["Content-Length: 100"], '"never finis', 6000));
    await pause(400);
    const res = await post(`${s.server.url}/plugins/desk/echo`, "still here");
    expect(res.status).toBe(200);
    expect(await res.json()).toBe("still here");
    await Promise.all(stalled);
  });

  it("is given up on at the deadline, with 408, and the connection is closed", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK }, floor: { pluginBodyWaitMs: 300 } });
    const began = Date.now();
    expect(await partialPost(`${s.server.url}/plugins/desk/echo`, ["Content-Length: 100"], '"never finis', 5000)).toBe("408");
    expect(Date.now() - began).toBeLessThan(3000);
    // A body sent in time is untouched by the deadline.
    expect((await post(`${s.server.url}/plugins/desk/echo`, 1)).status).toBe(200);
  });
});

describe("a plugin's process and the host's environment", () => {
  it("is given a short list of the host's variables, and those the operator names for it", async () => {
    const saved = { secret: process.env.WOS_TEST_SECRET, passed: process.env.WOS_TEST_PASSED };
    process.env.WOS_TEST_SECRET = "the reader credential, say";
    process.env.WOS_TEST_PASSED = "named by the operator";
    cleanup.push(() => {
      for (const [k, v] of [["WOS_TEST_SECRET", saved.secret], ["WOS_TEST_PASSED", saved.passed]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const dir = worldDir(cleanup);
    writePlugin(dir, "desk", DESK);
    writeFileSync(join(dir, "plugins", "desk.config.json"), JSON.stringify({ env: ["WOS_TEST_PASSED", "WOS_TEST_NOT_SET"] }));
    const s = await serve(cleanup, { dir, plugins: {} });
    const seen = (await (await post(`${s.server.url}/plugins/desk/env`, null)).json()) as { secret: string | null; passed: string | null; names: string[] };
    expect(seen.secret).toBeNull();
    expect(seen.passed).toBe("named by the operator");
    const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "WOS_TEST_PASSED",
      // Windows itself puts these back into every process it starts.
      "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "USERDOMAIN", "USERNAME"]);
    expect(seen.names.filter((n) => !allowed.has(n.toUpperCase()))).toEqual([]);
    expect(seen.names.map((n) => n.toUpperCase())).toContain("PATH");
  });
});

describe("what is served from under assets/plugins", () => {
  it("is a published file and nothing else, however the folder's name is cased", async () => {
    const s = await serve(cleanup, { plugins: { desk: DESK } });
    const published = ((await (await post(`${s.server.url}/plugins/desk/put`, null)).json()) as { ref: string }).ref;
    // Something a plugin's own process wrote beside its published files, as a document a browser would open.
    writeFileSync(join(s.dir, "assets", "plugins", "desk", "notes.veml"), "<veml/>");
    writeFileSync(join(s.dir, "assets", "plugins", "desk", "page.html"), "<script>1</script>");
    for (const folder of ["plugins", "PLUGINS", "Plugins", "pLuGiNs"]) {
      for (const file of ["notes.veml", "page.html", "NOTES.VEML"]) {
        const res = await fetch(`${s.server.url}/assets/${folder}/desk/${file}`);
        expect(res.status, `${folder}/desk/${file}`).toBe(404);
      }
      // The published file, by another casing of its folder: not found, or served exactly as a published file is.
      const res = await fetch(`${s.server.url}/${published.replace("assets/plugins", `assets/${folder}`)}`);
      if (res.status !== 404) {
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type"), folder).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }
    expect((await fetch(`${s.server.url}/${published}`)).status).toBe(200);
  });
});

describe("a browser on the public web asking to reach this host", () => {
  const preflight = (url: string, origin: string) =>
    rawRequest(`${url}/plugins/desk/echo`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-private-network": "true" } });

  it("is told it may only for a page the operator lists, in a world with an owner too", async () => {
    const s = await serve(cleanup, { config: { ...owned(), plugins: { origins: ["https://app.example"] } }, plugins: { desk: DESK } });
    const unlisted = await preflight(s.server.url, "https://elsewhere.example");
    expect(unlisted.status).toBe(204);
    expect(unlisted.headers["access-control-allow-private-network"]).toBeUndefined();
    const listed = await preflight(s.server.url, "https://app.example");
    expect(listed.headers["access-control-allow-private-network"]).toBe("true");
  });

  it("is told it may for no page where the operator lists none", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { desk: DESK } });
    expect((await preflight(s.server.url, "https://elsewhere.example")).headers["access-control-allow-private-network"]).toBeUndefined();
  });
});

describe("telling visitors without a pass apart", () => {
  const ask = (url: string, forwarded: string) => rawRequest(`${url}/plugins/desk/echo`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": forwarded }, body: "1" });

  it("uses the forwarded address when the operator names the proxy it comes through", async () => {
    const s = await serve(cleanup, { config: { plugins: { requestsPerAskerPerMinute: 2, trustedProxies: ["127.0.0.1"] } }, plugins: { desk: DESK } });
    expect((await ask(s.server.url, "203.0.113.5")).status).toBe(200);
    expect((await ask(s.server.url, "203.0.113.5")).status).toBe(200);
    expect((await ask(s.server.url, "203.0.113.5")).status).toBe(429);
    // Another visitor behind the same proxy has a budget of their own.
    expect((await ask(s.server.url, "203.0.113.6")).status).toBe(200);
    // What the visitor wrote in front of the proxy's own entry is not believed.
    expect((await ask(s.server.url, "198.51.100.9, 203.0.113.5")).status).toBe(429);
  });

  it("believes no forwarded address where no proxy is named", async () => {
    const s = await serve(cleanup, { config: { plugins: { requestsPerAskerPerMinute: 2 } }, plugins: { desk: DESK } });
    expect((await ask(s.server.url, "203.0.113.5")).status).toBe(200);
    expect((await ask(s.server.url, "203.0.113.6")).status).toBe(200);
    expect((await ask(s.server.url, "203.0.113.7")).status).toBe(429);
  });
});
