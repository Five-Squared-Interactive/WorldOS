// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A store vouches for a description together with the world documents it
 * is for (client-hints profile, The placements description; planet
 * profile, Signing in to write).
 *
 * A description is a public file, and any world can name it. A vouching
 * file that listed only descriptions let a world that named another
 * world's description have the visitor's pass for this store used in its
 * own name. So the file also lists, for each description, the documents
 * the world's operator names in `worldos.config.json` (`documents`), and a
 * shell uses a pass only for one of those.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { serveWorlds } from "../../src/host-process/worlds.js";
import { makeWorldDir, removeWorldDir } from "./fixture.js";

const DESC = "https://worlds.example/w/garden/placements.json";
const DOC = "https://worlds.example/w/garden/index.veml";
const PLANET = "https://planet.example/planet.json";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

async function serve(config: object): Promise<FloorServer> {
  const dir = makeWorldDir(["bench.glb"]);
  cleanup.push(() => removeWorldDir(dir));
  writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const server = await serveFloor({ dir, store: "json" });
  cleanup.push(() => server.close());
  return server;
}
const read = async (url: string) => (await (await fetch(url)).json()) as unknown;

describe("the vouching files list the documents a description is for", () => {
  it("placement-writes: the description, and the documents the operator names for it", async () => {
    const s = await serve({ description: DESC, documents: [DOC, "https://mirror.example"] });
    expect(await read(`${s.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [DESC], documents: { [DESC]: [DOC, "https://mirror.example"] }, plugins: {} });
  });

  it("planet-writes: each planet description, with the same documents", async () => {
    const s = await serve({ planets: [PLANET, "https://planet.example/moon.json"], documents: [DOC] });
    expect(await read(`${s.url}/.well-known/planet-writes.json`)).toEqual({
      descriptions: [PLANET, "https://planet.example/moon.json"],
      documents: { [PLANET]: [DOC], "https://planet.example/moon.json": [DOC] },
    });
  });

  it("keeps only absolute http(s) addresses", async () => {
    const s = await serve({ description: DESC, documents: [DOC, "*", "", 7, "worlds.example", "javascript:alert(1)", null] });
    expect(await read(`${s.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [DESC], documents: { [DESC]: [DOC] }, plugins: {} });
  });

  it("keeps only entries written as a browser writes an address, and tells the operator which it dropped", async () => {
    // A shell compares an entry as written. One that only means an address after being tidied (dot segments, a
    // default port, upper case, a name and password, a fragment) would be read differently by different readers.
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => void warned.push(String(line)));
    // A fragment with nothing in it reads as no fragment once parsed, yet a shell refuses any entry with a `#`
    // in it: kept here, it would be vouched for and never matched, and the operator would not be told.
    const EMPTY_FRAGMENT = ["https://worlds.example/a.veml#", "https://mirror.example/#", "https://mirror.example#"];
    const odd = ["https://worlds.example/w/../x.veml", "https://worlds.example/%2e%2e/x.veml", "https://Worlds.Example/a.veml", "https://user:pw@worlds.example/a.veml", "https://worlds.example:443/a.veml", "https://worlds.example/a.veml#spawn", "https://worlds.example/w/..", ...EMPTY_FRAGMENT];
    const s = await serve({ description: DESC, documents: [DOC, ...odd, "https://mirror.example", "https://mirror.example/"] });
    expect(await read(`${s.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [DESC], documents: { [DESC]: [DOC, "https://mirror.example", "https://mirror.example/"] }, plugins: {} });
    const said = warned.filter((w) => w.includes("ignored"));
    expect(said).toHaveLength(1);
    for (const entry of odd) expect(said[0], entry).toContain(entry);
  });

  it("a world that names no documents vouches for none, and its operator is told at start", async () => {
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => void warned.push(String(line)));
    const s = await serve({ description: DESC, planets: [PLANET] });
    expect(await read(`${s.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [DESC], documents: { [DESC]: [] }, plugins: {} });
    expect(await read(`${s.url}/.well-known/planet-writes.json`)).toEqual({ descriptions: [PLANET], documents: { [PLANET]: [] } });
    const said = warned.filter((w) => w.includes("documents"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/names no documents/);
    expect(said[0]).toContain("worldos.config.json");
  });

  it("a world with neither a description nor a planet is told nothing", async () => {
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => void warned.push(String(line)));
    const s = await serve({});
    expect(await read(`${s.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [], documents: {}, plugins: {} });
    expect(warned.filter((w) => w.includes("documents"))).toEqual([]);
  });

  it("on a host of many worlds, each description has its own documents, and a restricted world is left out", async () => {
    const root = mkdtempSync(join(tmpdir(), "wos-vouch-many-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    for (const id of ["a", "b", "secret"]) {
      mkdirSync(join(root, id, "assets"), { recursive: true });
      writeFileSync(join(root, id, "worldos.config.json"), JSON.stringify({ description: `https://worlds.example/${id}/placements.json`, documents: [`https://worlds.example/${id}/index.veml`] }));
    }
    writeFileSync(join(root, "secret", "restricted"), "");
    const server = await serveWorlds({ dir: root, store: "json" });
    cleanup.push(() => server.close());
    expect(await read(`${server.url}/.well-known/placement-writes.json`)).toEqual({
      descriptions: ["https://worlds.example/a/placements.json", "https://worlds.example/b/placements.json"],
      documents: {
        "https://worlds.example/a/placements.json": ["https://worlds.example/a/index.veml"],
        "https://worlds.example/b/placements.json": ["https://worlds.example/b/index.veml"],
      },
      plugins: {},
    });
  });

  it("on a host of many worlds, a second world that names a description already taken is refused it, and said so", async () => {
    const root = mkdtempSync(join(tmpdir(), "wos-vouch-dup-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const shared = "https://worlds.example/a/placements.json";
    for (const [id, doc] of [["a", "https://worlds.example/a/index.veml"], ["b", "https://borrower.example/b/index.veml"]] as const) {
      mkdirSync(join(root, id, "assets"), { recursive: true });
      writeFileSync(join(root, id, "worldos.config.json"), JSON.stringify({ description: shared, documents: [doc] }));
    }
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void errors.push(String(line)));
    const server = await serveWorlds({ dir: root, store: "json" });
    cleanup.push(() => server.close());
    // The first folder by name keeps it; the second does not add its own documents to another world's description.
    expect(await read(`${server.url}/.well-known/placement-writes.json`)).toEqual({ descriptions: [shared], documents: { [shared]: ["https://worlds.example/a/index.veml"] }, plugins: {} });
    await read(`${server.url}/.well-known/placement-writes.json`);
    const said = errors.filter((e) => e.includes(shared));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/world b names .* already world a's: b is not vouched for/);
  });
});
