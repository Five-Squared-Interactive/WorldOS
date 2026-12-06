// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The host table the core suite runs against.
 *
 * One entry per adapter. Adding a fourth host is one line here; if it
 * ever requires editing a test BODY, the core has grown a host-specific
 * branch and the suite is the place that says so.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryHost } from "../../src/host-memory/index.js";
import { createProcessHost } from "../../src/host-process/index.js";
import { createWorkerHost } from "../../src/host-worker/index.js";
import type { Host, PlacementsStore, StoreTx } from "../../src/types.js";

export interface HostUnderTest {
  host: Host;
  dispose(): Promise<void>;
}

export interface HostFactory {
  name: string;
  create(): Promise<HostUnderTest>;
}

/** A world directory with one bare asset, for the hosts that have files. */
function scratchWorld(): string {
  const dir = mkdtempSync(join(tmpdir(), "hosts-"));
  return dir;
}

export const hostFactories: HostFactory[] = [
  {
    name: "host-memory",
    create: async () => {
      const host = createMemoryHost({ ids: { random: uniqueId("mem") }, clock: { now: () => 1_700_000_000_000 } });
      return { host, dispose: () => host.close() };
    },
  },
  {
    name: "host-process",
    create: async () => {
      const dir = scratchWorld();
      const host = await createProcessHost({ dir, store: "json", clock: { now: () => 1_700_000_000_000 }, ids: { random: uniqueId("proc") } });
      return {
        host,
        dispose: async () => {
          await host.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    // The fourth store, added as ONE entry and no test body. SQLite is
    // the store with real I/O behind it, so the total order (§2.1) gets
    // its non-synthetic exercise here.
    name: "host-process (sqlite)",
    create: async () => {
      const dir = scratchWorld();
      const host = await createProcessHost({
        dir,
        store: "sqlite",
        clock: { now: () => 1_700_000_000_000 },
        ids: { random: uniqueId("sqlite") },
      });
      return {
        host,
        dispose: async () => {
          await host.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: "host-worker",
    create: async () => {
      // No filesystem and no directory: the tab case. Its store is
      // OPFS-shaped, and the palette arrives as a published manifest
      // because there is nothing to scan (§7).
      const host = await createWorkerHost({
        storage: inMemoryOpfs(),
        manifest: { prefabs: [] },
        clock: { now: () => 1_700_000_000_000 },
        ids: { random: uniqueId("worker") },
      });
      return { host, dispose: () => host.close() };
    },
  },
];

/** Distinct per host instance, so two hosts never share a wid source. */
function uniqueId(prefix: string): () => string {
  let n = 0;
  const salt = Math.random().toString(36).slice(2, 8);
  return () => `${prefix}-${salt}-${(n += 1)}`;
}

/**
 * A stand-in for OPFS in a Node test: the same key/value surface the
 * worker host's store binds to, without a browser.
 */
export function inMemoryOpfs() {
  const files = new Map<string, string>();
  return {
    async read(name: string) {
      return files.get(name);
    },
    async write(name: string, body: string) {
      files.set(name, body);
    },
  };
}

/**
 * A host whose store COMMITS ASYNCHRONOUSLY and finishes out of order.
 *
 * A store that commits synchronously never exercises §2.1's total-order
 * guarantee. This one resolves its second write
 * before its first, which is what a real async store is free to do and
 * what a core firing persists concurrently cannot survive.
 */
export function deferredStoreHost(opts: { resolveOrder: "reverse" }) {
  const meta: Record<string, string> = {
    schema_version: "1",
    world_seq: "0",
    public_read: "true",
    retention_floor: "0",
  };
  const placements = new Map<string, import("../../src/types.js").PlacementRow>();
  const log: string[] = [];
  let pending: Array<() => void> = [];

  const store: PlacementsStore = {
    async meta(key) {
      return meta[key];
    },
    async placement(id) {
      return placements.get(id);
    },
    async placements() {
      return [...placements.values()].filter((r) => r.deleted === 0);
    },
    async tombstones() {
      return [...placements.values()].filter((r) => r.deleted === 1);
    },
    async grants() {
      return [{ principal: "open-world", scope: "placement" as const, seq: 0, wid: "seed", deleted: 0 as const }];
    },
    async commit(fn) {
      log.push("begin");
      const draftMeta = { ...meta };
      const draftPlacements = new Map(placements);
      const tx: StoreTx = {
        meta: (k) => draftMeta[k],
        setMeta: (k, v) => {
          draftMeta[k] = v;
        },
        placement: (id) => draftPlacements.get(id),
        putPlacement: (row) => {
          draftPlacements.set(row.id, row);
        },
        // Grants are fixed in this store: it exists to reorder commits, not to hold grants.
        grantsOf: () => [],
        putGrant: () => {
          throw new Error("the reordering store keeps a fixed grant");
        },
      };
      const result = fn(tx);
      // Settle on a later turn, and in reverse order of arrival.
      await new Promise<void>((done) => {
        pending.push(done);
        if (opts.resolveOrder === "reverse") {
          queueMicrotask(() => {
            const waiting = pending;
            pending = [];
            for (const resolve of waiting.reverse()) resolve();
          });
        }
      });
      Object.assign(meta, draftMeta);
      placements.clear();
      for (const [k, v] of draftPlacements) placements.set(k, v);
      log.push("end");
      return result;
    },
    async close() {},
  };

  const host: Host = {
    clock: { now: () => 0 },
    ids: uniqueId("deferred"),
    store,
    syncAttached: false,
    publish() {},
  } as unknown as Host;
  (host as { ids: { random(): string } }).ids = { random: uniqueId("deferred") };

  return { host, log, store };
}
