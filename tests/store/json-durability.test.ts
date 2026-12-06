// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The JSON store keeps what it is given — for ANY key.
 *
 * A store that kept placements in a plain object would ack
 * `PUT entities/__proto__` and then lose it: `draft.placements["__proto__"]
 * = row` sets the object's PROTOTYPE instead of adding a key, so
 * `Object.values` never sees it, `JSON.stringify` never writes it, and
 * `store.placement("__proto__")` still returns the row because property
 * lookup walks the prototype chain — so nothing internal notices.
 *
 * The pipeline's grammar check (`checkId`) is the front door and is
 * tested in the core suite. THIS is the backstop: the store must be safe
 * for any key that reaches it, because the design's own rule is that the
 * store is reachable by more than one caller and the grammar has to hold
 * on both sides of the interface (§3.2). A store that is only safe when
 * its callers are polite is not a store.
 *
 * Both hosts that use this store are covered by testing the store: the
 * process host's Floor mode and the tab host's OPFS mode bind the same
 * `openJsonStore`.
 */
import { describe, expect, it } from "vitest";
import { openJsonStore, type KeyValueStorage } from "../../src/store/json-store.js";
import type { PlacementRow } from "../../src/types.js";

/** In-memory storage that also lets a test read the bytes. */
function storage(): KeyValueStorage & { raw(): string | undefined } {
  const files = new Map<string, string>();
  return {
    async read(name) {
      return files.get(name);
    },
    async write(name, body) {
      files.set(name, body);
    },
    raw: () => files.get("world.json"),
  };
}

const row = (id: string, seq: number): PlacementRow => ({
  id,
  prefab_ref: "cafe-table",
  transform: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  },
  overrides: {},
  seq,
  wid: `w-${seq}`,
  deleted: 0,
  updated_at: "2026-01-01T00:00:00.000Z",
});

const HOSTILE = ["__proto__", "constructor", "prototype", "hasOwnProperty", "toString", "valueOf"];

describe("every committed row is in placements() and on disk (#195)", () => {
  it("keeps rows under hostile keys, bypassing the pipeline entirely", async () => {
    // Straight to the store, no `checkId`. If the grammar check were the
    // only defence, this would be the hole; §3.2 says it is a backstop.
    const s = storage();
    const store = await openJsonStore({ storage: s, syncAttached: false, ids: { random: () => "seed" } });

    let seq = 0;
    for (const id of HOSTILE) {
      const n = (seq += 1);
      await store.commit((tx) => tx.putPlacement(row(id, n)));
    }

    const live = (await store.placements()).map((r) => r.id).sort();
    expect(live, "a committed row is missing from placements()").toEqual([...HOSTILE].sort());

    // ON DISK, not just in memory: reopen from the same bytes with a
    // fresh store and ask again. This is the assertion that catches the
    // prototype bug — an in-memory read finds the row via the prototype
    // chain while the file has already lost it.
    const reopened = await openJsonStore({ storage: s, syncAttached: false, ids: { random: () => "seed" } });
    const survived = (await reopened.placements()).map((r) => r.id).sort();
    expect(survived, "a committed row did not survive a reopen").toEqual([...HOSTILE].sort());

    // ...and the bytes themselves name the key, so a reader with no
    // JavaScript at all sees it too.
    const parsed = JSON.parse(s.raw()!) as { placements: Record<string, unknown> };
    expect(Object.keys(parsed.placements).sort()).toEqual([...HOSTILE].sort());
  });

  it("does not let a hostile key change the store's own behaviour", async () => {
    // The other half of prototype pollution: writing `__proto__` must not
    // make unrelated lookups start finding things. A store whose
    // `placement("anything")` returns a row because `__proto__` was set
    // to one is corrupted, not merely lossy.
    const s = storage();
    const store = await openJsonStore({ storage: s, syncAttached: false, ids: { random: () => "seed" } });
    await store.commit((tx) => tx.putPlacement(row("__proto__", 1)));

    expect(await store.placement("never-written")).toBeUndefined();
    expect(await store.placement("transform")).toBeUndefined();
    expect((await store.placements()).map((r) => r.id)).toEqual(["__proto__"]);
  });

  it("round-trips a tombstone under a hostile key too", async () => {
    // Deletes travel through the same map. A tombstone that vanished
    // would look like "never written" to the `{ absent }` guard — the
    // precise ambiguity §3.2's `deleted` column exists to remove.
    const s = storage();
    const store = await openJsonStore({ storage: s, syncAttached: false, ids: { random: () => "seed" } });
    await store.commit((tx) => tx.putPlacement(row("__proto__", 1)));
    await store.commit((tx) => tx.putPlacement({ ...row("__proto__", 2), deleted: 1 }));

    const reopened = await openJsonStore({ storage: s, syncAttached: false, ids: { random: () => "seed" } });
    expect(await reopened.placement("__proto__")).toMatchObject({ deleted: 1, seq: 2 });
    expect(await reopened.placements()).toEqual([]);
  });
});
