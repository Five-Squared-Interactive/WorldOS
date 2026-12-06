// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The total order, made structural.
 *
 * §2.1: "The core totally orders operations: one op's authorize→persist
 * window admits no interleaving with another op on any path — persist
 * effects apply in op order, one at a time, even over an async store (the
 * host awaits each persist effect before the core admits the next op).
 * The §6 lease guarantee is order-relative, and this serialization is
 * what makes it structural rather than hopeful."
 *
 * A store that commits synchronously — a JSON file write, an in-memory
 * map — never exercises the property, so without a dedicated test it
 * would stay hopeful.
 *
 * These use a store whose writes resolve OUT OF ORDER on purpose. A core
 * that fires persists concurrently passes every other test in this
 * package and fails here.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import { createProcessHost } from "../../src/host-process/index.js";
import { deferredStoreHost } from "./factories.js";

const transform = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const place = (id: string) => ({
  principal: "open-world",
  attachment: "shell",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform },
});

describe("two ops on the SAME path commit in order (#158 test 7)", () => {
  it("gives consecutive seqs even when the store resolves out of order", async () => {
    // The store below finishes its SECOND write first. If the core let
    // both authorize→persist windows overlap, the second op would read
    // world_seq before the first had moved it and both would claim seq 1.
    const { host } = deferredStoreHost({ resolveOrder: "reverse" });
    const wos = createWorldOS(host);

    const [first, second] = await Promise.all([
      wos.submit(place("table-1")),
      wos.submit(place("table-1")),
    ]);

    expect([first!.seq, second!.seq].sort()).toEqual([1, 2]);
    expect(await host.store.meta("world_seq")).toBe("2");
  });
});

describe("two ops on DIFFERENT paths commit in order (#158 test 8)", () => {
  it("admits no interleaving across paths either", async () => {
    // The guarantee is stated over ANY path, not just a contended one.
    // A core that serialized per-path would pass the test above and fail
    // this — and §6's lease rule is order-relative across the world, not
    // per object.
    const { host } = deferredStoreHost({ resolveOrder: "reverse" });
    const wos = createWorldOS(host);

    const acks = await Promise.all([
      wos.submit(place("a")),
      wos.submit(place("b")),
      wos.submit(place("c")),
    ]);

    expect(acks.map((a) => a.seq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
    const rows = await host.store.placements();
    expect(rows.map((r) => r.seq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
  });
});

describe("the host awaits each persist before the next is admitted (#158 test 9)", () => {
  it("never begins a second commit while the first is in flight", async () => {
    const { host, log } = deferredStoreHost({ resolveOrder: "reverse" });
    const wos = createWorldOS(host);
    await Promise.all([wos.submit(place("a")), wos.submit(place("b"))]);

    // begin/end pairs must nest as begin,end,begin,end — never
    // begin,begin,... which is what concurrent persists look like.
    expect(log.join(" ")).toBe("begin end begin end");
  });
});

describe("the total order holds over a REAL store too (#166 test 6)", () => {
  // The suites above prove the property against a store built to break
  // it. This one runs it against SQLite — the first binding with real
  // I/O underneath, where the interleaving the queue prevents is a thing
  // the platform could actually do rather than a thing a fake arranges.
  it("gives consecutive seqs to concurrent submits on one path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wos-order-"));
    try {
      const host = await createProcessHost({ dir, store: "sqlite" });
      const wos = createWorldOS(host);

      const acks = await Promise.all([
        wos.submit(place("table-1")),
        wos.submit(place("table-1")),
        wos.submit(place("table-1")),
      ]);

      expect(acks.map((a) => a.seq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
      expect(await host.store.meta("world_seq")).toBe("3");
      // Every wid distinct: three writes, three identities, even though
      // they raced onto one row.
      expect(new Set(acks.map((a) => a.wid)).size).toBe(3);
      await host.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("admits no interleaving across different paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wos-order-"));
    try {
      const host = await createProcessHost({ dir, store: "sqlite" });
      const wos = createWorldOS(host);

      const acks = await Promise.all([
        wos.submit(place("a")),
        wos.submit(place("b")),
        wos.submit(place("c")),
      ]);

      expect(acks.map((a) => a.seq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
      const rows = await host.store.placements();
      expect(rows.map((r) => r.seq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
      await host.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a failed persist commits nothing and publishes nothing (#158 test 10)", () => {
  it("reports STORE_FAILED, leaves world_seq alone, and emits no event", async () => {
    const host = createMemoryHost();
    const published: unknown[] = [];
    const originalCommit = host.store.commit.bind(host.store);
    let calls = 0;
    host.store.commit = async (fn) => {
      calls += 1;
      if (calls === 1) throw new Error("disk went away");
      return originalCommit(fn);
    };
    const hostWithSpy = { ...host, publish: (e: unknown) => void published.push(e) };

    const wos = createWorldOS(hostWithSpy);
    await expect(wos.submit(place("table-1"))).rejects.toMatchObject({ code: "STORE_FAILED" });

    // Nothing was published, because publish comes strictly after a
    // successful persist — the ordering rule's other half.
    expect(published).toEqual([]);
    expect(await host.store.meta("world_seq")).toBe("0");
  });
});
