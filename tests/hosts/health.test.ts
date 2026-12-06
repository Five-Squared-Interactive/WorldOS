// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * What a container's health check and a stop ask of the process host,
 * in-process: `/healthz` answers whenever the process does, `/readyz`
 * only once the host is accepting, and `shutdown()` refuses new writes,
 * finishes the ones it admitted, and closes every open store.
 *
 * The same sequence under a real signal, with the built bin as a child
 * process, is shutdown.test.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openWorld, serveFloor, type FloorServer, type OpenWorld, type OpenWorldOptions } from "../../src/host-process/http.js";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";
import { createProcessHost } from "../../src/host-process/index.js";
import { tableRecord } from "../floor/fixture.js";
import { DIST, buildFresh } from "../support/built.js";

const RUNNER = join(DIST, "host-process", "plugins", "runner.js");

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

function worldDir(files: string[] = ["bench.glb"]): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-health-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const f of files) writeFileSync(join(dir, "assets", f), "");
  return dir;
}

/** A promise and the function that settles it. */
function gate<T = void>(): { promise: Promise<T>; open: (v: T) => void } {
  let open!: (v: T) => void;
  const promise = new Promise<T>((r) => (open = r));
  return { promise, open };
}

const put = (base: string, id: string) =>
  fetch(`${base}/entities/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(tableRecord("assets/bench.glb")) });

/** An opener whose world's writes wait for `held` before reaching the core. */
function holdingWrites(held: Promise<void>, onWrite: () => void) {
  return async (dir: string, o: OpenWorldOptions): Promise<OpenWorld> => {
    const w = await openWorld(dir, o);
    const submit = w.wos.submit.bind(w.wos);
    w.wos.submit = async (op) => {
      onWrite();
      await held;
      return submit(op);
    };
    return w;
  };
}

describe("one world: /healthz and /readyz", () => {
  it("/healthz answers 200 while the store is still opening; /readyz is 503 until it has opened, then 200", async () => {
    const dir = worldDir();
    const opening = gate();
    const listening = gate<string>();
    const started = serveFloor({
      dir,
      store: "json",
      open: async (d, o) => {
        await opening.promise;
        return openWorld(d, o);
      },
      onListening: (url) => listening.open(url),
    });
    const url = await listening.promise;

    const alive = await fetch(`${url}/healthz`);
    expect(alive.status).toBe(200);
    expect(await alive.json()).toEqual({ status: "alive" });
    const early = await fetch(`${url}/readyz`);
    expect(early.status).toBe(503);
    expect(await early.json()).toMatchObject({ status: "not ready", reason: expect.stringMatching(/opening/) });
    // A world route is not served from a store that is not there yet.
    expect((await fetch(`${url}/entities`)).status).toBe(503);

    opening.open();
    const server = await started;
    cleanup.push(() => server.close());
    const ready = await fetch(`${url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
  });

  describe("with plugins", () => {
    beforeAll(() => buildFresh(), 120_000);

    it("with a plugin that has not started, /readyz is 503 and names it", async () => {
      const dir = worldDir();
      const folder = join(dir, "plugins", "slow");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "main.mjs"), "export async function start() { await new Promise((r) => setTimeout(r, 2500)); }\n");
      writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "slow", version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
      const server: FloorServer = await serveFloor({ dir, store: "json", pluginRunner: RUNNER, pluginLog: () => {} });
      cleanup.push(() => server.close());

      const early = await fetch(`${server.url}/readyz`);
      expect(early.status).toBe(503);
      expect((await early.json()) as { reason: string }).toMatchObject({ reason: expect.stringMatching(/plugin slow is starting/) });

      await server.plugins!.waitFor("slow", "running", 15_000);
      expect((await fetch(`${server.url}/readyz`)).status).toBe(200);
    });
  });
});

describe("one world: shutdown", () => {
  it("refuses new writes with 503, finishes the write it admitted, then closes the store", async () => {
    const dir = worldDir();
    const held = gate();
    const reached = gate();
    const server = await serveFloor({ dir, store: "json", open: holdingWrites(held.promise, () => reached.open()) });
    cleanup.push(() => server.close());

    const admitted = put(server.url, "admitted");
    await reached.promise;
    const stopping = server.shutdown();

    const refused = await put(server.url, "refused");
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: "UNAVAILABLE" });
    expect((await fetch(`${server.url}/readyz`)).status).toBe(503);
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);

    held.open();
    expect((await admitted).status).toBe(200);
    await stopping;

    const reopened = await createProcessHost({ dir, store: "json" });
    cleanup.push(() => reopened.close());
    expect((await reopened.store.placements()).map((p) => p.id)).toEqual(["admitted"]);
  });
});

