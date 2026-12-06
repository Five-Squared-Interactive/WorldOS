// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `delete` is an op, and a tombstone is what it writes.
 *
 * §3.2 on the `deleted` column: "A delete retains the row, sets this, and
 * stamps wid/seq like any other write. Without it absence would mean
 * three things at once — never written, my write lost, someone deleted it
 * — and a client could not tell them apart (§5.3)."
 *
 * A pipeline that never read `op.op` would execute a `delete` as a PUT:
 * overwrite the row with whatever body came along and stamp it live,
 * while the `deleted` field sat in the row type and nothing ever set it
 * to 1. These tests hold the delete to its own semantics.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import type { MutationEvent } from "../../src/types.js";

const transform = {
  position: { x: 1, y: 2, z: 3 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const put = (id: string) => ({
  principal: "open-world",
  attachment: "shell",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform },
});

const del = (id: string) => ({
  principal: "open-world",
  attachment: "shell",
  op: "delete" as const,
  path: `entities/${id}`,
});

describe("a delete writes a tombstone (#166 test 8)", () => {
  it("retains the row, flags it, and stamps it like any other write", async () => {
    // A DISTINCT wid per write, so "the tombstone is stamped like any
    // other write" is observable. The memory host's default id source is
    // the fixed string `memory-id` — deliberately, so cross-host tests
    // can pin it — and under that source every wid equals every other,
    // which would make the assertion below unfalsifiable.
    let n = 0;
    const host = createMemoryHost({ ids: { random: () => `wid-${(n += 1)}` } });
    const wos = createWorldOS(host);

    const written = await wos.submit(put("table-1"));
    const removed = await wos.submit(del("table-1"));

    const row = await host.store.placement("table-1");
    expect(row, "the row was erased — a tombstone is a row, not an absence").toBeDefined();
    expect(row!.deleted).toBe(1);

    // Stamped like any other write: a fresh seq, a fresh wid. The sync
    // design's detectability guarantee rests on the wid, and a tombstone
    // that reused the live row's stamp would be undetectable as a change.
    expect(removed.seq).toBe(written.seq + 1);
    expect(removed.wid).not.toBe(written.wid);
    expect(row!.seq).toBe(removed.seq);
    expect(row!.wid).toBe(removed.wid);

    expect(await host.store.meta("world_seq")).toBe(String(removed.seq));
  });

  it("publishes the delete, strictly after the persist", async () => {
    const events: MutationEvent[] = [];
    const base = createMemoryHost();
    const host = { ...base, publish: (e: MutationEvent) => void events.push(e) };
    const wos = createWorldOS(host);

    await wos.submit(put("table-1"));
    const removed = await wos.submit(del("table-1"));

    expect(events).toHaveLength(2);
    // Shaped per §3.5: a delete names the id and the deleting write's
    // identity, under its own kind — `id`, never `path`.
    expect(events[1]).toMatchObject({
      kind: "placement-delete",
      id: "table-1",
      seq: removed.seq,
      wid: removed.wid,
      world_seq: removed.seq,
    });
    expect("record" in events[1]!).toBe(false);
  });
});

describe("absence on the wire, presence in the store (#166 test 9)", () => {
  it("omits tombstoned rows from the snapshot's PLACEMENTS while the store still holds them", async () => {
    // The whole point of the flag: a deleted row leaves `placements` and
    // stays in the store. The snapshot does carry a bounded `tombstones`
    // list (§3.5), tested in core/snapshot-tombstones; this test is
    // about the live array.
    const host = createMemoryHost();
    const wos = createWorldOS(host);

    await wos.submit(put("table-1"));
    await wos.submit(put("table-2"));
    await wos.submit(del("table-1"));

    const snapshot = await wos.snapshot();
    expect(snapshot.placements.map((p) => p.id)).toEqual(["table-2"]);

    expect(await host.store.placement("table-1")).toMatchObject({ deleted: 1 });
    expect((await host.store.placements()).map((r) => r.id)).toEqual(["table-2"]);
  });

  it("lets a deleted id be written again, as a live row at a new seq", async () => {
    // A tombstone is not a gravestone. Re-placing an id has to work, and
    // has to clear the flag rather than leave a row that is both.
    const host = createMemoryHost();
    const wos = createWorldOS(host);

    await wos.submit(put("table-1"));
    await wos.submit(del("table-1"));
    const again = await wos.submit(put("table-1"));

    const row = await host.store.placement("table-1");
    expect(row).toMatchObject({ deleted: 0, seq: again.seq });
    expect((await wos.snapshot()).placements.map((p) => p.id)).toEqual(["table-1"]);
  });
});

describe("a delete of nothing is a CONFLICT (#166 test 10)", () => {
  it("refuses rather than inventing a tombstone for a row that never existed", async () => {
    // A silent success would tell a client its delete took effect on
    // state that never existed — and would write a tombstone whose seq
    // fences a window nothing ever occupied.
    const host = createMemoryHost();
    const wos = createWorldOS(host);

    await expect(wos.submit(del("never-written"))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await host.store.meta("world_seq")).toBe("0");
  });

  it("refuses a second delete of an already-tombstoned row", async () => {
    const host = createMemoryHost();
    const wos = createWorldOS(host);

    await wos.submit(put("table-1"));
    const first = await wos.submit(del("table-1"));
    await expect(wos.submit(del("table-1"))).rejects.toMatchObject({ code: "CONFLICT" });

    // And the failed second delete moved nothing.
    expect(await host.store.meta("world_seq")).toBe(String(first.seq));
  });
});
