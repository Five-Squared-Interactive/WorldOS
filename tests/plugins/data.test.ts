// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A plugin's data: named bytes it holds for visitors and replaces as it
 * works them out again (`ctx.data.put`), read with
 * `GET plugins/<name>/data/<data>`.
 *
 * Data is live, like the latest thing told on a topic, and unlike a
 * published file: the host keeps the newest bytes under each name in
 * memory, within a count and a total, and nothing of it is written into
 * the world's files. A read is decided as a request is: by the page it
 * came from, the pass, and who the manifest says may read. Against a real
 * `serveFloor` and real plugin processes, over real HTTP.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PLUGIN_DATA_BYTES, HeldData, MAX_DATA_BYTES, MAX_DATA_NAMES } from "../../src/host-process/plugins/held.js";
import { discoverPlugins } from "../../src/host-process/plugins/manifest.js";
import { DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE } from "../../src/host-process/plugin-routes.js";
import { buildFresh } from "../support/built.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { post, rawRequest, serve, type PluginSpec, type Served } from "./served.js";

let issuer: TestIssuer;
beforeAll(async () => {
  buildFresh();
  issuer = await startIssuer();
}, 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const owned = () => ({ identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] }, owner: `${issuer.url}#alice` });
const pass = (sub: string) => ({ authorization: `Bearer ${issuer.token(sub)}` });

/**
 * A plugin that holds what it is asked to: `make` builds `bytes` bytes (as 32-bit floats counting up by `step`, or
 * all `fill`) and gives them to the host under `name`, answering what the host answered and how long it took.
 */
const TERRAIN: PluginSpec = {
  requests: { make: { who: "reader" } },
  data: { "near-positions": { who: "reader" }, "near-shade": { who: "reader" }, builders: { who: "placement" }, owners: { who: "owner" } },
  code: `
export function start(ctx) {
  ctx.requests.handle("make", async (r) => {
    const b = r.body;
    try {
      let what = b.what;
      if (what === undefined) {
        what = new Uint8Array(b.bytes);
        if (b.step !== undefined) {
          const floats = new Float32Array(what.buffer);
          for (let i = 0; i < floats.length; i++) floats[i] = i * b.step;
        } else what.fill(b.fill ?? 0);
      }
      const began = performance.now();
      const held = await ctx.data.put(b.name, what);
      return { status: 200, body: { held, ms: performance.now() - began } };
    } catch (e) {
      return { status: 500, body: { code: e.code ?? null, message: String(e.message) } };
    }
  });
}`,
};

