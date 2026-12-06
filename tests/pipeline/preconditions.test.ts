// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Preconditions, actually evaluated.
 *
 * §7 says every write's ack carries a `precondition` that "echoes what
 * was ACTUALLY evaluated", and §5.3 specifies three forms. A
 * PASS-THROUGH — `op.precondition` going straight into the ack without
 * being compared to anything — would satisfy the shape and none of the
 * meaning. These tests hold the evaluation.
 *
 * The `{ absent }` form gets the most room here because §5.3 spends four
 * paragraphs on it. It is a THREE-term assertion — no live row, no
 * tombstone, and the quoted `retention_floor` still current — and the
 * document works through, in detail, the way any two of the three is a
 * guard that can be walked through: an ABA where absence is manufactured
 * between a client's fetch and its submit.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import type { MutationEvent, Precondition } from "../../src/types.js";

const transform = {
  position: { x: 1, y: 2, z: 3 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const put = (id: string, precondition?: Precondition) => ({
  principal: "open-world",
  attachment: "shell",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform },
  ...(precondition ? { precondition } : {}),
});

const del = (id: string, precondition?: Precondition) => ({
  principal: "open-world",
  attachment: "shell",
  op: "delete" as const,
  path: `entities/${id}`,
  ...(precondition ? { precondition } : {}),
});

describe("{ match: seq } (#166 test 11)", () => {
  it("commits when the row's seq matches", async () => {
    const wos = createWorldOS(createMemoryHost());
    const first = await wos.submit(put("table-1"));
    const second = await wos.submit(put("table-1", { match: first.seq }));
    expect(second.seq).toBe(first.seq + 1);
  });

  it("returns CONFLICT on a mismatch, writing nothing and publishing nothing", async () => {
    // Persist-before-publish is the discipline §5.3 draws for
    // STORE_FAILED, and a refused precondition is the same shape: the op
    // failed, so no subscriber may learn of it.
    const events: MutationEvent[] = [];
    const base = createMemoryHost();
    const host = { ...base, publish: (e: MutationEvent) => void events.push(e) };
    const wos = createWorldOS(host);

    const first = await wos.submit(put("table-1"));
    events.length = 0;

    await expect(wos.submit(put("table-1", { match: first.seq + 99 }))).rejects.toMatchObject({
      code: "CONFLICT",
    });

    expect(events, "a refused write was published").toEqual([]);
    expect(await base.store.meta("world_seq")).toBe(String(first.seq));
    expect((await base.store.placement("table-1"))!.seq).toBe(first.seq);
  });

  it("returns CONFLICT when the row is absent entirely", async () => {
    // `{ match }` asserts a seq, and an absent row has none. Treating
    // absence as a match would let a client assert a version of something
    // that was never there.
    const wos = createWorldOS(createMemoryHost());
    await expect(wos.submit(put("never", { match: 1 }))).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("{ absent: floor } — all three terms, or CONFLICT (#166 test 12)", () => {
  it("succeeds when there is no live row, no tombstone, and the floor is current", async () => {
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    const floor = Number(await host.store.meta("retention_floor"));

    const ack = await wos.submit(put("fresh", { absent: floor }));
    expect(ack.seq).toBe(1);
  });

  it("CONFLICTs when a LIVE ROW exists (term one)", async () => {
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    await wos.submit(put("taken"));
    const floor = Number(await host.store.meta("retention_floor"));

    await expect(wos.submit(put("taken", { absent: floor }))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("CONFLICTs when a TOMBSTONE exists (term two)", async () => {
    // The ABA §5.3 works through: the client re-fetched, saw absence, and
    // submitted — while in that window another party created the path and
    // a third deleted it. Absence holds, and two ordered writes the
    // client never saw would be overwritten by an assertion that nothing
    // had happened. The tombstone is the seq that absence never had.
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    await wos.submit(put("gone"));
    await wos.submit(del("gone"));
    const floor = Number(await host.store.meta("retention_floor"));

    await expect(wos.submit(put("gone", { absent: floor }))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("CONFLICTs when the QUOTED FLOOR is stale (term three)", async () => {
    // "A floor that advanced between observation and submission is
    // CONFLICT — the client re-reads and finds, correctly, that its item
    // is now below the floor and unanswerable."
    //
    // While sync is detached the floor tracks world_seq on every commit
    // (§5.1), so any intervening write moves it — which is exactly the
    // manufactured-absence window this term closes.
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    const observed = Number(await host.store.meta("retention_floor"));

    await wos.submit(put("something-else"));
    expect(Number(await host.store.meta("retention_floor"))).toBeGreaterThan(observed);

    await expect(wos.submit(put("fresh", { absent: observed }))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it('accepts the "none" sentinel from a tombstone-less runtime', async () => {
    // §3.5's publication value. It is not a stored meta key and must not
    // be compared as a number — a runtime that publishes it is saying it
    // keeps no tombstones at all, which short-circuits the term rather
    // than failing it.
    const wos = createWorldOS(createMemoryHost());
    const ack = await wos.submit(put("fresh", { absent: "none" }));
    expect(ack.seq).toBe(1);
  });
});

describe("{ tombstone: seq } (#166 test 13)", () => {
  it("matches a tombstoned row at that seq", async () => {
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    await wos.submit(put("gone"));
    const removed = await wos.submit(del("gone"));

    const ack = await wos.submit(put("gone", { tombstone: removed.seq }));
    expect(ack.seq).toBe(removed.seq + 1);
  });

  it("CONFLICTs against a live row", async () => {
    const wos = createWorldOS(createMemoryHost());
    const live = await wos.submit(put("here"));
    await expect(wos.submit(put("here", { tombstone: live.seq }))).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("CONFLICTs at the wrong seq", async () => {
    const wos = createWorldOS(createMemoryHost());
    await wos.submit(put("gone"));
    const removed = await wos.submit(del("gone"));
    await expect(
      wos.submit(put("gone", { tombstone: removed.seq + 7 })),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("the ack echoes what was ACTUALLY evaluated (#166 test 14)", () => {
  it("echoes the supplied precondition on a write that carried one", async () => {
    const wos = createWorldOS(createMemoryHost());
    const first = await wos.submit(put("table-1"));
    const ack = await wos.submit(put("table-1", { match: first.seq }));
    expect(ack.precondition).toEqual({ match: first.seq });
  });

  it("echoes null on a write that carried none", async () => {
    // The case the echo exists to be able to report. §7 makes the
    // fail-closed rule checkable by a client rather than only promised,
    // and "I evaluated nothing" is the answer that has to be sayable.
    const wos = createWorldOS(createMemoryHost());
    const ack = await wos.submit(put("table-1"));
    expect(ack.precondition).toBeNull();
  });
});

describe("the guard and the persist are ONE transaction (#166 test 15)", () => {
  it("cannot commit a write whose precondition stopped holding before persist", async () => {
    // §5.3: "a check-then-act split by anything is not a check." The
    // document's worked example is a reap landing between the floor read
    // and the commit; reaping is out of scope here, so this drives the
    // same structural property through the store seam — a mutation that
    // lands between evaluation and persist must not produce a committed
    // write that contradicts what was checked.
    const host = createMemoryHost();
    const wos = createWorldOS(host);
    const first = await wos.submit(put("table-1"));

    // Slip a write in DURING the next commit, from inside the store.
    const originalCommit = host.store.commit.bind(host.store);
    let interfered = false;
    host.store.commit = async (fn) => {
      if (!interfered) {
        interfered = true;
        // Bump the row's seq behind the pipeline's back, exactly as a
        // concurrent committer would if the window were open.
        await originalCommit((tx) => {
          const row = tx.placement("table-1")!;
          const seq = Number(tx.meta("world_seq") ?? "0") + 1;
          tx.putPlacement({ ...row, seq, wid: "interloper" });
          tx.setMeta("world_seq", String(seq));
        });
      }
      return originalCommit(fn);
    };

    // The client asserts the seq it last saw. By the time the persist
    // runs, that seq is stale — and the write must not land.
    await expect(wos.submit(put("table-1", { match: first.seq }))).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const row = await host.store.placement("table-1");
    expect(row!.wid, "the stale-precondition write committed anyway").toBe("interloper");
  });
});
