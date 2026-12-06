// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/** Shapes from the detailed design's schema registry (§3.1). */

/** `placement-row` — §3.2. `writer` and `updated_at` are INTERNAL. */
export interface PlacementRow {
  id: string;
  prefab_ref: string;
  transform: Transform;
  overrides: Record<string, unknown>;
  seq: number;
  /** The write id, minted by THIS runtime per committed write (§5.3). */
  wid: string;
  writer?: string;
  deleted: 0 | 1;
  updated_at: string;
}

/** `acl-row` — §3.2. Stamped like a placement, since §5.3 puts grants inside the guarantee. */
export interface AclRow {
  principal: string;
  scope: "placement" | "palette" | "owner" | "checkpoints";
  seq: number;
  wid: string;
  deleted: 0 | 1;
}

/**
 * The `PlacementsStore` contract (§2.2). The namespace projection is the
 * only access path, so single-writer holds structurally.
 *
 * The Floor binds this to a JSON file; SQLite is the upgrade, not the
 * floor (§3.2). Everything above this interface is engine-agnostic on
 * purpose — the design's rule is that the split is by CAPABILITY and
 * never by what a store is built from.
 */
export interface PlacementsStore {
  meta(key: string): Promise<string | undefined>;
  placement(id: string): Promise<PlacementRow | undefined>;
  /** The LIVE rows only (`deleted = 0`). */
  placements(): Promise<PlacementRow[]>;
  /**
   * The tombstoned rows only (`deleted = 1`), every one the store
   * retains. The snapshot bounds and shapes them (§3.5); the store just
   * answers. Without it a tombstone could be read by id and never
   * enumerated, so the payload could not carry what §3.5 says it carries.
   */
  tombstones(): Promise<PlacementRow[]>;
  grants(): Promise<AclRow[]>;
  /** One transaction. Nothing partial is ever observable. */
  commit<T>(fn: (tx: StoreTx) => T): Promise<T>;
  close(): Promise<void>;
}

export interface StoreTx {
  meta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  placement(id: string): PlacementRow | undefined;
  putPlacement(row: PlacementRow): void;
  /** Every grant row for a principal, withdrawn ones (`deleted = 1`) included. */
  grantsOf(principal: string): AclRow[];
  /** Write one grant row, keyed by (principal, scope). */
  putGrant(row: AclRow): void;
}

/**
 * `snapshot-payload` — §3.5. DECLARED in the plugin API and re-exported
 * here, not the other way round.
 *
 * The plugin API is the public contract; this file is not. Were the
 * declaration here and re-exported by `plugin-api/index.ts`, widening
 * what a plugin reads from `world.snapshot()` would change the contract
 * without touching it. With the declaration in the plugin API a widening
 * is a contract change first and implemented after —
 * this file's `snapshot()` then has to produce what that file declares,
 * and the wire-shape test holds it to §3.5's fenced block. One
 * declaration either way, so nothing drifts.
 */
export type { SnapshotPayload } from "./plugin-api/index.js";

/**
 * One numeric vocabulary across VEML, the store and the wire (§3.3).
 * Re-exported from `veml-parse` rather than redeclared: a
 * structurally-similar local type passes a shallow equality today and
 * diverges the first time either side gains a field.
 */
export type { Vec3, Quat } from "@fivesqd/veml-parse";
import type { Vec3, Quat } from "@fivesqd/veml-parse";

/** A pose. `scale` is separate from rotation — §3.3's `scaletransform`. */
export interface Transform {
  position: Vec3;
  rotation: Quat;
  scale: Vec3;
}

/** `prefab-doc` — §3.3. From a sidecar, a standalone doc, or synthesis. */
export interface PrefabDoc {
  /** How it was reached — the cache key, canonicalized. */
  ref: string;
  /** The mesh it wraps. A bare `.glb` is its own asset. */
  asset?: string;
  /** The `$prefab` variant-chain edge. Traversal is `core/chain.ts`, not this shape. */
  parent?: string;
  /** Synthesized from the filename stem when there is no document. */
  label: string;
  /** Relative URL; always optional. */
  thumbnail?: string;
  defaults: {
    /**
     * Seeds a NEW placement's transform at placement time. On every later
     * resolve the placement's own transform wins last — see
     * `core/merge.ts`, where the two halves of that rule live apart on
     * purpose.
     */
    transform?: Transform;
    /** Names a glTF `KHR_materials_variants` entry. */
    materialVariant?: string;
    /** Document-layer only — never re-encoded appearance. */
    [key: string]: unknown;
  };
  /** The sidecar's `<binding>` declarations, in document order. */
  bindings: PrefabBinding[];
}

/**
 * One `<binding>` from a sidecar (§3.4): when `on` happens to a placed
 * instance, play its own glTF animation (`animate`, `clip`, `loop`) and/or
 * fire the world's named `action`. `node` targets a named interior glTF
 * node: a part, never a sub-entity. Attributes this list does not name
 * are kept as text, so a newer shell can read what an older store does
 * not understand; nothing here runs anything.
 */
export interface PrefabBinding {
  on: string;
  animate?: string;
  clip?: string;
  loop?: boolean;
  action?: string;
  node?: string;
  [attribute: string]: string | boolean | undefined;
}

/** `palette-manifest` — §3.5. */
export interface PaletteManifest {
  prefabs: PrefabDoc[];
}

