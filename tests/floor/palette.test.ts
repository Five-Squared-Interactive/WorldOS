// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Floor probe steps 3-4: a bare `.glb` becomes a prefab.
 *
 * "No sidecar, no ceremony; nothing observes the drop, and nothing needs
 * to." The palette is a scan, not a registry, which is what makes the
 * zero-ceremony claim true rather than aspirational.
 */
import { afterEach, describe, expect, it } from "vitest";
import { bootFloor, makeWorldDir, removeWorldDir } from "./fixture.js";

let dirs: string[] = [];
const world = (files?: string[]) => {
  const d = makeWorldDir(files);
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) removeWorldDir(d);
  dirs = [];
});

describe("palette synthesis (#145 test 3)", () => {
  it("synthesizes one prefab per bare .glb, labelled from the filename stem", async () => {
    const { wos } = await bootFloor(world(["cafe-table.glb"]));
    const manifest = await wos.palette();
    expect(manifest.prefabs).toHaveLength(1);
    expect(manifest.prefabs[0]!.label).toBe("cafe-table");
  });

  it("gives the synthesized prefab EMPTY defaults", async () => {
    // Empty rather than absent: the resolver merges defaults, then
    // overrides, then the placement transform, and an absent layer would
    // make the merge's first step conditional for no reason.
    const { wos } = await bootFloor(world(["cafe-table.glb"]));
    const [prefab] = (await wos.palette()).prefabs;
    expect(prefab!.defaults).toEqual({});
  });

  it("requires no sidecar to exist", async () => {
    const dir = world(["cafe-table.glb"]);
    const { wos } = await bootFloor(dir);
    await expect(wos.palette()).resolves.toBeDefined();
  });
});

describe("the palette ignores what is not an asset (#145 test 4)", () => {
  it("contributes no prefab for a non-.glb file", async () => {
    const { wos } = await bootFloor(world(["cafe-table.glb", "notes.txt"]));
    const manifest = await wos.palette();
    expect(manifest.prefabs).toHaveLength(1);
    expect(manifest.prefabs.map((p) => p.label)).toEqual(["cafe-table"]);
  });

  it("yields an empty palette for a directory with no assets", async () => {
    const { wos } = await bootFloor(world());
    expect((await wos.palette()).prefabs).toEqual([]);
  });
});
