// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * One process serves every world in a directory: `serveWorlds`
 * routes `/<id>/...` to `<dir>/<id>/`, each world with its own store,
 * palette and sequence. Creating a world is creating a directory. The
 * single-world `serveFloor` is unchanged (the core suite and the floor
 * tests say so); this file is only about the routing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";
import { tableRecord } from "../floor/fixture.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** A root with one directory per world, each with the bare assets given. */
function worldsRoot(worlds: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), "worlds-root-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const [id, files] of Object.entries(worlds)) {
    mkdirSync(join(root, id, "assets"), { recursive: true });
    for (const f of files) writeFileSync(join(root, id, "assets", f), "");
  }
  return root;
}

async function serve(worlds: Record<string, string[]>): Promise<WorldsServer> {
  const root = worldsRoot(worlds);
  const server = await serveWorlds({ dir: root, store: "json" });
  cleanup.push(() => server.close());
  return server;
}

const put = (server: WorldsServer, world: string, id: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.url}/${world}/entities/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("one process, every world in a directory", () => {
  it("serves two worlds at /<id>/entities, each with its own sequence and palette", async () => {
    const server = await serve({ garden: ["bench.glb"], loft: ["sofa.glb", "lamp.glb"] });
    expect(await (await fetch(`${server.url}/garden/entities`)).json()).toMatchObject({ world_seq: 0, placements: [] });
    expect(await (await fetch(`${server.url}/loft/entities`)).json()).toMatchObject({ world_seq: 0, placements: [] });
    expect(await (await fetch(`${server.url}/garden/palette`)).json()).toMatchObject({ prefabs: [{ label: "bench" }] });
    const loft = (await (await fetch(`${server.url}/loft/palette`)).json()) as { prefabs: { label: string }[] };
    expect(loft.prefabs.map((p) => p.label).sort()).toEqual(["lamp", "sofa"]);
  });

  it("a write to one world does not appear in the other", async () => {
    const server = await serve({ garden: ["bench.glb"], loft: ["sofa.glb"] });
    const ack = await put(server, "garden", "bench-1", tableRecord("assets/bench.glb"));
    expect(ack.status).toBe(200);
    expect(await ack.json()).toEqual({ seq: 1, wid: expect.any(String), precondition: null });
    expect(await (await fetch(`${server.url}/garden/entities`)).json()).toMatchObject({ world_seq: 1, placements: [{ id: "bench-1" }] });
    expect(await (await fetch(`${server.url}/loft/entities`)).json()).toMatchObject({ world_seq: 0, placements: [] });
  });

  it("an unknown world is 404, and so is a path with no world", async () => {
    const server = await serve({ garden: [] });
    expect((await fetch(`${server.url}/attic/entities`)).status).toBe(404);
    expect((await fetch(`${server.url}/entities`)).status).toBe(404);
  });

  it("tells a page on another origin that a world is not here, rather than leaving it a blocked request", async () => {
    const server = await serve({ garden: [] });
    const pre = await fetch(`${server.url}/attic/acl`, { method: "OPTIONS", headers: { origin: "https://pages.example", "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/authorization/);
    const got = await fetch(`${server.url}/attic/acl`, { headers: { origin: "https://pages.example" } });
    expect(got.status).toBe(404);
    expect(got.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("a world id is a directory name, never a path: a world beside the root is not reachable by climbing", async () => {
    const parent = mkdtempSync(join(tmpdir(), "worlds-parent-"));
    cleanup.push(() => rmSync(parent, { recursive: true, force: true }));
    mkdirSync(join(parent, "root", "garden", "assets"), { recursive: true });
    mkdirSync(join(parent, "outside", "assets"), { recursive: true });
    const server = await serveWorlds({ dir: join(parent, "root"), store: "json" });
    cleanup.push(() => server.close());
    expect((await fetch(`${server.url}/garden/entities`)).status).toBe(200);
    expect((await fetch(`${server.url}/..%2Foutside/entities`)).status).toBe(404);
    expect((await fetch(`${server.url}/%2E%2E%2Foutside/entities`)).status).toBe(404);
  });

  it("a world directory created after the server started is served without a restart", async () => {
    const root = worldsRoot({ garden: [] });
    const server = await serveWorlds({ dir: root, store: "json" });
    cleanup.push(() => server.close());
    expect((await fetch(`${server.url}/loft/entities`)).status).toBe(404);
    mkdirSync(join(root, "loft", "assets"), { recursive: true });
    expect((await fetch(`${server.url}/loft/entities`)).status).toBe(200);
  });

  it("serves a palette's files from the world's assets, and nothing outside them; writing one needs the palette scope", async () => {
    const root = worldsRoot({ garden: ["bench.glb"] });
    writeFileSync(join(root, "garden", "assets", "bench.glb"), "glb-bytes");
    writeFileSync(join(root, "garden", "worldos.config.json"), "{}");
    const server = await serveWorlds({ dir: root, store: "json" });
    cleanup.push(() => server.close());
    const res = await fetch(`${server.url}/garden/assets/bench.glb`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("model/gltf-binary");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("glb-bytes");
    expect((await fetch(`${server.url}/garden/assets/nope.glb`)).status).toBe(404);
    expect((await fetch(`${server.url}/garden/assets/..%2Fworldos.config.json`)).status).toBe(404);
    // The open Floor's principal holds placement, not palette.
    expect((await fetch(`${server.url}/garden/assets/bench.glb`, { method: "PUT", body: "glTFx" })).status).toBe(403);
    expect((await fetch(`${server.url}/garden/assets/..%2Fworldos.config.json`, { method: "PUT", body: "x" })).status).toBe(404);
    expect(await (await fetch(`${server.url}/garden/assets/bench.glb`)).text()).toBe("glb-bytes");
  });

  it("names every world's placements description in one vouching file at the root", async () => {
    const root = worldsRoot({ garden: [], loft: [] });
    writeFileSync(join(root, "garden", "worldos.config.json"), JSON.stringify({ description: "https://worlds.example/w/garden/placements.json" }));
    const server = await serveWorlds({ dir: root, store: "json" });
    cleanup.push(() => server.close());
    const res = await fetch(`${server.url}/.well-known/placement-writes.json`);
    expect(res.status).toBe(200);
    // This world names no documents and no plugins address, so the description is listed for none of either.
    expect(await res.json()).toEqual({ descriptions: ["https://worlds.example/w/garden/placements.json"], documents: { "https://worlds.example/w/garden/placements.json": [] }, plugins: {} });
  });
});