interface Made {
  status: number;
  body: { held?: { size: number }; ms?: number; code?: string | null; message?: string };
}
const make = async (s: Served, body: object): Promise<Made> => {
  const res = await post(`${s.server.url}/plugins/terrain/make`, body);
  return { status: res.status, body: (await res.json()) as Made["body"] };
};
const read = (s: Served, name: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${s.server.url}/plugins/terrain/data/${name}`, { headers });
const bytesOf = async (res: Response): Promise<Buffer> => Buffer.from(await res.arrayBuffer());

describe("a manifest names the data a plugin holds, and who may read each", () => {
  function found(data: unknown) {
    const dir = mkdtempSync(join(tmpdir(), "wos-data-manifest-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "plugins", "terrain"), { recursive: true });
    writeFileSync(join(dir, "plugins", "terrain", "main.mjs"), "export function start() {}");
    writeFileSync(join(dir, "plugins", "terrain", "plugin.json"), JSON.stringify({ name: "terrain", version: "1", entry: "./main.mjs", runtime: "process:node", scopes: [], data }));
    return discoverPlugins(dir);
  }

  it("takes up to 32 names: a viewer of six layers needs twenty", () => {
    expect(MAX_DATA_NAMES).toBe(32);
  });

  it("takes names as a verb's are, each with one of the four who", () => {
    const ok = found({ "near-positions": { who: "reader" }, shade2: { who: "placement" }, p: { who: "palette" }, o: { who: "owner" } });
    expect(ok.refused).toEqual([]);
    expect((ok.plugins[0]!.manifest as { data?: unknown }).data).toEqual({ "near-positions": { who: "reader" }, shade2: { who: "placement" }, p: { who: "palette" }, o: { who: "owner" } });
  });

  it("refuses a manifest whose data is not that, and says why", () => {
    const cases: Array<[unknown, RegExp]> = [
      [["near-positions"], /data is not an object of names/],
      ["near", /data is not an object of names/],
      [{ "Near Positions": { who: "reader" } }, /is not \[a-z0-9-\]\{1,32\}/],
      [{ "../x": { who: "reader" } }, /is not \[a-z0-9-\]\{1,32\}/],
      [{ near: { who: "everyone" } }, /who .*everyone.* is not one of reader, placement, palette, owner/],
      [{ near: {} }, /is not one of reader, placement, palette, owner/],
      [{ near: null }, /is not one of reader, placement, palette, owner/],
      [Object.fromEntries(Array.from({ length: MAX_DATA_NAMES + 1 }, (_, i) => [`d${i}`, { who: "reader" }])), new RegExp(`at most ${MAX_DATA_NAMES} names of data, not ${MAX_DATA_NAMES + 1}`)],
    ];
    for (const [data, why] of cases) {
      const got = found(data);
      expect(got.plugins, JSON.stringify(data)).toEqual([]);
      expect(got.refused[0]?.reason ?? "", JSON.stringify(data)).toMatch(why);
    }
    expect(found(Object.fromEntries(Array.from({ length: MAX_DATA_NAMES }, (_, i) => [`d${i}`, { who: "reader" }]))).refused).toEqual([]);
  });
});

describe("the bytes a plugin holds", () => {
  it("are kept by name, the newest in place of the last, within a count of bytes that replacing gives back", () => {
    const held = new HeldData(100);
    expect(held.read("terrain", "a")).toBeUndefined();
    expect(held.put("terrain", "a", Buffer.alloc(60, 1))).toBe(60);
    expect(held.put("terrain", "b", Buffer.alloc(40, 2))).toBe(40);
    expect(() => held.put("terrain", "c", Buffer.alloc(1))).toThrowError(/100 bytes/);
    let refusal: unknown;
    try {
      held.put("terrain", "c", Buffer.alloc(1));
    } catch (e) {
      refusal = e;
    }
    expect(refusal).toMatchObject({ code: "QUOTA_EXCEEDED" });
    // Replacing counts the new bytes in place of the old, not beside them.
    expect(held.put("terrain", "a", Buffer.alloc(10, 3))).toBe(10);
    expect(held.put("terrain", "c", Buffer.alloc(50, 4))).toBe(50);
    expect(held.read("terrain", "a")!.equals(Buffer.alloc(10, 3))).toBe(true);
    expect(held.total("terrain")).toBe(100);
    // A refused put leaves what was held.
    expect(() => held.put("terrain", "a", Buffer.alloc(11))).toThrowError();
    expect(held.read("terrain", "a")!.equals(Buffer.alloc(10, 3))).toBe(true);
    // Each plugin has its own count.
    expect(held.put("other", "a", Buffer.alloc(100))).toBe(100);
    expect(held.read("terrain", "b")!.equals(Buffer.alloc(40, 2))).toBe(true);
  });

  it("are all let go when the world closes", () => {
    const held = new HeldData(100);
    held.put("terrain", "a", Buffer.alloc(60));
    held.put("other", "a", Buffer.alloc(60));
    held.clear();
    expect(held.read("terrain", "a")).toBeUndefined();
    expect(held.total("terrain")).toBe(0);
    expect(held.put("terrain", "b", Buffer.alloc(100))).toBe(100);
  });

  it("have bounds that admit a grid of 513 by 513 points and say so of one of 1025 by 1025", () => {
    expect(MAX_DATA_BYTES).toBeGreaterThanOrEqual(513 * 513 * 3 * 4);
    expect(MAX_DATA_BYTES).toBeLessThan(1025 * 1025 * 3 * 4);
    expect(DEFAULT_PLUGIN_DATA_BYTES).toBeGreaterThanOrEqual(3 * (513 * 513 * 4 * 4));
  });
});

describe("data is read over HTTP", () => {
  it("as the exact bytes, as plain bytes, and never to be kept by a cache", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    expect(await make(s, { name: "near-shade", bytes: 16, fill: 7 })).toMatchObject({ status: 200, body: { held: { size: 16 } } });
    const res = await read(s, "near-shade");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-length")).toBe("16");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("etag")).toBeNull();
    expect((await bytesOf(res)).equals(Buffer.alloc(16, 7))).toBe(true);
  });

  it("carries the positions of a 513 by 513 grid end to end, every byte", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    const size = 513 * 513 * 3 * 4;
    const made = await make(s, { name: "near-positions", bytes: size, step: 0.25 });
    expect(made).toMatchObject({ status: 200, body: { held: { size } } });
    const began = performance.now();
    const res = await read(s, "near-positions");
    const got = await bytesOf(res);
    const readMs = performance.now() - began;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(size));
    expect(got.length).toBe(size);
    const want = new Float32Array(size / 4);
    for (let i = 0; i < want.length; i++) want[i] = i * 0.25;
    expect(got.equals(Buffer.from(want.buffer))).toBe(true);
    console.log(`MEASURED 513x513 positions (${size} bytes): the plugin's put took ${made.body.ms!.toFixed(1)} ms, the GET took ${readMs.toFixed(1)} ms`);
  }, 60_000);

  it("answers the newest bytes: a name written again is replaced, whatever its length, and the last write stands", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 32, fill: 1 });
    expect((await bytesOf(await read(s, "near-shade"))).equals(Buffer.alloc(32, 1))).toBe(true);
    await make(s, { name: "near-shade", bytes: 8, fill: 2 });
    expect((await bytesOf(await read(s, "near-shade"))).equals(Buffer.alloc(8, 2))).toBe(true);
    // Several written one after another, without waiting between: the one written last is the one read.
    const all = await Promise.all([3, 4, 5, 6, 7].map((fill) => make(s, { name: "near-shade", bytes: 64, fill })));
    expect(all.every((m) => m.status === 200)).toBe(true);
    for (let i = 0; i < 3; i++) await make(s, { name: "near-shade", bytes: 64, fill: 20 + i });
    expect((await bytesOf(await read(s, "near-shade"))).equals(Buffer.alloc(64, 22))).toBe(true);
    // Another name is not touched by it.
    await make(s, { name: "near-positions", bytes: 12, fill: 9 });
    expect((await bytesOf(await read(s, "near-shade"))).equals(Buffer.alloc(64, 22))).toBe(true);
    expect((await bytesOf(await read(s, "near-positions"))).equals(Buffer.alloc(12, 9))).toBe(true);
  });

  it("answers 404 for a name the manifest does not declare, one nothing was given under yet, and a plugin that is not there", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    for (const path of ["terrain/data/near-positions", "terrain/data/far", "terrain/data/..%2fmake", "nobody/data/near-positions", "terrain/data/Near-Positions"]) {
      const res = await fetch(`${s.server.url}/plugins/${path}`);
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { code: string }).code, path).toBe("NOT_FOUND");
    }
  });

  it("is read with GET and nothing else", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 4, fill: 1 });
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await fetch(`${s.server.url}/plugins/terrain/data/near-shade`, { method, body: "x" });
      expect(res.status, method).toBe(404);
    }
    expect((await bytesOf(await read(s, "near-shade"))).equals(Buffer.alloc(4, 1))).toBe(true);
  });

  it("answers a browser's question before a read with a pass: GET, and the authorization header", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { terrain: TERRAIN } });
    const res = await rawRequest(`${s.server.url}/plugins/terrain/data/near-shade`, { method: "OPTIONS", headers: { origin: "https://worlds.example", "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-methods"]).toBe("GET");
    expect(String(res.headers["access-control-allow-headers"])).toContain("authorization");
  });

  it("is let go when the world closes", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 4, fill: 1 });
    expect(s.server.plugins!.held("terrain", "near-shade")?.length).toBe(4);
    expect(s.server.plugins!.held("terrain", "far")).toBeUndefined();
    await s.server.close();
    expect(s.server.plugins!.held("terrain", "near-shade")).toBeUndefined();
  });

  it("writes nothing into the world's files", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    const before = readdirSync(s.dir, { recursive: true }).map(String).sort();
    await make(s, { name: "near-positions", bytes: 4096, fill: 5 });
    await read(s, "near-positions");
    expect(readdirSync(s.dir, { recursive: true }).map(String).sort()).toEqual(before);
  });
});

