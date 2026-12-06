// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The merge (§3.3, walkthrough step 11).
 *
 * "The synthesized prefab is fetched once, cached, merged — defaults,
 * then overrides, then the placement transform." Three layers in that
 * order, and the order is the whole content of the rule: a later layer
 * wins, so a placement can always say something its prefab did not.
 *
 * At the Floor a prefab fetch is one directory read, so the cache buys
 * little there. It is here because the same shape serves `$prefab`
 * chains, where the fetch is the expensive part and the cache
 * is what keeps a fan-out budget meaningful.
 */
import { resolveEntity } from "./core/merge.js";
import { newPass, walkChain, type ResolveLimits } from "./core/chain.js";
import type { PrefabDoc, ResolvedEntity, SnapshotPayload } from "./types.js";

/**
 * Where the prefabs come from. A shell that has fetched a palette
 * manifest satisfies this in one line, which is the point: the library
 * takes a SOURCE, never a Host, so importing it drags in no core.
 */
export interface PrefabSource {
  prefabs(): Promise<readonly PrefabDoc[]>;
}

export async function resolveEntities(
  snapshot: SnapshotPayload,
  source: PrefabSource,
  limits?: Partial<ResolveLimits>,
): Promise<ResolvedEntity[]> {
  /**
   * ONE pass for the whole snapshot, which is the point of §4's budget.
   *
   * "One PASS is one cold load or one re-resolve wave: the fetch counter
   * and the cache are shared across every `resolve()` call in it." A pass
   * created per placement would make the budget unreachable — each chain
   * fetches at most `depth` documents, far under any legal budget — and
   * the wave is exactly where amplification lives.
   */
  const pass = newPass();

  /**
   * The palette, fetched ONCE per pass and only if something asks.
   *
   * Not per cache miss: `walkChain`'s pass cache makes a REPEATED ref
   * free, but every DISTINCT ref is a miss — so a shell whose source
   * fetches a manifest over the network would refetch the whole manifest
   * once per distinct prefab in the world, on the cold-load path §4 names
   * and the two-second budget governs.
   *
   * Lazy rather than eager on purpose: an empty snapshot must not pay for
   * a manifest it will never look at. The §4 budget is unaffected — it
   * counts distinct prefab LOOKUPS per wave, and one fetch serving forty
   * lookups is still forty lookups.
   */
  let palette: Promise<readonly PrefabDoc[]> | undefined;
  const fetchPrefab = async (ref: string): Promise<PrefabDoc | undefined> => {
    palette ??= source.prefabs();
    return (await palette).find((p) => p.ref === ref || p.label === ref);
  };

  const resolved: ResolvedEntity[] = [];
  for (const placement of snapshot.placements) {
    // The walk is `core/chain.ts`'s and the merge is `core/merge.ts`'s.
    // This module owns neither rule: it supplies a fetcher and a pass.
    const { chain, marks } = await walkChain(placement.prefab_ref, { fetchPrefab, pass, limits });
    const entity = resolveEntity(chain, placement);
    // Marks ride on the entity so a shell can render the placeholder
    // §4 requires beside whatever did resolve — never instead of it.
    resolved.push(marks.length > 0 ? { ...entity, flags: marks } : entity);
  }
  return resolved;
}