/**
 * Why a chain stopped short (§4). Every one is FAIL-SOFT: the entity
 * renders what it has and carries the mark, and nothing throws.
 *
 * That is not politeness. The resolver runs client-side over untrusted
 * author-controlled data, so a throw means a world can take down a shell
 * by authoring a cycle — the author needs no exploit, just a typo.
 *
 * Four marks, exactly the four §4 enumerates. A cross-origin ref that
 * configuration refuses is `UNRESOLVED` rather than a fifth: cross-origin
 * resolution is blocked until URL pinning is settled, and
 * inventing vocabulary for a case the design has not settled is how a
 * provisional name becomes permanent. The distinction a caller actually
 * needs — was it fetched? — is observable at the fetcher.
 */
export type ResolveMark = "CYCLE" | "DEPTH_CAPPED" | "BUDGET_EXHAUSTED" | "UNRESOLVED";

/** `resolved-entity` — §3.3, the merge's output. */
export interface ResolvedEntity {
  id: string;
  prefab_ref: string;
  transform: Transform;
  properties: Record<string, unknown>;
  /**
   * §4's `entity.flags = marks`. Absent means the chain resolved whole;
   * present means the shell should render the visible placeholder
   * alongside whatever did resolve.
   */
  flags?: ResolveMark[];
}

/**
 * The closed `kind` enum of §3.5 — closed "on purpose" (§3.2's DDL
 * comments), and a test holds this union equal to the document's list,
 * in order. A member here that the document lacks is an undocumented
 * wire value; one the document has that this lacks is a kind nothing can
 * emit. `visibility-changed` has no emitter yet; it arrives with the
 * public_read flip.
 */
export type MutationKind =
  | "placement-put"
  | "placement-delete"
  | "prefab-changed"
  | "acl-changed"
  | "visibility-changed";

/**
 * `mutation-event` — §3.5, JSON on the sync ops channel.
 *
 * Shaped per kind. `record` is present when the kind carries one and
 * ABSENT on `placement-delete`: §3.5 is explicit that a delete carries no
 * record but MUST carry the deleting write's identity, "otherwise a
 * continuously-connected replica and one that re-fetches build DIFFERENT
 * tombstone sets". A delete that carried the tombstone's full record
 * would be indistinguishable from a put.
 *
 * `wid`/`seq` are present exactly when the kind names a STAMPED ROW (the
 * two placement kinds and `acl-changed`); absent on `prefab-changed`,
 * which is outside the detectability guarantee. `id` is absent on the two
 * kinds that name no object.
 */
export interface MutationEvent {
  kind: MutationKind;
  world_seq: number;
  id?: string;
  /** The palette file that changed, on `prefab-changed` (§3.5: `ref` in place of `id`). */
  ref?: string;
  record?: unknown;
  wid?: string;
  seq?: number;
}

/**
 * The precondition a write may carry — ONE field, three forms (§5.3, §7).
 * The Floor evaluates none, which is exactly the case the ack's echo has
 * to be able to report.
 */
export type Precondition =
  | { match: number }
  | { absent: number | "none" }
  | { tombstone: number };

/** The op-ingress envelope (§7). */
export interface Operation {
  principal: string;
  /**
   * The host's word that `principal` was verified from a pass, so the op
   * also holds whatever the `signed-in` principal is granted. Never set
   * for the Floor's open principal.
   */
  signedIn?: boolean;
  attachment: string;
  rid?: string;
  precondition?: Precondition;
  op: "put" | "delete";
  path: string;
  body?: unknown;
}

/**
 * Every write's response (§7). `precondition` echoes what was ACTUALLY
 * evaluated, or null — which is what makes the fail-closed rule checkable
 * by the client rather than only promised.
 */
export interface Ack {
  seq: number;
  wid: string;
  precondition: Precondition | null;
}

/** A world's files as the palette scan reads them. */
export interface PaletteFiles {
  /** The file names directly under `prefix`. */
  list(prefix: string): Promise<string[]>;
  /**
   * A file's text, by its path from the world's root, or undefined when it
   * cannot be read. Optional: a host without it serves bare entries only,
   * since sidecars are then never read.
   */
  read?(path: string): Promise<string | undefined>;
}

/** §7's host capabilities, as the Floor needs them. */
export interface Host {
  clock: { now(): number };
  store: PlacementsStore;
  publish(event: MutationEvent): void | Promise<void>;
  /**
   * The BIT, not an observation that some publish call did nothing:
   * publish is also a per-path no-op, so a rule reading the call would
   * fire where sync IS attached (§3.2, §5.1).
   */
  syncAttached: boolean;
  ids: { random(): string };
  files?: PaletteFiles;
  /**
   * The parsed palette this host serves, when it has one. Optional for
   * the same reason `files` is: a host that publishes a manifest at
   * world-publish time has prefabs and no directory, and a host with
   * neither is still a valid host (§7's tab case).
   */
  prefabs?(): PrefabDoc[];
  /**
   * Where the core's counts and timings go. Optional: with none, the core
   * does no metrics work at all. Shaped so that an OpenTelemetry `Meter`
   * can be passed as it is.
   */
  meter?: Meter;
}

/** Attribute values a metric is split by. */
export type MetricAttributes = Record<string, string | number>;

/**
 * The part of an OpenTelemetry meter the core uses: counters that add and
 * histograms that record, each with attributes. An OpenTelemetry `Meter`
 * satisfies it; so does a small registry of the host's own.
 */
export interface Meter {
  createCounter(name: string, options?: { description?: string; unit?: string }): { add(value: number, attributes?: MetricAttributes): void };
  createHistogram(name: string, options?: { description?: string; unit?: string }): { record(value: number, attributes?: MetricAttributes): void };
}
