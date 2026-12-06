// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The SQLite `PlacementsStore` — §3.2's DDL, as written.
 *
 * §3.2: "One SQLite file per world, WAL mode, opened only by the
 * authority — the namespace projection is the only access path, so
 * single-writer holds structurally. The Floor MAY substitute a JSON file
 * behind the same `PlacementsStore` contract; SQLite is the upgrade, not
 * the floor."
 *
 * This is the upgrade. The JSON binding stays for the tab (which has no
 * filesystem) and for the Floor fixture, and both satisfy one interface —
 * the split is by CAPABILITY, never by what a store is built from.
 *
 * WHY IT LIVES HERE AND NOT UNDER `store/`: `node:sqlite` is a platform
 * builtin, and `store/` is reached from the tab host: a platform import
 * there makes the tab host unloadable in a browser — the import fails
 * before a line of it runs, while every Node test passes. The filesystem
 * binding lives with the host that has a filesystem; so does this one.
 *
 * WHY `node:sqlite` AND NOT `better-sqlite3`: built in on Node 24, which
 * is what CI runs on every job. No native build, no postinstall, no
 * version skew, and no exposure to `better-sqlite3` v11's abort during
 * environment cleanup on Node 23/24. It is experimental and may move; it is confined behind `PlacementsStore`,
 * which is precisely what that interface is for.
 */
import { DatabaseSync } from "node:sqlite";
import type { AclRow, PlacementRow, PlacementsStore, StoreTx, Transform } from "../types.js";

/** The schema version this store writes (§3.2's `meta` key). */
export const SCHEMA_VERSION = "1";

/**
 * §3.2's DDL, verbatim in shape. The test that pins this compares §3.2's
 * DDL against the database's own account of itself (`sqlite_master`,
 * `PRAGMA table_info`), so drift between this constant and §3.2 fails
 * rather than diverging quietly.
 *
 * The `checkpoints` table is created and never written: nothing accepts a
 * sync checkpoint until that seam exists.
 * It is here because it is part of the schema, and a table added later is
 * a migration where a table created now is not.
 */
const DDL = `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE placements (
  id         TEXT PRIMARY KEY
             CHECK (length(id) BETWEEN 1 AND 128),
  prefab_ref TEXT NOT NULL
             CHECK (length(prefab_ref) BETWEEN 1 AND 2048),
  transform  TEXT NOT NULL,
  overrides  TEXT NOT NULL DEFAULT '{}',
  seq        INTEGER NOT NULL,
  wid        TEXT NOT NULL,
  writer     TEXT,
  deleted    INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX placements_by_prefab ON placements(prefab_ref);

CREATE TABLE acl (
  principal TEXT NOT NULL,
  scope     TEXT NOT NULL
            CHECK (scope IN ('placement','palette','owner','checkpoints')),
  seq       INTEGER NOT NULL,
  wid       TEXT NOT NULL,
  deleted   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (principal, scope)
) STRICT;

CREATE TABLE checkpoints (
  epoch     INTEGER NOT NULL,
  world_seq INTEGER NOT NULL,
  state_ref TEXT NOT NULL,
  PRIMARY KEY (epoch, world_seq)
) STRICT;
`;

export interface SqliteStoreOptions {
  /**
   * The world's database file. `:memory:` is permitted for tests that are
   * not about durability; the recovery gate uses a real path, because a
   * kill is the case a memory database cannot have an opinion about.
   */
  filename: string;
  /** §7's bit. False at the Floor, and what §5.1's invariant keys on. */
  syncAttached: boolean;
  /** Mints the wid for bootstrap-seeded rows. */
  ids: { random(): string };
  /** The grants a new store starts with. Default: the Floor's one, `open-world` holding `placement`. */
  seed?: Array<{ principal: string; scope: AclRow["scope"] }>;
}

export interface SqliteStore extends PlacementsStore {
  /**
   * The raw handle, for the schema gates only. A test asserting the DDL
   * has to read the database's own account of itself, because asserting
   * the SQL string we sent proves only that we sent it.
   */
  readonly db: DatabaseSync;
}

interface PlacementRecord {
  id: string;
  prefab_ref: string;
  transform: string;
  overrides: string;
  seq: number;
  wid: string;
  writer: string | null;
  deleted: number;
  updated_at: string;
}

/** Row-to-record and back. JSON lives in the column; objects live above it. */
function toRow(r: PlacementRecord): PlacementRow {
  return {
    id: r.id,
    prefab_ref: r.prefab_ref,
    transform: JSON.parse(r.transform) as Transform,
    overrides: JSON.parse(r.overrides) as Record<string, unknown>,
    seq: r.seq,
    wid: r.wid,
    ...(r.writer === null ? {} : { writer: r.writer }),
    deleted: r.deleted === 0 ? 0 : 1,
    updated_at: r.updated_at,
  };
}

