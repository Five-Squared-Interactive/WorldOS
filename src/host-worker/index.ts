// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The worker host (§7, §2.2's `host-worker`).
 *
 * What a tier-1 tab runs: OPFS-backed store, manifest-based palette, and
 * no filesystem anywhere. §7 marks `files` optional for exactly this
 * host — a tab has no directory to scan, and the palette manifest is
 * published at world-publish time instead.
 *
 * The storage surface is injected rather than reached for, so this file
 * has no browser API in it and runs in a Node test unchanged. That is the
 * same discipline the core follows and for the same reason: a host that
 * reached for `navigator.storage` directly could only ever be tested in a
 * browser, and the point of the hosts is one suite everywhere.
 */
import { openJsonStore, type KeyValueStorage } from "../store/json-store.js";
import type { Host, MutationEvent, PaletteManifest, PlacementsStore } from "../types.js";

export interface WorkerHostOptions {
  /**
   * OPFS, or anything shaped like it. The Floor's store is a JSON
   * document, so a read/write pair over one name is the whole contract —
   * §3.2 permits the JSON binding at Floor scale and calls SQLite the
   * upgrade rather than the floor.
   */
  storage: KeyValueStorage;
  /**
   * The palette, published rather than scanned. A tab cannot list a
   * directory, and §7 makes `files` optional so this host can exist
   * without pretending otherwise.
   */
  manifest: PaletteManifest;
  /** Injected so a test can pin it; defaults to the tab's own clock. */
  clock?: { now(): number };
  ids?: { random(): string };
  syncAttached?: boolean;
  publish?(event: MutationEvent): void | Promise<void>;
}

export interface WorkerHost extends Host {
  store: PlacementsStore;
  close(): Promise<void>;
}

/**
 * A wid source. Per-instance nonce plus a counter, never derived from
 * `(epoch, seq)` — the one quantity that collides across same-epoch forks
 * and therefore cannot answer "is the last write mine?".
 *
 * `crypto.getRandomValues` is the tab's, and it is read through the
 * global rather than imported so this module stays runnable in both
 * places. A host that cannot find one says so loudly instead of falling
 * back to `Math.random`, which would be a silently weaker guarantee.
 */
function widSource(): { random(): string } {
  const cryptoRef = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoRef?.getRandomValues) {
    throw new Error("host-worker needs crypto.getRandomValues to mint write ids");
  }
  const bytes = new Uint8Array(8);
  cryptoRef.getRandomValues(bytes);
  const nonce = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  let counter = 0;
  return { random: () => `${nonce}-${(counter += 1).toString(36)}` };
}

export async function createWorkerHost(opts: WorkerHostOptions): Promise<WorkerHost> {
  const syncAttached = opts.syncAttached ?? false;
  const ids = opts.ids ?? widSource();
  const store = await openJsonStore({ storage: opts.storage, syncAttached, ids });

  return {
    clock: opts.clock ?? { now: () => Date.now() },
    ids,
    store,
    syncAttached,
    async publish(event) {
      // Fire toward the co-resident authority's ops channel, and a
      // DEFINED no-op when none is attached (§7). Defined rather than
      // absent, so the pipeline has one shape in every mode.
      await opts.publish?.(event);
    },
    // No `files`. Deliberately absent rather than stubbed: a stub would
    // let the core quietly start depending on a directory scan that this
    // host can never perform.
    prefabs: () => opts.manifest.prefabs,
    close: () => store.close(),
  };
}
