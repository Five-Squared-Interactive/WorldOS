// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Floor probe steps 1-2: launch and store creation.
 *
 * The design's walkthrough is offered as a checkable claim — a stranger
 * implements the Floor from those steps and the modules each one names.
 * These are the first two steps held to that.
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

describe("cold create (#145 test 1)", () => {
  it("creates the store, applies the schema at version 1, and starts world_seq at 0", async () => {
    const { host } = await bootFloor(world());
    // Asserted through the PlacementsStore contract, not the engine: the
    // design permits a JSON file behind the same contract at Floor scale,
    // and its own rule is that the split is by capability, never by what
    // the store is built from.
    expect(await host.store.meta("schema_version")).toBe("1");
    expect(await host.store.meta("world_seq")).toBe("0");
  });

  it("re-opening an existing world does not reset it", async () => {
    const dir = world();
    const first = await bootFloor(dir);
    await first.host.close();
    const second = await bootFloor(dir);
    expect(await second.host.store.meta("schema_version")).toBe("1");
    expect(await second.host.store.meta("world_seq")).toBe("0");
  });
});

describe("bootstrap grants (#145 test 2)", () => {
  it("seeds the Floor's grants out-of-band on first creation", async () => {
    // §5.1's bootstrap rule: writing `acl/*` needs `owner`, so the first
    // grants cannot arrive through the pipeline without a paradox. The
    // host, acting as the store's owner, seeds them directly.
    const { host } = await bootFloor(world());
    const grants = await host.store.grants();
    expect(grants.some((g) => g.principal === "open-world" && g.scope === "placement")).toBe(true);
    expect(await host.store.meta("public_read")).toBe("true");
  });

  it("does NOT re-seed on a second launch", async () => {
    // A re-seed would be invisible at the Floor and wrong the moment a
    // world's grants have been edited — the bootstrap is a creation act,
    // not a boot act.
    const dir = world();
    const first = await bootFloor(dir);
    const before = await first.host.store.grants();
    await first.host.close();

    const second = await bootFloor(dir);
    const after = await second.host.store.grants();
    expect(after).toHaveLength(before.length);
  });
});
