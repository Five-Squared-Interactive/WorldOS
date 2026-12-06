// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * NOTHING platform-specific may be imported here.
 *
 * This module is reached from the WORKER host, so a `node:fs` import at
 * its top level makes the tab host unloadable in a tab — the import
 * fails before a line of it runs, while every Node test passes because
 * Node has the builtin.
 *
 * The filesystem binding lives with the host that has a filesystem.
 */
/**
 * The Floor's `PlacementsStore` binding: one JSON file.
 *
 * §3.2 permits this explicitly — "The Floor MAY substitute a JSON file
 * behind the same `PlacementsStore` contract; SQLite is the upgrade, not
 * the floor." Taking that option keeps the Floor dependency-free, which
 * is the whole point of a floor.
 *
 * Durability is the part that has to be real rather than nominal. The
 * walkthrough's last step kills the host and expects the same state back,
 * so every commit writes a temp file, fsyncs it, and renames over the
 * target — rename being atomic on both platforms this runs on. That is
 * the honest equivalent of the WAL the SQLite binding gets for free: a
 * kill lands either before or after a commit, never inside one.
 *
 * PLACEMENTS ARE A `Map`, NEVER A PLAIN OBJECT. On a
 * `Record<string, PlacementRow>`, `draft.placements["__proto__"] = row`
 * sets that object's PROTOTYPE instead of adding a key: the write is
 * acked, `Object.values` never lists it, `JSON.stringify` never writes
 * it, and `placement("__proto__")` still returns the row through the
 * prototype chain — so nothing internal notices an acked write has been
 * lost. Worse, `placement("anything")` then returns that row too. The
 * pipeline's grammar check refuses the name at the front door; the store
 * must ALSO be safe for any key that reaches it, because §3.2's rule is
 * that the grammar holds on both sides of the interface.
 *
 * The on-disk shape is unchanged — still an object keyed by id — because
 * `JSON.parse` creates OWN properties (even for `"__proto__"`) and
 * `Object.fromEntries` defines them the same way, so the round trip is
 * safe once nothing in between does `obj[key] = value` on a plain object.
 */
import type { AclRow, PlacementRow, PlacementsStore, StoreTx } from "../types.js";

/** The schema version this store writes. Step 2 of the walkthrough. */
export const SCHEMA_VERSION = "1";

/** The on-disk document. `placements` is an object here and a Map in memory. */
interface WorldFile {
  meta: Record<string, string>;
  placements: Record<string, PlacementRow>;
  acl: AclRow[];
}

interface WorldState {
  meta: Record<string, string>;
  placements: Map<string, PlacementRow>;
  acl: AclRow[];
}

const empty = (): WorldState => ({ meta: {}, placements: new Map(), acl: [] });

/** Disk → memory. `Object.entries` reads OWN properties, `__proto__` included. */
function load(text: string): WorldState {
  const file = JSON.parse(text) as WorldFile;
  return {
    meta: { ...file.meta },
    placements: new Map(Object.entries(file.placements ?? {})),
    acl: [...(file.acl ?? [])],
  };
}

/** Memory → disk. `Object.fromEntries` DEFINES own properties; it never assigns. */
function serialize(state: WorldState): string {
  const file: WorldFile = {
    meta: state.meta,
    placements: Object.fromEntries(state.placements),
    acl: state.acl,
  };
  return JSON.stringify(file, null, 2);
}

/**
 * What the JSON store needs from a platform: read a document, write it
 * back. A filesystem satisfies it, so does OPFS, so does a Map.
 *
 * Naming the SURFACE is what lets one store serve both hosts. The
 * alternative — a second JSON store for the tab — is two implementations
 * of one format, and the second is where they drift.
 */
export interface KeyValueStorage {
  read(name: string): Promise<string | undefined>;
  write(name: string, body: string): Promise<void>;
}

export interface JsonStoreOptions {
  /**
   * A surface, never a path. The store must not know what a filesystem
   * is: importing `node:fs` here makes this module — and therefore the
   * worker host that reaches it — unloadable in a browser.
   */
  storage: KeyValueStorage;
  /** §7's bit. False at the Floor, and what §5.1's invariant keys on. */
  syncAttached: boolean;
  /** Mints the wid for bootstrap-seeded rows. */
  ids: { random(): string };
  /** The grants a new store starts with. Default: the Floor's one, `open-world` holding `placement`. */
  seed?: Array<{ principal: string; scope: AclRow["scope"] }>;
}

export async function openJsonStore(opts: JsonStoreOptions): Promise<PlacementsStore> {
  const storage = opts.storage;
  const NAME = "world.json";
  const existing = await storage.read(NAME);
  let world: WorldState = existing ? load(existing) : empty();
  const isNew = existing === undefined;

  if (isNew) {
    world.meta.schema_version = SCHEMA_VERSION;
    world.meta.world_seq = "0";
    world.meta.public_read = "true";
    world.meta.retention_floor = "0";
    for (const g of opts.seed ?? [{ principal: "open-world", scope: "placement" as const }]) {
      world.acl.push({ principal: g.principal, scope: g.scope, seq: 0, wid: opts.ids.random(), deleted: 0 });
    }
  }

  if (!opts.syncAttached) {
    world.meta.retention_floor = world.meta.world_seq ?? "0";
  }

  if (isNew || !opts.syncAttached) await storage.write(NAME, serialize(world));

  return {
    async meta(key) {
      return world.meta[key];
    },
    async placement(id) {
      return world.placements.get(id);
    },
    async placements() {
      return [...world.placements.values()].filter((r) => r.deleted === 0);
    },
    async tombstones() {
      return [...world.placements.values()].filter((r) => r.deleted === 1);
    },
    async grants() {
      return world.acl.filter((g) => g.deleted === 0);
    },
    async commit(fn) {
      // Copy, mutate, then write once. A caller that throws leaves the
      // on-disk world untouched, which is what makes a refused write
      // observably write nothing.
      const draft: WorldState = {
        meta: { ...world.meta },
        placements: new Map(world.placements),
        acl: world.acl.map((g) => ({ ...g })),
      };
      const tx: StoreTx = {
        meta: (k) => draft.meta[k],
        setMeta: (k, v) => {
          draft.meta[k] = v;
        },
        placement: (id) => draft.placements.get(id),
        putPlacement: (row) => {
          draft.placements.set(row.id, row);
        },
        grantsOf: (principal) => draft.acl.filter((g) => g.principal === principal).map((g) => ({ ...g })),
        putGrant: (row) => {
          const i = draft.acl.findIndex((g) => g.principal === row.principal && g.scope === row.scope);
          if (i >= 0) draft.acl[i] = { ...row };
          else draft.acl.push({ ...row });
        },
      };
      const result = fn(tx);
      // Write BEFORE the in-memory swap. A storage that rejects must
      // leave the store exactly as it was, or a refused commit would be
      // observable in memory and not on disk — two stores with two
      // behaviours, which is how a contract stops meaning anything.
      await storage.write(NAME, serialize(draft));
      world = draft;
      return result;
    },
    async close() {
      /* nothing held open — the file is the state */
    },
  };
}
