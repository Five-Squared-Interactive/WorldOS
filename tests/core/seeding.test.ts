// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `defaults.transform` seeds a NEW placement.
 *
 * §3.3 states the rule and its expiry in one breath: the default
 * "seeds a NEW placement's transform at placement time; on every later
 * resolve the placement's own transform wins last."
 *
 * Those are two rules wearing one sentence, and the second is the one
 * that is easy to lose: if the default were re-applied on resolve, moving
 * a prefab would silently move every placement of it that had never been
 * dragged — an author editing a prefab would reposition other people's
 * work without touching it.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import type { PrefabDoc } from "../../src/types.js";
import { resolveEntities } from "../../src/resolve.js";

const IDENTITY = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};
const SEEDED = { ...IDENTITY, position: { x: 5, y: 0, z: 5 } };

const seededPrefab: PrefabDoc = {
  ref: "cafe-table",
  asset: "assets/cafe-table.glb",
  label: "cafe-table",
  defaults: { transform: SEEDED },
  bindings: [],
};

const submit = (id: string, body: unknown) => ({
  principal: "open-world",
  attachment: "test",
  op: "put" as const,
  path: `entities/${id}`,
  body,
});

describe("a new placement is seeded from the prefab (#153 test 6)", () => {
  it("stores the prefab's default transform when the write supplies none", async () => {
    const host = createMemoryHost({ prefabs: [seededPrefab] });
    const wos = createWorldOS(host);
    await wos.submit(submit("table-1", { prefab_ref: "cafe-table" }));
    expect((await host.store.placement("table-1"))?.transform).toEqual(SEEDED);
  });

  it("does not override a transform the write DID supply", async () => {
    const host = createMemoryHost({ prefabs: [seededPrefab] });
    const wos = createWorldOS(host);
    await wos.submit(submit("table-1", { prefab_ref: "cafe-table", transform: IDENTITY }));
    expect((await host.store.placement("table-1"))?.transform).toEqual(IDENTITY);
  });

  it("still refuses a write with no transform and no default to seed from", async () => {
    // The Floor's rule survives: a placement with no pose is not a
    // placement, and defaulting one to the origin would put an object
    // somewhere the author never asked for rather than telling them the
    // write was incomplete.
    const host = createMemoryHost({ prefabs: [{ ...seededPrefab, defaults: {} }] });
    const wos = createWorldOS(host);
    await expect(
      wos.submit(submit("table-1", { prefab_ref: "cafe-table" })),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" });
  });
});

describe("seeding is placement-time ONLY (#153 test 7)", () => {
  it("does not move an existing placement when the prefab default changes", async () => {
    const prefabs = [structuredClone(seededPrefab)];
    const host = createMemoryHost({ prefabs });
    const wos = createWorldOS(host);
    await wos.submit(submit("table-1", { prefab_ref: "cafe-table" }));

    // The author edits the prefab afterwards.
    prefabs[0]!.defaults.transform = { ...IDENTITY, position: { x: -9, y: -9, z: -9 } };

    const [entity] = await resolveEntities(await wos.snapshot(), { prefabs: async () => (await wos.palette()).prefabs });
    expect(entity!.transform).toEqual(SEEDED);
  });
});

describe("one numeric vocabulary (#153 test 9)", () => {
  it("round-trips a transform through the store and the merge unchanged", async () => {
    // `veml-parse`'s Vec3/Quat across VEML, the store and the wire. A
    // structurally-similar local type would pass a shallow equality and
    // then diverge the first time either side gains a field.
    const host = createMemoryHost({ prefabs: [seededPrefab] });
    const wos = createWorldOS(host);
    const transform = {
      position: { x: 1.5, y: -2, z: 0.25 },
      rotation: { x: 0, y: 0.7071, z: 0, w: 0.7071 },
      scale: { x: 2, y: 2, z: 2 },
    };
    await wos.submit(submit("table-1", { prefab_ref: "cafe-table", transform }));

    expect((await host.store.placement("table-1"))?.transform).toEqual(transform);
    const [entity] = await resolveEntities(await wos.snapshot(), { prefabs: async () => (await wos.palette()).prefabs });
    expect(entity!.transform).toEqual(transform);
  });
});