describe("what a plugin may give", () => {
  it("only under a name its manifest declares, and only bytes", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    expect(await make(s, { name: "far", bytes: 4 })).toMatchObject({ status: 500, body: { code: "FORBIDDEN" } });
    // Refused in the plugin's own process, as a mistake in its code, before anything is sent.
    expect(await make(s, { name: "near-shade", what: "four" })).toMatchObject({ status: 500, body: { code: null, message: "data is a byte array" } });
    expect(await make(s, { name: "near-shade", what: [1, 2, 3, 4] })).toMatchObject({ status: 500, body: { code: null, message: "data is a byte array" } });
    expect((await read(s, "near-shade")).status).toBe(404);
    // The plugin is still there after each refusal.
    expect(await make(s, { name: "near-shade", bytes: 4 })).toMatchObject({ status: 200 });
  });

  it("at most 8 MiB under one name: a grid of 1025 by 1025 points is refused, with the reason, and the plugin goes on", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    const big = await make(s, { name: "near-positions", bytes: 1025 * 1025 * 3 * 4 });
    expect(big).toMatchObject({ status: 500, body: { code: "INVALID_RECORD" } });
    expect(big.body.message).toMatch(new RegExp(`at most ${MAX_DATA_BYTES} bytes`));
    expect(await make(s, { name: "near-positions", bytes: MAX_DATA_BYTES + 1 })).toMatchObject({ status: 500, body: { code: "INVALID_RECORD" } });
    expect((await read(s, "near-positions")).status).toBe(404);
    expect(await make(s, { name: "near-positions", bytes: MAX_DATA_BYTES, fill: 3 })).toMatchObject({ status: 200, body: { held: { size: MAX_DATA_BYTES } } });
    expect((await bytesOf(await read(s, "near-positions"))).length).toBe(MAX_DATA_BYTES);
    expect(s.server.plugins!.state("terrain")).toBe("running");
  }, 60_000);

  it("within the total the world's settings give a plugin, which a replaced name gives back", async () => {
    const s = await serve(cleanup, { config: { plugins: { dataBytes: 1000 } }, plugins: { terrain: TERRAIN } });
    expect(await make(s, { name: "near-positions", bytes: 600, fill: 1 })).toMatchObject({ status: 200 });
    const over = await make(s, { name: "near-shade", bytes: 600, fill: 2 });
    expect(over).toMatchObject({ status: 500, body: { code: "QUOTA_EXCEEDED" } });
    expect(over.body.message).toMatch(/1000 bytes/);
    expect((await read(s, "near-shade")).status).toBe(404);
    // What was held is still held, and replacing it with less makes room.
    expect((await bytesOf(await read(s, "near-positions"))).equals(Buffer.alloc(600, 1))).toBe(true);
    expect(await make(s, { name: "near-positions", bytes: 300, fill: 3 })).toMatchObject({ status: 200 });
    expect(await make(s, { name: "near-shade", bytes: 600, fill: 2 })).toMatchObject({ status: 200 });
    expect(await make(s, { name: "near-positions", bytes: 401, fill: 4 })).toMatchObject({ status: 500, body: { code: "QUOTA_EXCEEDED" } });
    expect((await bytesOf(await read(s, "near-positions"))).equals(Buffer.alloc(300, 3))).toBe(true);
  });
});