export async function openSqliteStore(opts: SqliteStoreOptions): Promise<SqliteStore> {
  const db = new DatabaseSync(opts.filename);

  // WAL first, and it is not cosmetic: it is what makes "a kill lands
  // either before or after a commit, never inside one" a property of the
  // store rather than a hope about timing. The recovery gate rests on it.
  db.exec("PRAGMA journal_mode = WAL");
  // Durability over speed. WAL's default `synchronous = NORMAL` can lose
  // the tail of the log on an OS crash; a write we ACKED must survive,
  // and an ack is a promise about durability or it is nothing.
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA foreign_keys = ON");

  const fresh =
    db
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get() as { n: number };

  if (fresh.n === 0) {
    db.exec("BEGIN");
    try {
      db.exec(DDL);
      const setMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
      setMeta.run("schema_version", SCHEMA_VERSION);
      setMeta.run("world_seq", "0");
      setMeta.run("public_read", "true");
      setMeta.run("retention_floor", "0");
      // The Floor's one grant unless the host seeds others: `open-world`
      // holds `placement`; §5.2's read gate lives in `public_read` above.
      const seedGrant = db.prepare("INSERT INTO acl (principal, scope, seq, wid, deleted) VALUES (?, ?, ?, ?, 0)");
      for (const g of opts.seed ?? [{ principal: "open-world", scope: "placement" }]) seedGrant.run(g.principal, g.scope, 0, opts.ids.random());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  const readMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const writeMeta = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const readPlacement = db.prepare("SELECT * FROM placements WHERE id = ?");
  const readLive = db.prepare("SELECT * FROM placements WHERE deleted = 0");
  const readTombstones = db.prepare("SELECT * FROM placements WHERE deleted = 1");
  const readGrants = db.prepare("SELECT * FROM acl WHERE deleted = 0");
  const readGrantsOf = db.prepare("SELECT * FROM acl WHERE principal = ?");
  const writeGrant = db.prepare(
    `INSERT INTO acl (principal, scope, seq, wid, deleted) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(principal, scope) DO UPDATE SET seq = excluded.seq, wid = excluded.wid, deleted = excluded.deleted`,
  );
  const writePlacement = db.prepare(
    `INSERT INTO placements (id, prefab_ref, transform, overrides, seq, wid, writer, deleted, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       prefab_ref = excluded.prefab_ref,
       transform  = excluded.transform,
       overrides  = excluded.overrides,
       seq        = excluded.seq,
       wid        = excluded.wid,
       writer     = excluded.writer,
       deleted    = excluded.deleted,
       updated_at = excluded.updated_at`,
  );

  const metaOf = (key: string): string | undefined => {
    const row = readMeta.get(key) as { value: string } | undefined;
    return row?.value;
  };

  // §5.1's standing invariant, at OPEN. While sync is detached the floor
  // tracks world_seq; enforcing it here as well as at every commit is
  // what makes it a CONDITION rather than an act. Hung on an act
  // (seeding, attaching, the growth path) it fails whenever a path
  // skips that act.
  if (!opts.syncAttached) writeMeta.run("retention_floor", metaOf("world_seq") ?? "0");

  return {
    db,
    async meta(key) {
      return metaOf(key);
    },
    async placement(id) {
      const row = readPlacement.get(id) as PlacementRecord | undefined;
      return row === undefined ? undefined : toRow(row);
    },
    async placements() {
      return (readLive.all() as unknown as PlacementRecord[]).map(toRow);
    },
    async tombstones() {
      return (readTombstones.all() as unknown as PlacementRecord[]).map(toRow);
    },
    async grants() {
      // The driver types every column as `SQLOutputValue`, so a row is a
      // `Record<string, SQLOutputValue>` and the narrowing is ours to do.
      // Going through `unknown` is the honest spelling of "the database's
      // shape is the DDL's, and the DDL is pinned by its own test" —
      // `PRAGMA table_info` is what actually holds this, not the cast.
      return (readGrants.all() as unknown as AclRow[]).map((g) => ({
        principal: g.principal,
        scope: g.scope,
        seq: g.seq,
        wid: g.wid,
        deleted: (g.deleted === 0 ? 0 : 1) as 0 | 1,
      }));
    },

    /**
     * ONE transaction. Nothing partial is ever observable, and — the part
     * §5.3 is emphatic about — the caller's precondition evaluation
     * happens INSIDE it, because it reads through the same `tx`. "A
     * check-then-act split by anything is not a check."
     *
     * The callback is synchronous by the `StoreTx` contract, so the whole
     * critical section is one uninterrupted run: no await inside the
     * transaction means nothing can interleave within it.
     */
    async commit(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const tx: StoreTx = {
          meta: (k) => metaOf(k),
          setMeta: (k, v) => void writeMeta.run(k, v),
          placement: (id) => {
            const row = readPlacement.get(id) as PlacementRecord | undefined;
            return row === undefined ? undefined : toRow(row);
          },
          grantsOf: (principal) =>
            (readGrantsOf.all(principal) as unknown as AclRow[]).map((g) => ({
              principal: g.principal,
              scope: g.scope,
              seq: Number(g.seq),
              wid: g.wid,
              deleted: Number(g.deleted) === 1 ? 1 : 0,
            })),
          putGrant: (row) => void writeGrant.run(row.principal, row.scope, row.seq, row.wid, row.deleted),
          putPlacement: (row) => {
            writePlacement.run(
              row.id,
              row.prefab_ref,
              JSON.stringify(row.transform),
              JSON.stringify(row.overrides),
              row.seq,
              row.wid,
              row.writer ?? null,
              row.deleted,
              row.updated_at,
            );
          },
        };
        const result = fn(tx);
        db.exec("COMMIT");
        return result;
      } catch (err) {
        // A refused write must leave the store exactly as it was — the
        // same observable behaviour the JSON binding gives by writing
        // only after the callback returns. Two stores, one contract.
        db.exec("ROLLBACK");
        throw err;
      }
    },

    async close() {
      // Fold the WAL into the database file, so a stopped world is one file
      // a backup can copy alone.
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
    },
  };
}
