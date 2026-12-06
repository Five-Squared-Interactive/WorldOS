// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The process host (§7, walkthrough step 1).
 *
 * "The process host boots, opens the world directory, and constructs the
 * core with its bound capabilities — clock, store, publish-as-no-op (no
 * sync attached), open-world principal verifier."
 *
 * Everything platform-shaped lives here and nowhere else. The core never
 * reaches for a filesystem, a clock or a random source, which is what
 * lets the same core run in a tab (§2.0) without a branch.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { openJsonStore } from "../store/json-store.js";
import { fileStorage } from "./file-storage.js";
import type { AclRow, Host, Meter, MutationEvent, PlacementsStore } from "../types.js";

/**
 * The largest file `files.read` returns: a sidecar's limit. Kept here
 * rather than imported from the sidecar module, which brings the VEML
 * parser with it and is loaded only when a palette is read.
 */
const SIDECAR_READ_BYTES = 64 * 1024;

export interface ProcessHostOptions {
  dir: string;
  /**
   * Injected for the same reason the core injects everything: a host
   * that reaches for the real clock cannot be pinned by a test, and a
   * test comparing two reads of `Date.now()` is racy by construction.
   */
  clock?: { now(): number };
  ids?: { random(): string };
  /**
   * §7's bit. False at the Floor. It is supplied rather than inferred
   * because `publish` is ALSO a per-path no-op, so "did that call do
   * anything" is a different question from "is sync attached", and the
   * rules that key on the second must not read the first.
   */
  syncAttached?: boolean;
  /**
   * Which `PlacementsStore` binding to open.
   *
   * §3.2: "The Floor MAY substitute a JSON file behind the same
   * `PlacementsStore` contract; SQLite is the upgrade, not the floor."
   * Both are real bindings of one contract, which is why this is an
   * option and not a rewrite — and why the core suite runs against both
   * without a test body knowing which it has.
   */
  store?: "json" | "sqlite";
  /** The grants a NEW store starts with (§5.1: seeding is a host act). Default: the Floor's. */
  seed?: Array<{ principal: string; scope: AclRow["scope"] }>;
  /** Where the core's counts and timings go (`Host.meter`). Absent: none are kept. */
  meter?: Meter;
}

export interface ProcessHost extends Host {
  store: PlacementsStore;
  close(): Promise<void>;
  /** Test seam: observe publishes, which the Floor otherwise drops. */
  onPublish(listener: (event: MutationEvent) => void | Promise<void>): void;
  prefabFetchCount(): number;
  resetPrefabFetchCount(): void;
}

/**
 * A wid, minted per committed write.
 *
 * A per-instance random nonce plus a counter conforms and is cheaper than
 * 128 random bits per write — the design says so explicitly. What it MUST
 * NOT be is derived from (epoch, seq), the one quantity that collides
 * across same-epoch forks and so cannot answer "is the last write mine?".
 */
function makeWidSource() {
  const nonce = randomBytes(8).toString("hex");
  let counter = 0;
  return { random: () => `${nonce}-${(counter += 1).toString(36)}` };
}

export async function createProcessHost(opts: ProcessHostOptions): Promise<ProcessHost> {
  const syncAttached = opts.syncAttached ?? false;
  const ids = opts.ids ?? makeWidSource();
  // SQLite by DEFAULT: a process has a filesystem, and §3.2 makes the
  // single WAL database the normal shape for a world. The JSON binding
  // is the Floor's permitted substitution ("SQLite is the upgrade, not
  // the floor"), so the Floor examples ask for it BY NAME rather than
  // receiving it by accident of a default.
  //
  // The SQLite module is loaded INSIDE its branch. A static import would
  // pull `node:sqlite` into every consumer of this file — a JSON Floor
  // included, which would then print an ExperimentalWarning about a
  // feature it does not use, and stop being the dependency-free thing it
  // exists to demonstrate. `createProcessHost` is already async, so this
  // costs nothing, and `palette.js` is loaded the same way a few lines
  // from here.
  const store =
    (opts.store ?? "sqlite") === "sqlite"
      ? await (
          await import("./sqlite-store.js")
        ).openSqliteStore({ filename: join(opts.dir, "world.db"), syncAttached, ids, ...(opts.seed ? { seed: opts.seed } : {}) })
      : await openJsonStore({ storage: fileStorage(opts.dir), syncAttached, ids, ...(opts.seed ? { seed: opts.seed } : {}) });

  const listeners: Array<(event: MutationEvent) => void | Promise<void>> = [];
  let prefabFetches = 0;

  return {
    clock: opts.clock ?? { now: () => Date.now() },
    store,
    ids,
    syncAttached,
    ...(opts.meter ? { meter: opts.meter } : {}),

    /**
     * "Publish runs into the no-op sink — the ordering discipline holds
     * even when nobody listens." Bound to a defined no-op rather than
     * left undefined, so the pipeline has one shape in every mode.
     */
    async publish(event: MutationEvent) {
      for (const listener of listeners) await listener(event);
    },

    files: {
      async list(prefix: string) {
        prefabFetches += 1;
        try {
          return readdirSync(join(opts.dir, prefix), { withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => e.name);
        } catch {
          // A world with no assets directory has an empty palette, which
          // is a state rather than an error — the author has not dropped
          // anything in yet.
          return [];
        }
      },
      async read(path: string) {
        // Only what lies inside the world's directory, and only a file small
        // enough to be a sidecar; anything else reads as absent.
        const root = resolve(opts.dir);
        const file = resolve(root, path);
        if (!file.startsWith(root + sep)) return undefined;
        try {
          if (statSync(file).size > SIDECAR_READ_BYTES) return undefined;
          return readFileSync(file, "utf8");
        } catch {
          return undefined;
        }
      },
    },

    onPublish(listener) {
      listeners.push(listener);
    },
    prefabFetchCount: () => prefabFetches,
    resetPrefabFetchCount: () => {
      prefabFetches = 0;
    },
    close: () => store.close(),
  };
}