describe("who may read", () => {
  it("reader data is read with no pass; a pass that does not verify is refused even there", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 4, fill: 1 });
    expect((await read(s, "near-shade")).status).toBe(200);
    const bad = await read(s, "near-shade", { authorization: "Bearer not.a.pass" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("content-type")).toMatch(/^application\/json/);
    expect(((await bad.json()) as { code: string }).code).toBe("UNAUTHENTICATED");
  });

  it("scoped data is refused with no pass as 401, without the scope as 403, and read by a holder", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { terrain: TERRAIN } });
    await make(s, { name: "builders", bytes: 4, fill: 1 });
    await make(s, { name: "owners", bytes: 4, fill: 2 });
    for (const name of ["builders", "owners"]) {
      const none = await read(s, name);
      expect(none.status, name).toBe(401);
      expect((await bytesOf(none)).includes(Buffer.alloc(4, name === "builders" ? 1 : 2)), name).toBe(false);
      const bob = await read(s, name, pass("bob"));
      expect(bob.status, name).toBe(403);
      expect(((await bob.json()) as { code: string }).code).toBe("FORBIDDEN");
      const alice = await read(s, name, pass("alice"));
      expect(alice.status, name).toBe(200);
      expect((await bytesOf(alice)).equals(Buffer.alloc(4, name === "builders" ? 1 : 2))).toBe(true);
    }
  });

  it("a refusal says the same whether or not anything is held, so it tells a stranger nothing", async () => {
    const s = await serve(cleanup, { config: owned(), plugins: { terrain: TERRAIN } });
    expect((await read(s, "owners")).status).toBe(401);
    expect((await read(s, "owners", pass("bob"))).status).toBe(403);
    expect((await read(s, "owners", pass("alice"))).status).toBe(404);
  });

  it("is refused from a page the world does not take requests from, as a request is", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 4, fill: 1 });
    const res = await rawRequest(`${s.server.url}/plugins/terrain/data/near-shade`, { headers: { origin: "https://elsewhere.example" } });
    expect(res.status).toBe(403);
    expect(res.text).not.toContain("\u0001\u0001\u0001\u0001");
  });

  it("is held to a rate for each reader, and says when to ask again", async () => {
    const s = await serve(cleanup, { plugins: { terrain: TERRAIN } });
    await make(s, { name: "near-shade", bytes: 4, fill: 1 });
    // Many at a time, so the rate has little time to give any back: a minute's worth is read, and the rest refused.
    const all: Response[] = [];
    for (let batch = 0; batch < (DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE + 60) / 20; batch++) all.push(...(await Promise.all(Array.from({ length: 20 }, () => read(s, "near-shade")))));
    const taken = all.filter((r) => r.status === 200).length;
    const refused = all.filter((r) => r.status === 429);
    expect(taken + refused.length).toBe(all.length);
    expect(taken).toBeGreaterThanOrEqual(DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE);
    expect(taken).toBeLessThan(DEFAULT_DATA_READS_PER_ASKER_PER_MINUTE + 30);
    expect(Number(refused[0]!.headers.get("retry-after"))).toBeGreaterThan(0);
    await Promise.all(all.map((r) => r.arrayBuffer()));
    // Reads are counted apart from requests: the plugin can still be asked.
    expect(await make(s, { name: "near-shade", bytes: 4, fill: 2 })).toMatchObject({ status: 200 });
  }, 60_000);
});