describe("every world in a directory: /healthz and /readyz", () => {
  function root(worlds: string[]): string {
    const r = mkdtempSync(join(tmpdir(), "wos-health-root-"));
    cleanup.push(() => rmSync(r, { recursive: true, force: true }));
    for (const id of worlds) {
      mkdirSync(join(r, id, "assets"), { recursive: true });
      writeFileSync(join(r, id, "assets", "bench.glb"), "");
    }
    return r;
  }

  it("is ready with no world opened yet, and answers /healthz", async () => {
    const server = await serveWorlds({ dir: root(["garden"]), store: "json" });
    cleanup.push(() => server.close());
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
    const ready = await fetch(`${server.url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
  });

  it("is not ready when the root cannot be read", async () => {
    const dir = root([]);
    const server = await serveWorlds({ dir, store: "json" });
    cleanup.push(() => server.close());
    rmSync(dir, { recursive: true, force: true });
    const r = await fetch(`${server.url}/readyz`);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ reason: expect.stringMatching(/root/) });
    expect((await fetch(`${server.url}/healthz`)).status).toBe(200);
  });

  it("is not ready while a world is stuck opening, and names it; a world opening briefly does not count", async () => {
    const opening = gate();
    const server: WorldsServer = await serveWorlds({
      dir: root(["garden", "loft"]),
      store: "json",
      requestTimeoutMs: 300,
      open: async (d, o) => {
        if (d.endsWith("loft")) await opening.promise;
        return openWorld(d, o);
      },
    });
    cleanup.push(async () => {
      opening.open();
      await server.close();
    });
    void fetch(`${server.url}/loft/entities`).catch(() => {});
    expect((await fetch(`${server.url}/garden/entities`)).status).toBe(200);
    expect((await fetch(`${server.url}/readyz`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 450));
    const stuck = await fetch(`${server.url}/readyz`);
    expect(stuck.status).toBe(503);
    expect(await stuck.json()).toMatchObject({ reason: expect.stringMatching(/loft/) });
    opening.open();
    await new Promise((r) => setTimeout(r, 50));
    expect((await fetch(`${server.url}/readyz`)).status).toBe(200);
  });

  it("never serves a world named healthz or readyz: those names are the health checks'", async () => {
    const server = await serveWorlds({ dir: root(["healthz", "readyz", "garden"]), store: "json" });
    cleanup.push(() => server.close());
    expect(await (await fetch(`${server.url}/healthz`)).json()).toEqual({ status: "alive" });
    expect(await (await fetch(`${server.url}/readyz`)).json()).toEqual({ status: "ready" });
    expect((await fetch(`${server.url}/healthz/entities`)).status).toBe(404);
    expect((await fetch(`${server.url}/readyz/entities`)).status).toBe(404);
    expect(server.worlds()).toEqual([]);
  });

  it("shutdown refuses new writes, opens no new world, finishes what it admitted and closes every open store", async () => {
    const dir = root(["garden", "loft"]);
    const held = gate();
    const reached = gate();
    const server = await serveWorlds({ dir, store: "json", open: holdingWrites(held.promise, () => reached.open()) });
    cleanup.push(() => server.close());

    const admitted = put(`${server.url}/garden`, "admitted");
    await reached.promise;
    const stopping = server.shutdown();

    expect((await put(`${server.url}/garden`, "refused")).status).toBe(503);
    expect((await fetch(`${server.url}/loft/entities`)).status).toBe(503);
    expect(server.worlds()).toEqual(["garden"]);
    expect((await fetch(`${server.url}/readyz`)).status).toBe(503);

    held.open();
    expect((await admitted).status).toBe(200);
    await stopping;

    const reopened = await createProcessHost({ dir: join(dir, "garden"), store: "json" });
    cleanup.push(() => reopened.close());
    expect((await reopened.store.placements()).map((p) => p.id)).toEqual(["admitted"]);
  });
});
