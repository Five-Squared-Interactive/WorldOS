// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A restricted world (`serveWorlds({ reader })`): a world whose directory
 * holds a `restricted` file is one the host in front of this store decides
 * who may see. The store answers it only to a request carrying the reader
 * credential that host holds, and to anyone else exactly as it answers a
 * world that is not here; its description leaves the vouching file, so its
 * id is not listed. Every other world is served as before.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";

const READER = "a-reader-credential-only-the-host-holds";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function serve(reader: string | null = READER): Promise<{ server: WorldsServer; root: string }> {
  const root = mkdtempSync(join(tmpdir(), "worlds-restricted-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const id of ["open", "secret"]) {
    mkdirSync(join(root, id, "assets"), { recursive: true });
    writeFileSync(join(root, id, "assets", "pond.glb"), "glTF");
    writeFileSync(join(root, id, "worldos.config.json"), JSON.stringify({ description: `https://worlds.example/w/${id}/placements.json` }));
  }
  writeFileSync(join(root, "secret", "restricted"), "");
  const server = await serveWorlds({ dir: root, store: "json", ...(reader ? { reader } : {}) });
  cleanup.push(() => server.close());
  return { server, root };
}

const asReader = { "x-store-reader": READER };

describe("a restricted world answers only the host that holds the reader credential", () => {
  it("to anyone else, its snapshot, palette, picture and files answer as a world that is not here", async () => {
    const { server } = await serve();
    for (const path of ["entities", "palette", "picture", "assets/pond.glb", ""]) {
      const res = await fetch(`${server.url}/secret/${path}`);
      expect(res.status, path).toBe(404);
      // The same answer, word for word but the name, as for a world that does not exist.
      const absent = await fetch(`${server.url}/nowhere/${path}`);
      expect(absent.status, path).toBe(404);
      expect((await res.text()).replace("secret", "nowhere"), path).toBe(await absent.text());
    }
    // A wrong credential is no credential.
    expect((await fetch(`${server.url}/secret/entities`, { headers: { "x-store-reader": "guess" } })).status).toBe(404);
  });

  it("to the host with the credential, it is served as any world is", async () => {
    const { server } = await serve();
    expect((await fetch(`${server.url}/secret/entities`, { headers: asReader })).status).toBe(200);
    const palette = (await (await fetch(`${server.url}/secret/palette`, { headers: asReader })).json()) as { prefabs: Array<{ ref: string }> };
    expect(palette.prefabs.map((p) => p.ref)).toEqual(["assets/pond.glb"]);
  });

  it("a world that is not restricted is served to everyone, as before", async () => {
    const { server } = await serve();
    expect((await fetch(`${server.url}/open/entities`)).status).toBe(200);
  });

  it("the vouching file leaves a restricted world out, so its id is not listed", async () => {
    const { server } = await serve();
    const vouched = (await (await fetch(`${server.url}/.well-known/placement-writes.json`)).json()) as { descriptions: string[] };
    expect(vouched.descriptions).toEqual(["https://worlds.example/w/open/placements.json"]);
  });

  it("with no reader credential configured, a restricted world answers nobody", async () => {
    const { server } = await serve(null);
    expect((await fetch(`${server.url}/secret/entities`)).status).toBe(404);
    expect((await fetch(`${server.url}/secret/entities`, { headers: asReader })).status).toBe(404);
    expect((await fetch(`${server.url}/open/entities`)).status).toBe(200);
  });

  it("a world becomes restricted, or stops being, by its file alone, with no restart", async () => {
    const { server, root } = await serve();
    expect((await fetch(`${server.url}/open/entities`)).status).toBe(200);
    writeFileSync(join(root, "open", "restricted"), "");
    expect((await fetch(`${server.url}/open/entities`)).status).toBe(404);
    rmSync(join(root, "open", "restricted"));
    expect((await fetch(`${server.url}/open/entities`)).status).toBe(200);
  });
});
