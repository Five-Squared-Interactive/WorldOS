// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The merge (§3.3): `resolved-entity` = the chain's `defaults` merged
 * base-up, then the placement's `overrides`, then its `transform`.
 *
 * Three layers in a fixed order, and the ORDER is the content of the
 * rule — a later layer wins, so a placement can always say something its
 * prefab did not.
 *
 * Sans-I/O and pure: this reaches for nothing, mutates nothing, and given
 * the same (chain, placement) returns the same document. The resolver
 * caches chains, and a merge that wrote back into its inputs would make the
 * second resolve of a cached chain differ from the first.
 */
import type { PlacementRow, PrefabDoc, ResolvedEntity, Transform } from "../types.js";

/** The placement side of the merge — what a snapshot carries per path. */
type PlacementLike = Pick<PlacementRow, "id" | "prefab_ref" | "transform" | "overrides">;

/**
 * `defaults.transform` is a SEED for placement time (§3.3, and
 * `seedTransform` below), never a property of the resolved document.
 * Leaving it in `properties` would hand the engine two transforms and no
 * rule for which one is the pose.
 */
function propertiesOf(defaults: PrefabDoc["defaults"]): Record<string, unknown> {
  // `defaults` is AUTHOR data that has been through JSON, so the declared
  // type is a claim about the happy path and not a guarantee. `null`
  // passes `typeof === "object"` and destructures into a TypeError; an
  // array or a string yields nonsense keys.
  //
  // Without this guard the walk survives a malformed document and the
  // merge crashes on it: fail-soft holding in one half of the resolver
  // and not the other. §4 makes fail-soft cover the whole of it, and
  // "never throws" has to mean the pure part too.
  if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) return {};
  const { transform: _seed, ...rest } = defaults;
  return { ...rest };
}

/**
 * Merge an ORDERED chain, base first.
 *
 * This does not go and FIND a chain — traversal, with its cycle guard,
 * depth cap and fan-out budget, is `chain.ts`'s job (§5.5). Handing the
 * merge an ordered array keeps the dangerous part (walking untrusted
 * `$prefab` edges) out of the part that has to be pure.
 */
export function resolveEntity(chain: readonly PrefabDoc[], placement: PlacementLike): ResolvedEntity {
  // Base-up: later entries are nearer the placement and win. A key only
  // the base declares survives, which is what makes a variant a variant
  // rather than a replacement.
  let properties: Record<string, unknown> = {};
  for (const prefab of chain) {
    properties = { ...properties, ...propertiesOf(prefab.defaults) };
  }

  // Whole-property, never deep. A deep merge would leave a
  // default's other keys showing through under a placement that meant to
  // replace the object — a value the author never wrote and cannot see in
  // their own delta.
  properties = { ...properties, ...placement.overrides };

  return {
    id: placement.id,
    prefab_ref: placement.prefab_ref,
    // Last, and unconditionally: the placement's own pose wins over any
    // default, on every resolve after the first.
    transform: structuredClone(placement.transform) as Transform,
    properties,
  };
}

/**
 * The seed, which is the OTHER half of §3.3's sentence about
 * `defaults.transform`: it "seeds a NEW placement's transform at
 * placement time; on every later resolve the placement's own transform
 * wins last."
 *
 * Two rules wearing one sentence, and the second is the losable one. If
 * the default were re-applied at resolve, editing a prefab would silently
 * reposition every placement of it that had never been dragged — an
 * author would move other people's work without touching it. So the seed
 * happens ONCE, here, on the write path, and the merge above never
 * consults it again.
 *
 * Returns undefined when neither the write nor the chain supplies one,
 * which the caller refuses: a placement with no pose is not a placement.
 */
export function seedTransform(
  chain: readonly PrefabDoc[],
  supplied: unknown,
): Transform | undefined {
  if (supplied !== undefined) return supplied as Transform;
  // Nearest wins here too, for the same reason it does in the merge.
  for (let i = chain.length - 1; i >= 0; i--) {
    const seed = chain[i]!.defaults.transform;
    if (seed) return structuredClone(seed);
  }
  return undefined;
}
