// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Floor probe steps 6-8, 10: the write pipeline.
 *
 * authorize -> persist -> publish, one entrance, one transaction. The
 * refusals matter as much as the accept: the design's error set is closed
 * and each code carries a defined shell behaviour, so a refusal that
 * cannot be told apart from another is a defect even when nothing is
 * corrupted.
 */
import { afterEach, describe, expect, it } from "vitest";
import { bootFloor, makeWorldDir, place, removeWorldDir, STRANGER, tableRecord } from "./fixture.js";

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

describe("place (#145 test 6)", () => {
  it("accepts the write and acks { seq: 1, wid, precondition: null }", async () => {
    const { wos } = await bootFloor(world());
    const ack = await wos.submit(place("table-1", tableRecord(), { rid: "shell-rid-1" }));
    expect(ack.seq).toBe(1);
    expect(typeof ack.wid).toBe("string");
    expect(ack.wid.length).toBeGreaterThan(0);
  });

  it("does not mint the wid from the client's rid", async () => {
    // Identity is the wid's job and the wid is AUTHORITY-minted. A client
    // -chosen value would be forgeable by any peer that read it, which is
    // the whole reason the design refuses to derive one from client input.
    const { wos } = await bootFloor(world());
    const ack = await wos.submit(place("table-1", tableRecord(), { rid: "shell-rid-1" }));
    expect(ack.wid).not.toBe("shell-rid-1");
  });

  it("mints a DIFFERENT wid for each committed write", async () => {
    const { wos } = await bootFloor(world());
    const first = await wos.submit(place("table-1", tableRecord()));
    const second = await wos.submit(place("table-2", tableRecord()));
    expect(second.wid).not.toBe(first.wid);
  });

  it("does not derive the wid from the seq — two runtimes at seq 1 differ", async () => {
    // The design's most emphatic MUST about this field: the wid MUST NOT
    // be derived from (epoch, seq), the one quantity that COLLIDES across
    // same-epoch forks and therefore cannot answer "is the last write
    // mine?". The whole detectability guarantee rests on it.
    //
    // Derivation is a property of the implementation, but its consequence
    // is observable in the case the rule exists for: two independent
    // runtimes, each at seq 1, must not mint the same wid. A seq-derived
    // wid gives both of them the same value, which is the collision.
    //
    // Added after review: a wid of `w-1`, `w-2`, `w-3` passed every other
    // test in this file while violating the rule outright.
    const a = await bootFloor(world());
    const b = await bootFloor(world());
    const first = await a.wos.submit(place("table-1", tableRecord()));
    const second = await b.wos.submit(place("table-1", tableRecord()));
    expect(first.seq).toBe(second.seq);
    expect(first.wid).not.toBe(second.wid);
  });
});

describe("the ack echoes the precondition it evaluated (#145 test 7)", () => {
  it("reports null for a first write, which asserts none", async () => {
    // Its own case, because this is exactly what the echo has to be able
    // to say. A field that can only report a precondition cannot make the
    // fail-closed rule checkable BY THE CLIENT — a client that sent one
    // and is told none was evaluated has to learn it at the seam.
    const { wos } = await bootFloor(world());
    const ack = await wos.submit(place("table-1", tableRecord()));
    expect("precondition" in ack).toBe(true);
    expect(ack.precondition).toBeNull();
  });
});

describe("persist is ONE transaction (#145 test 8)", () => {
  it("leaves row seq, row wid and meta.world_seq mutually consistent", async () => {
    const { wos, host } = await bootFloor(world());
    const ack = await wos.submit(place("table-1", tableRecord()));
    const row = await host.store.placement("table-1");
    expect(row!.seq).toBe(ack.seq);
    expect(row!.wid).toBe(ack.wid);
    expect(await host.store.meta("world_seq")).toBe(String(ack.seq));
  });

  it("never leaves a row committed with world_seq behind it", async () => {
    // The state the single transaction exists to rule out. Asserted after
    // several writes so an off-by-one in the increment shows up rather
    // than cancelling out.
    const { wos, host } = await bootFloor(world());
    for (const id of ["a", "b", "c"]) await wos.submit(place(id, tableRecord()));
    const rows = await host.store.placements();
    const worldSeq = Number(await host.store.meta("world_seq"));
    for (const row of rows) expect(row.seq).toBeLessThanOrEqual(worldSeq);
    expect(worldSeq).toBe(3);
  });
});

