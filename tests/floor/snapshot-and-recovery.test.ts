// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Floor probe steps 5, 11-13: read, resolve, reload, restart.
 *
 * The claim the whole probe exists to make: persisted truth, no sync
 * required. A visitor reloads and the table is where it was left.
 */
import { afterEach, describe, expect, it } from "vitest";
import { bootFloor, makeWorldDir, place, removeWorldDir, tableRecord } from "./fixture.js";
import { resolveEntities } from "../../src/resolve.js";

let dirs: string[] = [];
const world = (files: string[] = ["cafe-table.glb"]) => {
  const d = makeWorldDir(files);
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) removeWorldDir(d);
  dirs = [];
});

describe("the empty snapshot (#145 test 5)", () => {
  it("is world_seq 0 with no placements, in one payload", async () => {
    const { wos } = await bootFloor(world());
    const snap = await wos.snapshot();
    expect(snap.world_seq).toBe(0);
    expect(snap.placements).toEqual([]);
  });
});

describe("the snapshot is a function of state, not of insertion order", () => {
  it("orders placements deterministically", async () => {
    // Two readers must be able to compare snapshots, and a shell that
    // re-fetches must not see a reshuffled world. Untested until review
    // mutated the ordering away and all 78 stayed green.
    const dir = world();
    const { wos } = await bootFloor(dir);
    for (const id of ["c", "a", "b"]) await wos.submit(place(id, tableRecord()));
    expect((await wos.snapshot()).placements.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});

describe("overrides survive the write (#145 test 15)", () => {
  it("persists a placement's overrides through the snapshot", async () => {
    // The MIDDLE layer of the three-layer merge, and it was untested:
    // dropping overrides on the floor of the pipeline passed every test
    // in this suite. Silent data loss, invisible to a shell that sent
    // them and got an ack.
    const { wos } = await bootFloor(world());
    await wos.submit(
      place("table-1", { ...tableRecord(), overrides: { colour: "oak", locked: true } }),
    );
    const snap = await wos.snapshot();
    expect(snap.placements[0]!.overrides).toEqual({ colour: "oak", locked: true });
  });

  it("carries overrides into the resolved entity", async () => {
    const { wos } = await bootFloor(world());
    await wos.submit(place("table-1", { ...tableRecord(), overrides: { colour: "oak" } }));
    const [entity] = await resolveEntities(await wos.snapshot(), { prefabs: async () => (await wos.palette()).prefabs });
    expect(entity!.properties).toMatchObject({ colour: "oak" });
  });

  it("defaults to an empty object when a placement sends none", async () => {
    const { wos } = await bootFloor(world());
    await wos.submit(place("table-1", tableRecord()));
    expect((await wos.snapshot()).placements[0]!.overrides).toEqual({});
  });
});

describe("resolve (#145 test 15)", () => {
  it("merges defaults, then overrides, then the placement transform", async () => {
    const { wos } = await bootFloor(world());
    const transform = {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    };
    await wos.submit(place("table-1", { prefab_ref: "cafe-table", transform }));
    const [entity] = await resolveEntities(await wos.snapshot(), { prefabs: async () => (await wos.palette()).prefabs });
    expect(entity!.transform).toEqual(transform);
    expect(entity!.prefab_ref).toBe("cafe-table");
  });

  it("fetches a prefab ONCE across two placements of it", async () => {
    // Named in the walkthrough as "fetched once, cached, merged". At the
    // Floor this is one directory read rather than a network hop, so the
    // assertion is about the resolver's shape rather than about latency —
    // and the shape is what `$prefab` chains rely on.
    const dir = world();
    const { wos, host } = await bootFloor(dir);
    await wos.submit(place("table-1", tableRecord()));
    await wos.submit(place("table-2", tableRecord()));
    host.resetPrefabFetchCount();
    await resolveEntities(await wos.snapshot(), { prefabs: async () => (await wos.palette()).prefabs });
    expect(host.prefabFetchCount()).toBe(1);
  });
});

describe("reload (#145 test 16)", () => {
  it("returns the placement at world_seq 1 with its transform intact", async () => {
    const { wos } = await bootFloor(world());
    const transform = {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    };
    await wos.submit(place("table-1", { prefab_ref: "cafe-table", transform }));

    const snap = await wos.snapshot();
    expect(snap.world_seq).toBe(1);
    expect(snap.placements).toHaveLength(1);
    expect(snap.placements[0]!.id).toBe("table-1");
    expect(snap.placements[0]!.transform).toEqual(transform);
  });
});

describe("kill mid-session (#145 test 17)", () => {
  it("reopens to the identical snapshot after a committed write", async () => {
    // The Floor-level case of the recovery invariant. The full
    // kill-mid-transaction fixture is store/recovery's; what is asserted
    // here is that a committed write survives a restart, which is the
    // whole of "persisted truth, no sync required".
    const dir = world();
    const first = await bootFloor(dir);
    await first.wos.submit(place("table-1", tableRecord()));
    const before = await first.wos.snapshot();
    await first.host.close();

    const second = await bootFloor(dir);
    expect(await second.wos.snapshot()).toEqual(before);
  });

  it("survives a restart with no clean close", async () => {
    const dir = world();
    const first = await bootFloor(dir);
    await first.wos.submit(place("table-1", tableRecord()));
    const before = await first.wos.snapshot();
    // No close(): the operator killed it. The Floor's store is a JSON
    // file written temp-fsync-rename, not a WAL — so reopening lands on
    // the last committed state because the rename was atomic, never
    // mid-write. Leases (there were none) would have lapsed harmlessly.
    const second = await bootFloor(dir);
    expect(await second.wos.snapshot()).toEqual(before);
  });
});
