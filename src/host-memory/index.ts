// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A host with no I/O at all — the sans-I/O property made checkable.
 *
 * §2.1's argument is that the core is a pure function of its inputs, so
 * ONE suite runs against it in a tab and in a process. That only holds if
 * the core reaches for nothing itself, and the only way to know is to
 * hand it a host that HAS nothing and see whether it still works.
 *
 * So this is not a test double for convenience. It is the gate: no
 * filesystem, no real clock, no crypto, and every capability replaceable
 * so a test can pin what the core is allowed to observe. If the core ever
 * reaches past the host, something here throws rather than an assertion
 * failing politely — the failure is structural, which is what it should
 * be.
 *
 * It is shipped rather than kept in tests because the browser host has
 * the same job, and the third implementation of an interface is where
 * a contract stops being accidental.
 */
import type {
  AclRow,
  Host,
  MutationEvent,
  PlacementRow,
  PlacementsStore,
  PrefabDoc,
  StoreTx,
} from "../types.js";

export interface MemoryHostOptions {
  /** Fixed by default: a test that cares about time says so explicitly. */
  clock?: { now(): number };
  /** Fixed by default, so "the core minted this" is falsifiable. */
  ids?: { random(): string };
  /** The palette this host serves. Empty unless a test needs one. */
  prefabs?: PrefabDoc[];
  /** Seeded grants. The Floor's `open-world` placement grant by default. */
  grants?: AclRow[];
  publish?(event: MutationEvent): void | Promise<void>;
  /**
   * §7's bit. False by default (the Floor). A test that needs the store's
   * retention floor to stop tracking world_seq — the only way to observe
   * the two snapshot floors diverging — sets it true.
   */
  syncAttached?: boolean;
}

export interface MemoryHost extends Host {
  store: PlacementsStore;
  prefabs(): PrefabDoc[];
  published(): MutationEvent[];
  close(): Promise<void>;
}

export function createMemoryHost(opts: MemoryHostOptions = {}): MemoryHost {
  const meta: Record<string, string> = {
    schema_version: "1",
    world_seq: "0",
    public_read: "true",
    retention_floor: "0",
  };
  const placements = new Map<string, PlacementRow>();
  const acl: AclRow[] = opts.grants ?? [
    { principal: "open-world", scope: "placement", seq: 0, wid: "seed", deleted: 0 },
  ];
  const prefabs = opts.prefabs ?? [];
  const published: MutationEvent[] = [];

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
      return acl.filter((g) => g.deleted === 0);
    },
    async commit(fn) {
      // Copy-then-swap, exactly as the file store does. A caller that
      // throws must leave nothing behind, or a refused write would be
      // observable in memory and not on disk — two stores with two
      // behaviours, which is how a contract stops meaning anything.
      const draftMeta = { ...meta };
      const draftPlacements = new Map(placements);
      const draftAcl = acl.map((g) => ({ ...g }));
      const tx: StoreTx = {
        meta: (k) => draftMeta[k],
        setMeta: (k, v) => {
          draftMeta[k] = v;
        },
        placement: (id) => draftPlacements.get(id),
        putPlacement: (row) => {
          draftPlacements.set(row.id, row);
        },
        grantsOf: (principal) => draftAcl.filter((g) => g.principal === principal).map((g) => ({ ...g })),
        putGrant: (row) => {
          const i = draftAcl.findIndex((g) => g.principal === row.principal && g.scope === row.scope);
          if (i >= 0) draftAcl[i] = { ...row };
          else draftAcl.push({ ...row });
        },
      };
      const result = fn(tx);
      Object.assign(meta, draftMeta);
      placements.clear();
      for (const [k, v] of draftPlacements) placements.set(k, v);
      acl.splice(0, acl.length, ...draftAcl);
      return result;
    },
    async close() {
      /* nothing held */
    },
  };

  return {
    // Fixed, not `Date.now()`. A core that wanted the real time would
    // have to ask for it, and asking is what this host exists to detect.
    clock: opts.clock ?? { now: () => 0 },
    // Fixed, not random. Every wid is this value, so "the core minted its
    // own" is a failing assertion rather than an invisible pass.
    ids: opts.ids ?? { random: () => "memory-id" },
    store,
    syncAttached: opts.syncAttached ?? false,
    async publish(event) {
      published.push(event);
      await opts.publish?.(event);
    },
    // No `files` capability AT ALL. §7 marks it optional, and leaving it
    // out is the test: a core that assumed a filesystem would break here,
    // which is precisely what the browser host would have discovered
    // later and more expensively.
    prefabs: () => prefabs,
    published: () => published,
    close: async () => store.close(),
  };
}