describe("retry dedupe (#145 test 12)", () => {
  it("does not create a second row for a repeated rid", async () => {
    const { wos, host } = await bootFloor(world());
    const op = place("table-1", tableRecord(), { rid: "shell-rid-1" });
    const first = await wos.submit(op);
    const second = await wos.submit(op);
    expect((await host.store.placements()).filter((r) => r.id === "table-1")).toHaveLength(1);
    expect(second.seq).toBe(first.seq);
    expect(second.wid).toBe(first.wid);
  });
});

describe("dedupe is scoped to the CALLER, not to the rid (#145 test 12)", () => {
  it("does not hand one visitor another visitor's ack", async () => {
    // A silent write-loss if dedupe were keyed on the rid alone: `rid` is
    // entirely client-chosen, so two visitors whose counters both start at
    // 1 — the ordinary way to mint one — would collide, and the second
    // submitter would get the first's ack back without ever reaching
    // validation, authorization or the store. Their placement would never
    // be written and they would be told it succeeded.
    //
    // The Floor grants `placement` to a single shared `open-world`
    // principal, so many-visitors-one-principal is not an edge case here;
    // it is the shape of the mode.
    const { wos, host } = await bootFloor(world());
    const a = { ...place("table-a", tableRecord(), { rid: "1" }), attachment: "tab-a" };
    const b = { ...place("table-b", tableRecord(), { rid: "1" }), attachment: "tab-b" };

    const ackA = await wos.submit(a);
    const ackB = await wos.submit(b);

    expect(ackB.wid).not.toBe(ackA.wid);
    expect(ackB.seq).toBe(ackA.seq + 1);
    const ids = (await host.store.placements()).map((r) => r.id).sort();
    expect(ids).toEqual(["table-a", "table-b"]);
  });

  it("still dedupes a retry from the SAME attachment", async () => {
    const { wos, host } = await bootFloor(world());
    const op = { ...place("table-1", tableRecord(), { rid: "1" }), attachment: "tab-a" };
    const first = await wos.submit(op);
    const second = await wos.submit(op);
    expect(second).toEqual(first);
    expect(await host.store.placements()).toHaveLength(1);
  });
});

describe("refusals are distinguishable (#145 tests 13-14, 18)", () => {
  it("refuses a malformed id as INVALID_RECORD, not as a crash", async () => {
    const { wos } = await bootFloor(world());
    await expect(wos.submit(place("", tableRecord()))).rejects.toMatchObject({
      code: "INVALID_RECORD",
    });
  });

  it("refuses an invalid record as INVALID_RECORD", async () => {
    const { wos } = await bootFloor(world());
    await expect(
      wos.submit(place("table-1", { prefab_ref: "cafe-table" })),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" });
  });

  it("tells a grammar refusal apart from an authorization refusal", async () => {
    // Two codes with opposite shell behaviours — fix client-side, versus
    // surface and never retry silently. A single code for both would make
    // the shell guess.
    const { wos } = await bootFloor(world());
    const invalid = await wos.submit(place("", tableRecord())).catch((e) => e);
    const forbidden = await wos
      .submit(place("table-1", tableRecord(), { principal: STRANGER.principal }))
      .catch((e) => e);
    expect(invalid.code).toBe("INVALID_RECORD");
    expect(forbidden.code).toBe("FORBIDDEN");
  });

  it("refuses an unrouted path as UNSUPPORTED_PATH", async () => {
    const { wos } = await bootFloor(world());
    await expect(
      wos.submit({ ...place("x", tableRecord()), path: "nonsense/x" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_PATH" });
  });

  it("writes nothing when a write is refused", async () => {
    const { wos, host } = await bootFloor(world());
    await wos.submit(place("table-1", tableRecord(), { principal: STRANGER.principal })).catch(() => {});
    expect(await host.store.placements()).toHaveLength(0);
    expect(await host.store.meta("world_seq")).toBe("0");
  });
});
