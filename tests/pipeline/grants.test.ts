// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Grants as stamped writes (`worldos-plugin-hosting.md` §2.1).
 *
 * A plugin's scopes become `acl-rows` for its principal. §5.3 puts grants
 * inside the detectability guarantee, so a grant change is a write like any
 * other: the next `world_seq`, persisted, then published as `acl-changed`.
 * Both stores, because the split is by capability and never by engine.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createProcessHost } from "../../src/host-process/index.js";
import type { MutationEvent } from "../../src/types.js";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

async function boot(store: "json" | "sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "wos-grants-"));
  dirs.push(dir);
  const host = await createProcessHost({ dir, syncAttached: false, store });
  const events: MutationEvent[] = [];
  host.onPublish((e) => void events.push(e));
  return { host, wos: createWorldOS(host), events };
}

const placement = {
  prefab_ref: "cube",
  transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
};

for (const store of ["json", "sqlite"] as const) {
  describe(`grants (${store} store)`, () => {
    it("writes a grant as a stamped write and publishes acl-changed", async () => {
      const { host, wos, events } = await boot(store);
      const before = Number(await host.store.meta("world_seq"));
      await wos.setGrants("plugin:writer", ["placement"]);
      const after = Number(await host.store.meta("world_seq"));
      expect(after).toBe(before + 1);
      const row = (await host.store.grants()).find((g) => g.principal === "plugin:writer");
      expect(row).toMatchObject({ scope: "placement", seq: after, deleted: 0 });
      expect(events).toEqual([
        { kind: "acl-changed", world_seq: after, wid: row!.wid, seq: after, record: { principal: "plugin:writer", may_read: true } },
      ]);
      await host.close();
    });

    it("lets the principal write once granted, and not before", async () => {
      const { host, wos } = await boot(store);
      const op = { principal: "plugin:writer", attachment: "plugin:writer:1", op: "put" as const, path: "entities/a", body: placement };
      await expect(wos.submit(op)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await wos.setGrants("plugin:writer", ["placement"]);
      await expect(wos.submit(op)).resolves.toMatchObject({ seq: expect.any(Number) });
      await host.close();
    });

    it("changes nothing when the grants already match", async () => {
      const { host, wos, events } = await boot(store);
      await wos.setGrants("plugin:writer", ["placement"]);
      const seq = await host.store.meta("world_seq");
      events.length = 0;
      await wos.setGrants("plugin:writer", ["placement"]);
      expect(await host.store.meta("world_seq")).toBe(seq);
      expect(events).toEqual([]);
      await host.close();
    });

    it("withdraws a scope no longer declared, as a deleted row, stamped and published", async () => {
      const { host, wos, events } = await boot(store);
      await wos.setGrants("plugin:writer", ["placement"]);
      events.length = 0;
      await wos.setGrants("plugin:writer", []);
      expect((await host.store.grants()).some((g) => g.principal === "plugin:writer")).toBe(false);
      const seq = Number(await host.store.meta("world_seq"));
      expect(events).toEqual([
        { kind: "acl-changed", world_seq: seq, wid: expect.any(String), seq, record: { principal: "plugin:writer", may_read: true } },
      ]);
      await host.close();
    });

    it("never touches another principal's grants", async () => {
      const { host, wos } = await boot(store);
      await wos.setGrants("plugin:writer", []);
      expect((await host.store.grants()).some((g) => g.principal === "open-world" && g.scope === "placement")).toBe(true);
      await host.close();
    });

    it("keeps the grant across a reopen", async () => {
      const dir = mkdtempSync(join(tmpdir(), "wos-grants-"));
      dirs.push(dir);
      const first = await createProcessHost({ dir, syncAttached: false, store });
      await createWorldOS(first).setGrants("plugin:writer", ["placement"]);
      await first.close();
      const second = await createProcessHost({ dir, syncAttached: false, store });
      expect((await second.store.grants()).some((g) => g.principal === "plugin:writer")).toBe(true);
      await second.close();
    });
  });
}
