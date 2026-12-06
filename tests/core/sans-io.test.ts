// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The sans-I/O property, as a gate rather than a claim.
 *
 * §2.1's whole argument is that the core is a pure function of its inputs,
 * so ONE suite runs against it in a tab and in a process. That only holds
 * if the core reaches for nothing itself — no clock, no filesystem, no
 * randomness — and the only way to know is to hand it a host that HAS
 * nothing and see whether it still works.
 *
 * This is what makes each additional host a wiring exercise rather than a
 * port, so it is worth failing loudly here rather than discovering it
 * in the browser host.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";

const record = {
  prefab_ref: "cafe-table",
  transform: {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  },
};

const op = (id: string, body: unknown = record) => ({
  principal: "open-world",
  attachment: "test",
  op: "put" as const,
  path: `entities/${id}`,
  body,
});

describe("the core needs no I/O at all (#153 test 13)", () => {
  it("runs the whole write pipeline against an in-memory host", async () => {
    // No filesystem, no real clock, no crypto. If the core reached for any
    // of them directly this would throw rather than fail an assertion,
    // which is the point: the failure is structural, not cosmetic.
    const wos = createWorldOS(createMemoryHost());
    const ack = await wos.submit(op("table-1"));
    expect(ack.seq).toBe(1);
    expect((await wos.snapshot()).placements).toHaveLength(1);
  });

  it("reads back what it wrote, with no host storage of its own", async () => {
    const wos = createWorldOS(createMemoryHost());
    await wos.submit(op("a"));
    await wos.submit(op("b"));
    const snapshot = await wos.snapshot();
    expect(snapshot.world_seq).toBe(2);
    expect(snapshot.placements.map((p) => p.id)).toEqual(["a", "b"]);
  });
});

describe("the core mints nothing itself (#153 test 14)", () => {
  it("takes every id from the host, never from its own entropy", async () => {
    // A fixed `ids.random()` makes the claim checkable: if any wid differs
    // from the constant, the core found entropy somewhere the host did not
    // give it — which would also mean the browser host cannot control it.
    const host = createMemoryHost({ ids: { random: () => "fixed-id" } });
    const wos = createWorldOS(host);
    const first = await wos.submit(op("a"));
    const second = await wos.submit(op("b"));
    expect(first.wid).toBe("fixed-id");
    expect(second.wid).toBe("fixed-id");
  });

  it("is DETERMINISTIC by default, so a test that does not care still cannot flake", async () => {
    // The fixture's own contract. If the default quietly became real
    // entropy, test 14 above would still pass — it supplies its own ids —
    // and every other test would inherit a source of flake nobody
    // declared. A fixture claiming determinism has to be held to it.
    const a = createWorldOS(createMemoryHost());
    const b = createWorldOS(createMemoryHost());
    expect((await a.submit(op("x"))).wid).toBe((await b.submit(op("x"))).wid);
  });

  it("takes time from the host clock", async () => {
    const host = createMemoryHost({ clock: { now: () => 1_000_000 } });
    const wos = createWorldOS(host);
    await wos.submit(op("a"));
    const row = await host.store.placement("a");
    expect(row?.updated_at).toBe(new Date(1_000_000).toISOString());
  });
});

describe("the numeric vocabulary is enforced at the BOUNDARY (#153 test 9)", () => {
  const bad = (transform: unknown) =>
    createWorldOS(createMemoryHost()).submit({ ...op("x"), body: { prefab_ref: "p", transform } });

  it("refuses a transform that is merely an object", () => {
    // The criterion is "one numeric vocabulary", and a TYPE does not
    // enforce it: types are erased before any of this runs. Without a
    // boundary check `{ foo: "bar" }` validated, was stored, and came back
    // out through publish and resolve wearing the name of a Transform.
    return expect(bad({ foo: "bar" })).rejects.toMatchObject({ code: "INVALID_RECORD" });
  });

  it("refuses a position with a missing axis", () =>
    expect(
      bad({ position: { x: 1, y: 2 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" }));

  it("refuses a rotation with no w", () =>
    expect(
      bad({ position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" }));

  it("refuses an axis that is not finite", () =>
    // NaN and Infinity serialize to `null` in JSON and come back as a
    // pose nothing can render. Cheaper to refuse than to debug later.
    expect(
      bad({ position: { x: Number.NaN, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" }));

  it("refuses arrays, which an earlier fixture used and nothing caught", () =>
    expect(
      bad({ position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }),
    ).rejects.toMatchObject({ code: "INVALID_RECORD" }));
});

describe("server-stamped fields are read-only (#153 tests 10-12)", () => {
  it("refuses a write body naming its own wid", async () => {
    // §3.3: accepting one hands back exactly the forgery that
    // authority-minting removes.
    const wos = createWorldOS(createMemoryHost());
    await expect(wos.submit(op("table-1", { ...record, wid: "forged" }))).rejects.toMatchObject({
      code: "INVALID_RECORD",
    });
  });

  it("refuses a write body naming its own seq", async () => {
    const wos = createWorldOS(createMemoryHost());
    await expect(wos.submit(op("table-1", { ...record, seq: 99 }))).rejects.toMatchObject({
      code: "INVALID_RECORD",
    });
  });

  it("writes nothing when a forged stamp is refused", async () => {
    const wos = createWorldOS(createMemoryHost());
    await wos.submit(op("table-1", { ...record, wid: "forged" })).catch(() => {});
    expect((await wos.snapshot()).world_seq).toBe(0);
  });

  it("tells a forged stamp apart from an authorization failure", async () => {
    // Opposite shell behaviours — fix client-side, versus surface and
    // never retry — so one code for both would make the shell guess.
    const wos = createWorldOS(createMemoryHost());
    const forged = await wos.submit(op("table-1", { ...record, wid: "forged" })).catch((e) => e);
    const denied = await wos
      .submit({ ...op("table-1"), principal: "stranger" })
      .catch((e) => e);
    expect(forged.code).toBe("INVALID_RECORD");
    expect(denied.code).toBe("FORBIDDEN");
  });
});
