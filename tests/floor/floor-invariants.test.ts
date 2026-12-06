// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Floor probe step 9: what a sync-less world owes.
 *
 * The rule is a standing INVARIANT over `host.syncAttached`, enforced at
 * store open and at every commit — not an act with a trigger, because a
 * trigger can fail to run, be scoped to the wrong set, or recur at every
 * boot. These tests hold the invariant, not any act.
 */
import { afterEach, describe, expect, it } from "vitest";
import { bootAuthority, bootFloor, makeWorldDir, place, removeWorldDir, tableRecord } from "./fixture.js";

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

describe("retention_floor tracks world_seq while sync-less (#145 test 9)", () => {
  it("equals world_seq after a commit", async () => {
    const { wos, host } = await bootFloor(world());
    await wos.submit(place("table-1", tableRecord()));
    expect(await host.store.meta("retention_floor")).toBe(await host.store.meta("world_seq"));
  });

  it("holds after several commits, not just the first", async () => {
    const { wos, host } = await bootFloor(world());
    for (const id of ["a", "b", "c"]) {
      await wos.submit(place(id, tableRecord()));
      expect(await host.store.meta("retention_floor")).toBe(await host.store.meta("world_seq"));
    }
  });

  it("is written by the same commit, never by a later pass", async () => {
    // Observable version of "in that commit's own store transaction":
    // there is no moment after an ack where the floor is stale. A later
    // sweep would satisfy the first test and fail this one.
    const { wos, host } = await bootFloor(world());
    const ack = await wos.submit(place("table-1", tableRecord()));
    expect(await host.store.meta("retention_floor")).toBe(String(ack.seq));
  });
});

describe("the invariant is enforced at OPEN too (#145 test 10)", () => {
  it("writes the floor on a run that makes no commits at all", async () => {
    // The gap a commit-only rule leaves: a detached window containing NO
    // commit leaves the floor where it was, and out-of-band erasure needs
    // no commit to happen.
    //
    // The setup has to CREATE the gap or the test proves nothing.
    // Reopening a world whose commits had already equalised the two
    // values would pass with open-time enforcement deleted — a vacuous
    // test. So: advance world_seq while sync IS attached, where the
    // invariant does not apply, then reopen detached and make no commits.
    const dir = world();
    const attached = await bootAuthority(dir);
    await attached.wos.submit(place("table-1", tableRecord()));
    await attached.host.close();
    expect(await attached.host.store.meta("retention_floor")).toBe("0");

    const detached = await bootFloor(dir);
    expect(await detached.host.store.meta("world_seq")).toBe("1");
    expect(await detached.host.store.meta("retention_floor")).toBe("1");
  });

  it("starts at 0 for a fresh world, which has erased nothing", async () => {
    const { host } = await bootFloor(world());
    expect(await host.store.meta("retention_floor")).toBe("0");
  });
});

describe("publish is a defined no-op sink (#145 test 11)", () => {
  it("commits with nobody listening", async () => {
    const { wos } = await bootFloor(world());
    await expect(wos.submit(place("table-1", tableRecord()))).resolves.toMatchObject({ seq: 1 });
  });

  it("persists strictly BEFORE it publishes", async () => {
    // The ordering discipline holds even when nobody listens, which is
    // the only way it can be relied on once somebody does.
    const dir = world();
    const { wos, host } = await bootFloor(dir);
    const seenAtPublish: Array<string | undefined> = [];
    host.onPublish(async () => {
      const row = await host.store.placement("table-1");
      seenAtPublish.push(row?.id);
    });
    await wos.submit(place("table-1", tableRecord()));
    expect(seenAtPublish).toEqual(["table-1"]);
  });
});
