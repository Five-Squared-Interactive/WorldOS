// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The palette is fetched ONCE per resolve pass, not once per prefab.
 *
 * A hard constraint — two seconds to walkable — is at stake: if
 * `resolveEntities` called `source.prefabs()` in full on EVERY cache
 * miss, a shell whose source fetches a palette manifest over the network
 * would refetch the whole manifest once per distinct prefab in the
 * world, on the cold-load path §4 itself names.
 *
 * `walkChain`'s pass cache already makes a repeated ref free; the risk
 * is one level up, in the fetcher `resolveEntities` hands it.
 */
import { describe, expect, it } from "vitest";
import { resolveEntities } from "../../src/resolve.js";
import type { PrefabDoc, SnapshotPayload } from "../../src/types.js";

const transform = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const doc = (ref: string, parent?: string): PrefabDoc => ({
  ref,
  label: ref,
  defaults: {},
  bindings: [],
  ...(parent ? { parent } : {}),
});

/** A source that counts how many times the palette itself is fetched. */
function countingSource(docs: PrefabDoc[]) {
  let fetches = 0;
  return {
    fetches: () => fetches,
    prefabs: async (): Promise<readonly PrefabDoc[]> => {
      fetches += 1;
      return docs;
    },
  };
}

const snapshot = (refs: string[]): SnapshotPayload => ({
  world_seq: refs.length,
  placements: refs.map((prefab_ref, i) => ({
    id: `p${i}`,
    prefab_ref,
    transform,
    overrides: {},
    seq: i + 1,
    wid: `w${i}`,
  })),
});

describe("the palette is fetched once per pass (#194)", () => {
  it("fetches once for many placements over many DISTINCT prefabs", async () => {
    // The fan-out shape — where amplification actually lives (§4). Forty
    // placements over forty prefabs is forty cache misses, and it must
    // still be ONE manifest fetch.
    const refs = Array.from({ length: 40 }, (_, i) => `w${i}`);
    const source = countingSource(refs.map((r) => doc(r)));

    const out = await resolveEntities(snapshot(refs), source);

    expect(out).toHaveLength(40);
    expect(out.every((e) => !e.flags)).toBe(true);
    expect(source.fetches(), "the palette was refetched per prefab").toBe(1);
  });

  it("fetches once for a deep chain, whose hops are all misses too", async () => {
    const chain = Array.from({ length: 8 }, (_, i) => doc(String(i), i > 0 ? String(i - 1) : undefined));
    const source = countingSource(chain);
    await resolveEntities(snapshot(["7"]), source);
    expect(source.fetches()).toBe(1);
  });

  it("fetches ZERO times for a snapshot with no placements", async () => {
    // Lazy, not eager: an empty world must not pay for a manifest it
    // will never look at. This is what separates "fetch once" from
    // "always fetch".
    const source = countingSource([doc("unused")]);
    const out = await resolveEntities(snapshot([]), source);
    expect(out).toEqual([]);
    expect(source.fetches()).toBe(0);
  });

  it("still counts each distinct ref against the §4 budget", async () => {
    // Fetching the palette once must NOT collapse the budget: the budget
    // bounds distinct prefab lookups per wave, and a single manifest
    // fetch serving forty lookups is still forty lookups.
    const refs = Array.from({ length: 40 }, (_, i) => `w${i}`);
    const source = countingSource(refs.map((r) => doc(r)));
    const out = await resolveEntities(snapshot(refs), source, { budget: 16 });
    const exhausted = out.filter((e) => e.flags?.includes("BUDGET_EXHAUSTED"));
    expect(exhausted).toHaveLength(24);
    expect(source.fetches()).toBe(1);
  });
});

describe("the published signature is pinned (#194, finding 2)", () => {
  it("resolveEntities takes (snapshot, source, limits?) — a third parameter added in #174", () => {
    // The subpath export `@fivesqd/worldos/resolve` is a published
    // surface. This pins the arity so a change to it fails a test rather
    // than slipping past a description.
    expect(resolveEntities.length).toBe(3);
  });
});
