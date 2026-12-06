// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The `$prefab` walk (§4) — "client-side, pure, over untrusted
 * author-controlled data — so bounded, cycle-safe, budgeted, and
 * fail-soft by construction."
 *
 * Every guard below exists because the input is authored by someone who
 * is not you. A cycle is one typo. A wide fan-out is one careless
 * copy-paste, or one hostile world. So none of these are error handling
 * in the usual sense: they are the reason the resolver can be pointed at
 * a stranger's document at all.
 *
 * ONE walker, and that there is one is a tested property. Two walks
 * would pass every behavioural test — each individually correct — and
 * diverge later, quietly, when one gains a guard the other does not. For
 * a cycle guard that means a hang on one code path and not the other.
 *
 * Sans-I/O: the fetch arrives injected. Nothing here opens anything.
 */
import type { PrefabDoc, ResolveMark } from "../types.js";

/**
 * §4's limits. The GUARDS are frozen; the NUMBERS are tunable above
 * non-widenable floors — the same discipline the protocol document uses
 * for the interop envelope.
 */
export interface ResolveLimits {
  /** Chain length including the base. */
  depth: number;
  /** Distinct prefab fetches per PASS. Cache hits are free. */
  budget: number;
}

/** §4's proposed numbers. */
export const LIMIT_DEFAULTS: ResolveLimits = { depth: 8, budget: 64 };

/**
 * §4's floors — a caller MUST be able to admit these, and may not go
 * under. The 16/64 budget pair deliberately echoes the VEML draft's §6.2
 * subsidiary-reference eligibility budget: one amplification posture
 * across the document layer.
 */
export const LIMIT_FLOORS: ResolveLimits = { depth: 4, budget: 16 };

/**
 * The shared state of one WAVE, which is what §4 means by a pass.
 *
 * "One PASS is one cold load or one re-resolve wave (a `prefab-changed`
 * invalidation): the fetch counter and the cache are shared across every
 * `resolve()` call in it."
 *
 * A per-CALL budget would never fire, because one chain fetches at most
 * `depth` documents and `depth` is far under `budget`. Amplification lives in the wave: many
 * placements referencing many distinct prefabs, not one long chain.
 */
export interface ResolvePass {
  /** `null` records a ref that could not be fetched, so it is not retried. */
  cache: Map<string, PrefabDoc | null>;
  /** Distinct MISSES so far in this wave. */
  fetches: number;
}

export const newPass = (): ResolvePass => ({ cache: new Map(), fetches: 0 });

/** What a walk found, and why it stopped if it did. */
export interface WalkResult {
  /** Base first, tip last — the order `resolveEntity` merges in. */
  chain: PrefabDoc[];
  marks: ResolveMark[];
}

export interface WalkOptions {
  fetchPrefab(ref: string): Promise<PrefabDoc | undefined>;
  pass: ResolvePass;
  limits?: Partial<ResolveLimits>;
  /**
   * Cross-origin prefab resolution is BLOCKED until URL pinning is
   * settled, jointly with hierarchical VEML includes, which raise the same
   * question. The flag exists so the block has a name in the code rather
   * than being an unremarked absence; nothing turns it on today, and
   * turning it on is that decision's job, not a caller's.
   */
  allowCrossOrigin?: boolean;
}

/**
 * Validate limits against §4's floors.
 *
 * Below a floor THROWS rather than clamping or marking. Fail-soft is a
 * posture toward AUTHOR data — a stranger's document must never crash a
 * shell. A caller narrowing the guard past its floor is a programming
 * error in the shell itself, and silently clamping it would leave the
 * caller believing a guard is tighter than it is.
 */
export function limitsFrom(partial?: Partial<ResolveLimits>): ResolveLimits {
  const limits = { ...LIMIT_DEFAULTS, ...partial };
  if (!Number.isInteger(limits.depth) || limits.depth < LIMIT_FLOORS.depth) {
    throw new RangeError(
      `depth must be an integer >= ${LIMIT_FLOORS.depth} (§4's non-widenable floor), got ${limits.depth}`,
    );
  }
  if (!Number.isInteger(limits.budget) || limits.budget < LIMIT_FLOORS.budget) {
    throw new RangeError(
      `budget must be an integer >= ${LIMIT_FLOORS.budget} (§4's non-widenable floor), got ${limits.budget}`,
    );
  }
  return limits;
}

/**
 * Canonicalize a ref for the visited set and the cache.
 *
 * Trimmed and case-preserved: a ref is a path, and paths are
 * case-sensitive on the platforms that matter. The important part is that
 * ONE function does it, so the cycle guard and the cache agree about what
 * "the same ref" means — a visited set keyed differently from the cache
 * is a cycle guard with a hole in it.
 */
function canonicalize(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Is this ref off-origin? Cross-origin refs are blocked (see
 * `allowCrossOrigin`).
 *
 * Deliberately broad: any scheme, and protocol-relative `//host/…`. A
 * narrow check that only caught `http://` would let `data:` and
 * `//evil.example` through, and the whole point of a block carried
 * pending a decision is that it holds until the decision is made.
 */
function isCrossOrigin(ref: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.startsWith("//");
}

export async function walkChain(ref: string, opts: WalkOptions): Promise<WalkResult> {
  const limits = limitsFrom(opts.limits);
  const pass = opts.pass;

  // Tip-first as we walk; reversed at the end so the merge gets base-up.
  const walked: PrefabDoc[] = [];
  const marks: ResolveMark[] = [];
  const visited = new Set<string>();
  const mark = (m: ResolveMark) => {
    if (!marks.includes(m)) marks.push(m);
  };

  let current = canonicalize(ref);

  while (current !== null) {
    if (visited.has(current)) {
      mark("CYCLE");
      break;
    }
    if (walked.length >= limits.depth) {
      mark("DEPTH_CAPPED");
      break;
    }
    if (!opts.allowCrossOrigin && isCrossOrigin(current)) {
      // Blocked BEFORE the fetch. "Did not fetch" is the property: a
      // block that fetched and then discarded the result would still
      // have made the request a hostile world wanted.
      mark("UNRESOLVED");
      break;
    }

    visited.add(current);

    let doc: PrefabDoc | null | undefined = pass.cache.get(current);
    if (doc === undefined) {
      // A MISS, and misses are what the budget counts. §4: "if ref not in
      // pass.cache and pass.fetches >= limits.budget -> stop; mark
      // BUDGET_EXHAUSTED". Checked before the fetch, so the budget is a
      // bound on requests made and not on requests completed.
      if (pass.fetches >= limits.budget) {
        mark("BUDGET_EXHAUSTED");
        break;
      }
      pass.fetches += 1;
      try {
        doc = (await opts.fetchPrefab(current)) ?? null;
      } catch {
        // A fetcher that throws is offline, 404, or hostile. §4 makes
        // every one of those a mark: fail-soft is frozen, and a shell
        // that crashed here would be crashed by any world that referenced
        // a deleted prefab.
        doc = null;
      }
      // Negative caching: a ref that could not be fetched is not retried
      // in this wave. Without it a wide broken world pays its budget
      // twice — and the budget exists to bound exactly that world.
      pass.cache.set(current, doc);
    }

    if (doc === null) {
      mark("UNRESOLVED");
      break;
    }

    walked.push(doc);
    current = canonicalize(doc.parent);
  }

  return { chain: walked.reverse(), marks };
}
