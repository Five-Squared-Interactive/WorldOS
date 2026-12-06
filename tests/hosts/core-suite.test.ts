// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * ONE core suite, run against every host.
 *
 * §2.1's claim is that the same runtime is a tier-1 tab authority and a
 * tier-3 instance without forking. The way to hold that claim is to write
 * the suite ONCE and run it against each adapter — a second copy of these
 * bodies, per host, would pass while the hosts diverged, which is the
 * failure the claim is about.
 *
 * So the test bodies below never name a host. They take a factory. Adding
 * a fourth host means adding one line to the table at the bottom and
 * nothing else; if that ever requires editing a test body, the core has
 * grown a host-specific branch and this file is where it shows.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createWorldOS, type WorldOS } from "../../src/index.js";
import type { Host } from "../../src/types.js";
import { hostFactories, type HostUnderTest } from "./factories.js";

const transform = {
  position: { x: 1, y: 2, z: 3 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const place = (id: string, over: Record<string, unknown> = {}) => ({
  principal: "open-world",
  attachment: "shell",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform, ...over },
});

for (const factory of hostFactories) {
  describe(`the core suite, on ${factory.name} (#158 test 1)`, () => {
    let open: HostUnderTest[] = [];

    const boot = async (): Promise<{ wos: WorldOS; host: Host }> => {
      const under = await factory.create();
      open.push(under);
      return { wos: createWorldOS(under.host), host: under.host };
    };

    afterEach(async () => {
      for (const u of open) await u.dispose();
      open = [];
    });

    it("starts empty at world_seq 0", async () => {
      const { wos } = await boot();
      expect(await wos.snapshot()).toMatchObject({ world_seq: 0, placements: [] });
    });

    it("accepts a write and stamps it", async () => {
      const { wos } = await boot();
      const ack = await wos.submit(place("table-1"));
      expect(ack.seq).toBe(1);
      expect(typeof ack.wid).toBe("string");
      expect(ack.precondition).toBeNull();
    });

    it("reads back what it wrote", async () => {
      const { wos } = await boot();
      await wos.submit(place("table-1"));
      const snapshot = await wos.snapshot();
      expect(snapshot.world_seq).toBe(1);
      expect(snapshot.placements[0]).toMatchObject({ id: "table-1", transform });
    });

    it("refuses a forged stamp the same way everywhere", async () => {
      const { wos } = await boot();
      await expect(wos.submit(place("x", { wid: "forged" }))).rejects.toMatchObject({
        code: "INVALID_RECORD",
      });
    });

    it("refuses an unauthorized principal the same way everywhere", async () => {
      const { wos } = await boot();
      await expect(
        wos.submit({ ...place("x"), principal: "stranger" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("keeps retention_floor equal to world_seq while sync is detached", async () => {
      const { wos, host } = await boot();
      await wos.submit(place("table-1"));
      expect(await host.store.meta("retention_floor")).toBe(await host.store.meta("world_seq"));
    });

    it("refuses the reserved ids the same way everywhere (#195)", async () => {
      // §3.2: the id grammar is adopted from the protocol document's
      // §3.5 "so one id discipline spans store and wire", with
      // `__proto__`/`constructor`/`prototype` refused case-insensitively
      // and enforcement in `authorize`. Run on EVERY host, because the
      // consequence of letting one through differs by store — and the
      // tab host's store is the one where it is fatal.
      const { wos } = await boot();
      for (const id of ["__proto__", "constructor", "prototype", "__PROTO__", "Constructor", "PROTOTYPE"]) {
        await expect(wos.submit(place(id)), `${id} was accepted`).rejects.toMatchObject({
          code: "INVALID_RECORD",
        });
      }
    });

    it("refuses ids outside [A-Za-z0-9._:-] the same way everywhere (#195)", async () => {
      const { wos } = await boot();
      // NOT in this list: "..". It is legal under the grammar — dots are in
      // the class — and refusing it here would invent a rule §3.2 does not
      // have. It is only dangerous to a store that uses ids as filesystem
      // paths, which neither store does; a future one that did would need
      // its own rule at its own boundary, not a quiet tightening here.
      // "a/b" is a REAL slash, beside "a\\b" (a backslash) and "a%2Fb"
      // (five ASCII characters), neither of which is one. The slash is
      // the character most worth pinning: `entities/a/b`
      // reaches checkId with id "a/b" because the router captures
      // everything after the prefix (§2.2).
      for (const id of ["a b", "a/b", "a\\b", "café", "a%2Fb", "tab\t1", ""]) {
        await expect(wos.submit(place(id)), `${JSON.stringify(id)} was accepted`).rejects.toMatchObject({
          code: "INVALID_RECORD",
        });
      }
      // ...and the full legal alphabet is admitted, so the check is a
      // grammar and not a ban.
      const legal = "Az09._:-";
      const ack = await wos.submit(place(legal));
      expect(ack.seq).toBe(1);
    });

    it("holds the 1..128 length bound at the PIPELINE, on every host (#195)", async () => {
      // The old checkId had an explicit `length > 128`; the new one folds
      // it into `{1,128}`. The only length test was against SQLite's DDL
      // CHECK — a backstop the JSON store, and therefore the tab host, do
      // not have. So the bound is asserted where every host shares it: the
      // pipeline. 128 admitted, 129 refused, the same everywhere.
      const { wos } = await boot();
      const atBound = await wos.submit(place("a".repeat(128)));
      expect(atBound.seq).toBe(1);
      await expect(wos.submit(place("a".repeat(129)))).rejects.toMatchObject({
        code: "INVALID_RECORD",
      });
    });

    it("serves tombstones from ITS store the same way everywhere (#199)", async () => {
      // The store contract gains `tombstones()`, and four stores implement
      // it. One suite over all of them is how a store that forgot the
      // `deleted = 1` filter — or returned live rows too — shows up here
      // instead of in a shell.
      const { wos, host } = await boot();
      await wos.submit(place("keep"));
      await wos.submit(place("drop"));
      const removed = await wos.submit({ ...place("drop"), op: "delete" as const, body: undefined });

      const tombs = await host.store.tombstones();
      expect(tombs.map((r) => r.id)).toEqual(["drop"]);
      expect(tombs[0]).toMatchObject({ deleted: 1, seq: removed.seq, wid: removed.wid });
      expect((await host.store.placements()).map((r) => r.id)).toEqual(["keep"]);

      const s = await wos.snapshot();
      expect(s.tombstones).toEqual([{ id: "drop", wid: removed.wid, seq: removed.seq }]);
    });

    it("mints its ids from ITS OWN host (#158 test 11)", async () => {
      // Not a shared generator. Two hosts minting from one source would
      // make wids collide across authorities, which is the one thing a
      // wid must never do.
      const a = await boot();
      const b = await boot();
      const first = await a.wos.submit(place("x"));
      const second = await b.wos.submit(place("x"));
      expect(first.wid).not.toBe(second.wid);
    });

    it("takes time from ITS OWN host clock (#158 test 12)", async () => {
      const { wos, host } = await boot();
      await wos.submit(place("table-1"));
      const row = await host.store.placement("table-1");
      expect(row?.updated_at).toBe(new Date(host.clock.now()).toISOString());
    });
  });
}

describe("the core carries no host-specific branch (#158 test 4)", () => {
  it("names no host implementation in its own source", async () => {
    // The structural version of "one core, thin hosts". A core that
    // mentions a host by name has a fork in it, whatever the suite says,
    // and the suite would keep passing because it only runs the hosts
    // that exist.
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(import.meta.dirname, "..", "..", "src");

    const coreFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        // The host adapters are allowed to know what they are.
        if (entry.startsWith("host-")) continue;
        if (statSync(full).isDirectory()) walk(full);
        else if (entry.endsWith(".ts")) coreFiles.push(full);
      }
    };
    walk(root);

    const offenders: string[] = [];
    for (const file of coreFiles) {
      const text = readFileSync(file, "utf8");
      // A comment may discuss a host; an IMPORT of one is the fork.
      for (const line of text.split("\n")) {
        if (/^\s*import[^\n]*host-(process|worker|memory)/.test(line)) {
          offenders.push(`${file}: ${line.trim()}`);
        }
      }
    }
    expect(offenders, "the core imports a host implementation").toEqual([]);
  });
});
