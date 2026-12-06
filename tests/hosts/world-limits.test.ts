// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * One process serves every world in a directory, so one world must not be
 * able to harm the rest: a store that throws or never answers, an owner who
 * fills the disk or floods the door with writes. Each world here is built
 * through `serveWorlds`'s `open` seam, so a test controls exactly what breaks
 * in which world while the other is the real thing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorld, type OpenWorld } from "../../src/host-process/http.js";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";
import { tableRecord } from "../floor/fixture.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** A root with one directory per world; `config` is written as its worldos.config.json. */
function worldsRoot(worlds: Record<string, { config?: unknown }>): string {
  const root = mkdtempSync(join(tmpdir(), "worlds-limits-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [id, w] of Object.entries(worlds)) {
    mkdirSync(join(root, id, "assets"), { recursive: true });
    writeFileSync(join(root, id, "assets", "bench.glb"), "");
    if (w.config) writeFileSync(join(root, id, "worldos.config.json"), JSON.stringify(w.config));
  }
  return root;
}

async function serve(root: string, extra: Record<string, unknown> = {}): Promise<WorldsServer> {
  const server = await serveWorlds({ dir: root, store: "json", ...extra });
  cleanup.push(() => server.close());
  return server;
}

const put = (server: WorldsServer, world: string, id: string) =>
  fetch(`${server.url}/${world}/entities/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(tableRecord("assets/bench.glb")),
  });
const del = (server: WorldsServer, world: string, id: string) => fetch(`${server.url}/${world}/entities/${id}`, { method: "DELETE" });
const snapshot = (server: WorldsServer, world: string) => fetch(`${server.url}/${world}/entities`);

/** Opens `garden` through `breakGarden`, every other world for real. */
const openWith =
  (breakGarden: (w: OpenWorld) => OpenWorld) =>
  async (dir: string, opts: Parameters<typeof openWorld>[1]): Promise<OpenWorld> => {
    const w = await openWorld(dir, opts);
    return dir.endsWith("garden") ? breakGarden(w) : w;
  };

describe("one world's fault leaves the others serving", () => {
  it("world A's store throws on every call; world B answers its snapshot and takes a write throughout", async () => {
    const root = worldsRoot({ garden: {}, loft: {} });
    const server = await serve(root, {
      open: openWith((w) => ({
        ...w,
        wos: new Proxy(w.wos, { get: () => async () => { throw new Error("disk on fire"); } }),
      })),
    });
    expect((await snapshot(server, "garden")).status).toBe(500);
    expect((await put(server, "garden", "bench-1")).status).toBe(500);
    expect((await snapshot(server, "loft")).status).toBe(200);
    expect((await put(server, "loft", "bench-1")).status).toBe(200);
    expect(await (await snapshot(server, "loft")).json()).toMatchObject({ world_seq: 1 });
  });

  it("world A's store never answers; B's requests complete at once; A's time out with UNAVAILABLE, not a hang", async () => {
    const root = worldsRoot({ garden: {}, loft: {} });
    const server = await serve(root, {
      requestTimeoutMs: 300,
      open: openWith((w) => ({
        ...w,
        wos: new Proxy(w.wos, { get: () => () => new Promise(() => {}) }),
      })),
    });
    const started = Date.now();
    const hung = snapshot(server, "garden");
    const b = await snapshot(server, "loft");
    expect(b.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(250);
    const a = await hung;
    expect(a.status).toBe(503);
    expect(await a.json()).toMatchObject({ code: "UNAVAILABLE" });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("a request that answers after its timeout", () => {
  it("is answered once, UNAVAILABLE; its late answer is dropped, and the process keeps serving", async () => {
    const root = worldsRoot({ garden: {}, loft: {} });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanup.push(() => void process.off("unhandledRejection", onUnhandled));
    const server = await serve(root, {
      requestTimeoutMs: 150,
      open: openWith((w) => ({
        ...w,
        wos: new Proxy(w.wos, {
          get: (target, key) => {
            const real = (target as unknown as Record<string | symbol, unknown>)[key];
            return typeof real === "function"
              ? (...a: unknown[]) => new Promise((ok) => setTimeout(() => ok((real as (...x: unknown[]) => unknown).apply(target, a)), 400))
              : real;
          },
        }),
      })),
    });
    const late = await snapshot(server, "garden");
    expect(late.status).toBe(503);
    await new Promise((r) => setTimeout(r, 600));
    expect(unhandled).toEqual([]);
    expect((await snapshot(server, "loft")).status).toBe(200);
  });
});

describe("per-world limits", () => {
  it("a write that would take A past its store size is refused with QUOTA_EXCEEDED; A's reads, A's deletes and B's writes go on", async () => {
    const root = worldsRoot({ garden: { config: { limits: { storeBytes: 1500 } } }, loft: {} });
    const server = await serve(root);
    let refused: Response | undefined;
    for (let i = 0; i < 20 && !refused; i += 1) {
      const r = await put(server, "garden", `bench-${i}`);
      if (r.status !== 200) refused = r;
    }
    expect(refused?.status).toBe(507);
    expect(await refused!.json()).toMatchObject({ code: "QUOTA_EXCEEDED", detail: { limit: 1500 } });
    expect((await snapshot(server, "garden")).status).toBe(200);
    expect((await del(server, "garden", "bench-0")).status).toBe(200);
    expect((await put(server, "loft", "bench-1")).status).toBe(200);
  });

  it("a world already past a lowered limit refuses puts but takes deletes, so its owner can free room", async () => {
    const root = worldsRoot({ garden: {} });
    const before = await serveWorlds({ dir: root, store: "json" });
    expect((await put(before, "garden", "bench-1")).status).toBe(200);
    expect((await put(before, "garden", "bench-2")).status).toBe(200);
    await before.close();
    writeFileSync(join(root, "garden", "worldos.config.json"), JSON.stringify({ limits: { storeBytes: 10 } }));
    const server = await serve(root);
    expect((await put(server, "garden", "bench-3")).status).toBe(507);
    expect((await del(server, "garden", "bench-1")).status).toBe(200);
    expect(await (await snapshot(server, "garden")).json()).toMatchObject({ placements: [{ id: "bench-2" }] });
  });

  it("A over its write rate gets 429 with Retry-After; B at the same moment does not", async () => {
    const root = worldsRoot({ garden: { config: { limits: { writesPerMinute: 2 } } }, loft: {} });
    const server = await serve(root);
    expect((await put(server, "garden", "a")).status).toBe(200);
    expect((await put(server, "garden", "b")).status).toBe(200);
    const over = await put(server, "garden", "c");
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await over.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect((await put(server, "loft", "c")).status).toBe(200);
    expect((await snapshot(server, "garden")).status).toBe(200);
  });

  it("the operator's limit caps a world's own: a config cannot raise itself past the operator", async () => {
    const root = worldsRoot({ garden: { config: { limits: { writesPerMinute: 1000 } } } });
    const server = await serve(root, { limits: { writesPerMinute: 1 } });
    expect((await put(server, "garden", "a")).status).toBe(200);
    expect((await put(server, "garden", "b")).status).toBe(429);
  });

  it("the operator's limit applies to a world with no limits of its own", async () => {
    const root = worldsRoot({ garden: {} });
    const server = await serve(root, { limits: { writesPerMinute: 1 } });
    expect((await put(server, "garden", "a")).status).toBe(200);
    expect((await put(server, "garden", "b")).status).toBe(429);
  });
});
