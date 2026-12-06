// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The snapshot's two floors (§3.5, §5.3) — the part that is a RULE and
 * not a read, held apart from the payload assembly so every branch can be
 * pinned without driving 1030 deletes through a store.
 *
 * Two floors, two jobs, and §5.3 records that "conflating them was this
 * design's earlier mistake in both directions":
 *
 * - `retention_floor` is the STORE's — the `meta` key, published as-is.
 *   It is what a client quotes in `?if_absent=<n>` and what the authority
 *   re-checks inside the write transaction. Monotone within one
 *   authority's holding, so it can fence a window.
 * - `tombstone_floor` describes THIS PAYLOAD: "the seq below which THIS
 *   payload cannot answer". It is what a client classifies with — "is
 *   absence informative about MY item?" — and it fences nothing, because
 *   a budget-bounded list means a quieter world ships more tombstones
 *   and the oldest-shipped seq FALLS.
 */

/**
 * How many tombstones one snapshot ships, most recent first.
 *
 * §5.3 bounds the store's retention at "proposed 1024 rows, frozen floor
 * 256", and the payload "is bounded by the same budget everything else in
 * a two-second payload is bounded by". No reaper exists yet, so today the
 * payload bound is the only bound; when reaping arrives the two numbers
 * may differ and the floor rule below already handles a list shorter
 * than what the store holds.
 */
export const SNAPSHOT_TOMBSTONE_BUDGET = 1024;

export interface FloorInputs {
  /** The store's `retention_floor` meta key, as an integer. */
  retentionFloor: number;
  /** The lowest seq among the tombstones this payload ships; undefined when it ships none. */
  oldestShipped: number | undefined;
  /** How many tombstones the store holds. */
  retained: number;
  /** How many this payload ships. */
  shipped: number;
}

/**
 * §5.3's definition, all four branches, in the document's order.
 *
 * "The field is defined as the seq below which THIS payload cannot
 * answer: the store's retention floor when the list is complete, and the
 * oldest shipped tombstone's seq when it was truncated, whichever is
 * higher.
 *
 * When the payload ships NO tombstones the maximum has no second operand,
 * and the answer depends on WHY. None shipped because none exist, no
 * delete having ever happened, is the store's retention floor, and
 * absence really is answerable everywhere below it. None shipped although
 * the store holds some is the sentinel `"none"`, because THAT PAYLOAD can
 * answer about nothing whatever the store knows."
 *
 * The literal maximum would give the retention floor in the last case,
 * which §5.3 names as the FALSE LOST direction — a client told absence is
 * answerable down to a seq it was shipped no tombstone for.
 */
export function tombstoneFloor(f: FloorInputs): number | "none" {
  if (f.shipped === 0) return f.retained === 0 ? f.retentionFloor : "none";
  const truncated = f.shipped < f.retained;
  if (!truncated || f.oldestShipped === undefined) return f.retentionFloor;
  return Math.max(f.retentionFloor, f.oldestShipped);
}
