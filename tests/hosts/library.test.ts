// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * A shared library: one folder of items every world offers beside its own
 * palette (`serveWorlds({ library })`). Its `library.json` lists each item
 * with its name, picture and styles (client-hints profile, `styles`);
 * every world's palette lists them after its own items, and
 * `/<id>/library/<file>` is served from the one folder. Nothing writes
 * there: the library is read-only to every world.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const temp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const BENCH = {
  ref: "library/bench.mid.glb",
  label: "Bench",
  thumbnail: "library/bench.png",
  styles: { basic: "library/bench.basic.glb", mid: "library/bench.mid.glb", ultra: "library/bench.ultra.glb" },
  credit: "Five Squared Interactive",
};

async function serve(withLibrary = true): Promise<WorldsServer> {
  const root = temp("worlds-");
  for (const [id, files] of Object.entries({ garden: ["pond.glb"], loft: [] as string[] })) {
    mkdirSync(join(root, id, "assets"), { recursive: true });
    for (const f of files) writeFileSync(join(root, id, "assets", f), "");
  }
  const library = temp("library-");
  // Keys that are not style names, and values outside the library, are left out.
  const served = { ...BENCH, styles: { ...BENCH.styles, "Not A Name": "library/x.glb", far: "elsewhere/x.glb", count: 7 } };
  writeFileSync(join(library, "library.json"), JSON.stringify({ items: [served] }));
  writeFileSync(join(library, "bench.mid.glb"), "glTF-mid");
  writeFileSync(join(library, "bench.png"), "png");
  const server = await serveWorlds({ dir: root, store: "json", ...(withLibrary ? { library } : {}) });
  cleanup.push(() => server.close());
  return server;
}

describe("a shared library every world offers", () => {
  it("every world's palette lists the library's items after its own, with names, pictures and styles", async () => {
    const server = await serve();
    const garden = (await (await fetch(`${server.url}/garden/palette`)).json()) as { prefabs: Array<Record<string, unknown>> };
    expect(garden.prefabs.map((p) => p.ref)).toEqual(["assets/pond.glb", "library/bench.mid.glb"]);
    expect(garden.prefabs[1]).toMatchObject({ label: "Bench", thumbnail: "library/bench.png" });
    expect(garden.prefabs[1]!.styles).toEqual(BENCH.styles);
    const loft = (await (await fetch(`${server.url}/loft/palette`)).json()) as { prefabs: Array<Record<string, unknown>> };
    expect(loft.prefabs.map((p) => p.ref)).toEqual(["library/bench.mid.glb"]);
  });

  it("serves the library's files under every world, from the one folder; nothing outside it", async () => {
    const server = await serve();
    for (const world of ["garden", "loft"]) {
      const res = await fetch(`${server.url}/${world}/library/bench.mid.glb`);
      expect(res.status, world).toBe(200);
      expect(await res.text()).toBe("glTF-mid");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
    expect((await fetch(`${server.url}/garden/library/missing.glb`)).status).toBe(404);
    expect((await fetch(`${server.url}/garden/library/..%2F..%2Fgarden%2Fassets%2Fpond.glb`)).status).toBe(404);
  });

  it("is read-only: a write to it is refused, and nothing changes", async () => {
    const server = await serve();
    for (const method of ["PUT", "DELETE"]) {
      const res = await fetch(`${server.url}/garden/library/bench.mid.glb`, { method, body: method === "PUT" ? "x" : undefined });
      expect(res.status, method).toBeGreaterThanOrEqual(400);
    }
    expect(await (await fetch(`${server.url}/garden/library/bench.mid.glb`)).text()).toBe("glTF-mid");
  });

  it("without a library, a world's palette is its own alone, and /library/ is not found", async () => {
    const server = await serve(false);
    const garden = (await (await fetch(`${server.url}/garden/palette`)).json()) as { prefabs: Array<Record<string, unknown>> };
    expect(garden.prefabs.map((p) => p.ref)).toEqual(["assets/pond.glb"]);
    expect((await fetch(`${server.url}/garden/library/bench.mid.glb`)).status).toBe(404);
  });
});
