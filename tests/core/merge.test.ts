// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The three states and the one merge.
 *
 * §3.3: a resolved entity is "the chain's `defaults` merged base-up, then
 * the placement's `overrides`, then its `transform` — still a document."
 * Three layers in a fixed order, and the ORDER is the content of the rule:
 * a later layer wins, so a placement can always say something its prefab
 * did not.
 *
 * Synthesized prefabs always have `{}` defaults, so they exercise no real
 * defaults layer, no chain, and no transform rule. These tests do.
 */
import { describe, expect, it } from "vitest";
import { resolveEntity } from "../../src/core/merge.js";
import type { PrefabDoc } from "../../src/types.js";

const IDENTITY = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const prefab = (over: Partial<PrefabDoc> = {}): PrefabDoc => ({
  ref: "cafe-table",
  asset: "assets/cafe-table.glb",
  label: "cafe-table",
  defaults: {},
  bindings: [],
  ...over,
});

const placement = (over: Record<string, unknown> = {}) => ({
  id: "table-1",
  prefab_ref: "cafe-table",
  transform: IDENTITY,
  overrides: {},
  seq: 1,
  wid: "w-1",
  ...over,
});

describe("defaults reach the merge (#153 test 1)", () => {
  it("resolves a prefab default when the placement overrides nothing", () => {
    const resolved = resolveEntity([prefab({ defaults: { materialVariant: "oak" } })], placement());
    expect(resolved.properties.materialVariant).toBe("oak");
  });
});

describe("overrides beat defaults (#153 test 2)", () => {
  it("takes the placement's value over the prefab's", () => {
    const resolved = resolveEntity(
      [prefab({ defaults: { materialVariant: "oak" } })],
      placement({ overrides: { materialVariant: "ash" } }),
    );
    expect(resolved.properties.materialVariant).toBe("ash");
  });
});

describe("overrides are WHOLE-PROPERTY, never a deep merge (#153 test 3)", () => {
  it("replaces an object-valued property outright", () => {
    // A deep merge would leave `roughness` showing through from the
    // default under a placement that meant to replace the whole material —
    // a value the author never wrote and cannot see in their own delta.
    const resolved = resolveEntity(
      [prefab({ defaults: { material: { colour: "oak", roughness: 0.4 } } })],
      placement({ overrides: { material: { colour: "ash" } } }),
    );
    expect(resolved.properties.material).toEqual({ colour: "ash" });
  });
});

describe("the chain merges BASE-UP (#153 test 4)", () => {
  it("lets the nearer prefab win and keeps what only the base had", () => {
    const base = prefab({ ref: "seat", defaults: { materialVariant: "oak", legs: 4 } });
    const variant = prefab({ ref: "seat-ash", parent: "seat", defaults: { materialVariant: "ash" } });
    const resolved = resolveEntity([base, variant], placement());
    expect(resolved.properties).toMatchObject({ materialVariant: "ash", legs: 4 });
  });
});

describe("the transform wins LAST (#153 test 5)", () => {
  it("keeps the placement's transform over the prefab's default", () => {
    const seeded = { ...IDENTITY, position: { x: 9, y: 9, z: 9 } };
    const placed = { ...IDENTITY, position: { x: 1, y: 2, z: 3 } };
    const resolved = resolveEntity(
      [prefab({ defaults: { transform: seeded } })],
      placement({ transform: placed }),
    );
    expect(resolved.transform).toEqual(placed);
  });

  it("never leaks the default transform into properties", () => {
    // `defaults.transform` is a SEED for placement time, not a property of
    // the resolved document. Leaving it in `properties` would hand the
    // engine two transforms and no rule for which one is the pose.
    const resolved = resolveEntity(
      [prefab({ defaults: { transform: IDENTITY, materialVariant: "oak" } })],
      placement(),
    );
    expect(resolved.properties).not.toHaveProperty("transform");
    expect(resolved.properties.materialVariant).toBe("oak");
  });
});

describe("sparse overrides stay sparse (#153 test 8)", () => {
  it("resolves to exactly the defaults when the delta is empty", () => {
    const resolved = resolveEntity(
      [prefab({ defaults: { materialVariant: "oak", legs: 4 } })],
      placement({ overrides: {} }),
    );
    expect(resolved.properties).toEqual({ materialVariant: "oak", legs: 4 });
  });
});

describe("resolve is a pure function of (chain, placement) (#153 test 15)", () => {
  it("returns deep-equal results across calls, with no state between them", () => {
    const chain = [prefab({ defaults: { materialVariant: "oak" } })];
    const first = resolveEntity(chain, placement());
    const second = resolveEntity(chain, placement());
    expect(second).toEqual(first);
  });

  it("hands back a DETACHED transform, not a reference into the store", () => {
    // Caught by mutation, not by reading: returning `placement.transform`
    // directly passes every other test here. It means a shell that nudges
    // a resolved entity's position mutates the row the snapshot served —
    // the store changing because someone looked at it, with no write, no
    // ack, and no seq. The core hands out documents, not handles.
    const chain = [prefab()];
    const p = placement();
    const resolved = resolveEntity(chain, p);
    (resolved.transform.position as { x: number }).x = 999;
    expect(p.transform.position.x).toBe(0);
  });

  it("does not mutate its inputs", () => {
    // A merge that writes back into the prefab would make the SECOND
    // resolve of a cached chain differ from the first — the kind of defect
    // that only appears under caching, which the resolver does.
    const chain = [prefab({ defaults: { materialVariant: "oak" } })];
    const snapshot = structuredClone(chain);
    const p = placement({ overrides: { materialVariant: "ash" } });
    const pSnapshot = structuredClone(p);
    resolveEntity(chain, p);
    expect(chain).toEqual(snapshot);
    expect(p).toEqual(pSnapshot);
  });
});
