// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What is specific to the tab.
 *
 * Everything the worker host shares with the others is covered by the
 * shared suite. These are the two things it does DIFFERENTLY, and the
 * reason it exists as a separate adapter at all: no filesystem, and a
 * palette that arrives published rather than scanned.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createWorkerHost } from "../../src/host-worker/index.js";
import { inMemoryOpfs } from "./factories.js";

const prefab = {
  ref: "assets/cafe-table.glb",
  asset: "assets/cafe-table.glb",
  label: "cafe-table",
  defaults: {},
  bindings: [],
};

const transform = {
  position: { x: 1, y: 0, z: 1 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const place = (id: string) => ({
  principal: "open-world",
  attachment: "tab",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform },
});

describe("the palette is published, not scanned (#158 test 2)", () => {
  it("serves the manifest it was given", async () => {
    // Caught by mutation: the factory used an EMPTY manifest, so a host
    // returning `[]` regardless passed every test in the suite. A host
    // that silently serves nothing is indistinguishable from a world
    // with no assets, which is the worst way for this to fail.
    const host = await createWorkerHost({ storage: inMemoryOpfs(), manifest: { prefabs: [prefab] } });
    const manifest = await createWorldOS(host).palette();
    expect(manifest.prefabs).toHaveLength(1);
    expect(manifest.prefabs[0]).toMatchObject({ ref: "assets/cafe-table.glb", label: "cafe-table" });
  });

  it("has NO files capability at all", async () => {
    // Absent rather than stubbed. §7 marks `files` optional for exactly
    // this host, and a stub would let the core start depending on a
    // directory scan a tab can never perform — which the shared suite
    // would not notice, because the other two hosts have one.
    const host = await createWorkerHost({ storage: inMemoryOpfs(), manifest: { prefabs: [] } });
    expect(host.files).toBeUndefined();
  });
});

describe("the store survives a tab reload (#158 test 3)", () => {
  it("re-opens to the same snapshot from the same storage", async () => {
    // A tab is torn down constantly. The equivalent of the process
    // host's kill-and-restart, and the reason OPFS is the binding rather
    // than memory: nothing here assumes the process outlives the session.
    const storage = inMemoryOpfs();
    const first = await createWorkerHost({ storage, manifest: { prefabs: [prefab] } });
    const wos = createWorldOS(first);
    await wos.submit(place("table-1"));
    const before = await wos.snapshot();
    await first.close();

    const second = await createWorkerHost({ storage, manifest: { prefabs: [prefab] } });
    expect(await createWorldOS(second).snapshot()).toEqual(before);
  });
});
