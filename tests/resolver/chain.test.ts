// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The resolver, exactly — §4.
 *
 * "Client-side, pure, over untrusted author-controlled data — so bounded,
 * cycle-safe, budgeted, and fail-soft by construction."
 *
 * Every guard here exists because the input is authored by someone who is
 * not you. A cycle is one typo; a wide fan-out is one careless copy-paste
 * or one hostile world. So the tests are written the way an attacker
 * would write them, not the way a happy path would.
 */
import { describe, expect, it } from "vitest";
import {
  LIMIT_FLOORS,
  newPass,
  walkChain,
  type ResolvePass,
} from "../../src/core/chain.js";
import { resolveEntity } from "../../src/core/merge.js";
import type { PrefabDoc } from "../../src/types.js";

const doc = (ref: string, over: Partial<PrefabDoc> = {}): PrefabDoc => ({
  ref,
  label: ref,
  defaults: {},
  bindings: [],
  ...over,
});

/**
 * A palette plus a fetch counter. The counter is the point in several
 * tests below: "did not fetch" is the property a block has to hold, and
 * it is not the same as "did not use the result".
 */
function palette(docs: PrefabDoc[]) {
  const byRef = new Map(docs.map((d) => [d.ref, d]));
  const asked: string[] = [];
  return {
    asked,
    fetchPrefab: async (ref: string): Promise<PrefabDoc | undefined> => {
      asked.push(ref);
      return byRef.get(ref);
    },
  };
}

const transform = {
  position: { x: 9, y: 9, z: 9 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 2, y: 2, z: 2 },
};

const placement = (ref: string, overrides: Record<string, unknown> = {}) => ({
  id: "p1",
  prefab_ref: ref,
  transform,
  overrides,
});

describe("the walk merges base-up (#173 test 1)", () => {
  it("resolves a three-link chain with the nearest layer winning", async () => {
    const source = palette([
      doc("base", { defaults: { material: "oak", finish: "matte", origin: "base" } }),
      doc("mid", { parent: "base", defaults: { finish: "gloss", from: "mid" } }),
      doc("tip", { parent: "mid", defaults: { material: "ash" } }),
    ]);

    const { chain, marks } = await walkChain("tip", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    expect(marks).toEqual([]);
    // Base FIRST: `resolveEntity` merges in array order and later wins.
    expect(chain.map((d) => d.ref)).toEqual(["base", "mid", "tip"]);

    const entity = resolveEntity(chain, placement("tip", { finish: "waxed" }));
    expect(entity.properties).toEqual({
      origin: "base", // only the base declares it — a variant is not a replacement
      from: "mid",
      material: "ash", // the tip beats the base
      finish: "waxed", // the placement beats all three
    });
  });
});

describe("the placement's transform wins last, always (#173 test 2)", () => {
  it("beats a defaults.transform anywhere in the chain", async () => {
    // §3.3 splits this rule across two sites deliberately:
    // `defaults.transform` SEEDS a new placement at placement time, and is
    // never re-applied on resolve. Re-applying it here would silently
    // reposition every placement of an edited prefab — an author moving
    // other people's work without touching it.
    const elsewhere = {
      position: { x: -1, y: -1, z: -1 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    };
    const source = palette([
      doc("base", { defaults: { transform: elsewhere } }),
      doc("tip", { parent: "base", defaults: { transform: elsewhere } }),
    ]);

    const { chain } = await walkChain("tip", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    const entity = resolveEntity(chain, placement("tip"));
    expect(entity.transform).toEqual(transform);
    // ...and the seed never leaks into properties as a second pose.
    expect(entity.properties.transform).toBeUndefined();
  });
});

describe("the merge is whole-property, never deep (#173 test 3, D-3)", () => {
  it("replaces an object rather than merging into it", async () => {
    // A deep merge leaves a default's other keys showing through under a
    // placement that meant to replace the object — a value the author
    // never wrote and cannot see in their own delta.
    const source = palette([
      doc("base", { defaults: { pbr: { colour: "red", rough: 0.2, metal: 1 } } }),
      doc("tip", { parent: "base", defaults: { pbr: { colour: "blue" } } }),
    ]);
    const { chain } = await walkChain("tip", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    const entity = resolveEntity(chain, placement("tip"));
    expect(entity.properties.pbr).toEqual({ colour: "blue" });
  });
});

describe("cycles stop and mark, never hang (#173 test 5)", () => {
  it("catches a self-cycle", async () => {
    const source = palette([doc("a", { parent: "a" })]);
    const { chain, marks } = await walkChain("a", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    expect(marks).toContain("CYCLE");
    expect(chain.map((d) => d.ref)).toEqual(["a"]);
  });

  it("catches a longer cycle and keeps what it walked", async () => {
    const source = palette([
      doc("a", { parent: "b" }),
      doc("b", { parent: "c" }),
      doc("c", { parent: "a" }),
    ]);
    const { chain, marks } = await walkChain("a", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    expect(marks).toContain("CYCLE");
    // Base-first, and every visited doc is kept: fail-soft renders what
    // it has rather than discarding the walk.
    expect(chain.map((d) => d.ref).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("the depth cap (#173 tests 6-7)", () => {
  /** A chain of `n` links, tip named `n-1`, base named `0`. */
  const ladder = (n: number) =>
    palette(
      Array.from({ length: n }, (_, i) =>
        doc(String(i), { ...(i > 0 ? { parent: String(i - 1) } : {}), defaults: { [`k${i}`]: i } }),
      ),
    );

  it("stops at exactly `depth` documents and marks DEPTH_CAPPED", async () => {
    const source = ladder(20);
    const { chain, marks } = await walkChain("19", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
      limits: { depth: 8 },
    });
    expect(marks).toContain("DEPTH_CAPPED");
    expect(chain).toHaveLength(8);
  });

  it("admits the floor and refuses below it", async () => {
    const source = ladder(10);
    // 4 is the floor §4 says every implementation MUST admit.
    await expect(
      walkChain("9", { fetchPrefab: source.fetchPrefab, pass: newPass(), limits: { depth: LIMIT_FLOORS.depth } }),
    ).resolves.toMatchObject({ chain: expect.any(Array) });

    // Below it is a CALLER error, not author data — so it throws rather
    // than marking. Fail-soft protects a shell from a hostile world; it
    // does not protect a caller from misconfiguring the guard itself.
    await expect(
      walkChain("9", { fetchPrefab: source.fetchPrefab, pass: newPass(), limits: { depth: 3 } }),
    ).rejects.toThrow(/depth/i);
  });
});

describe("the budget is scoped to the PASS, not the call (#173 tests 8-12)", () => {
  /** `n` unrelated single-link prefabs — the fan-out shape. */
  const wide = (n: number) => palette(Array.from({ length: n }, (_, i) => doc(`w${i}`)));

  it("one long chain within depth never exhausts it", async () => {
    const source = palette(
      Array.from({ length: 8 }, (_, i) =>
        doc(String(i), i > 0 ? { parent: String(i - 1) } : {}),
      ),
    );
    const pass = newPass();
    const { marks } = await walkChain("7", {
      fetchPrefab: source.fetchPrefab,
      pass,
      limits: { budget: LIMIT_FLOORS.budget },
    });
    expect(marks).not.toContain("BUDGET_EXHAUSTED");
  });

  it("many placements over many prefabs DO exhaust it — the wave is where amplification lives", async () => {
    // A per-CALL budget passes the test above and fails this one: a
    // per-call budget would never fire, because one chain fetches at most
    // `depth` documents.
    const source = wide(40);
    const pass = newPass();
    const marksSeen: string[] = [];
    for (let i = 0; i < 40; i++) {
      const { marks } = await walkChain(`w${i}`, {
        fetchPrefab: source.fetchPrefab,
        pass,
        limits: { budget: LIMIT_FLOORS.budget },
      });
      marksSeen.push(...marks);
    }
    expect(marksSeen).toContain("BUDGET_EXHAUSTED");
    // ...and it stopped fetching at the budget rather than sailing past it.
    expect(source.asked.length).toBeLessThanOrEqual(LIMIT_FLOORS.budget);
  });

  it("cache hits are free", async () => {
    const source = palette([doc("one")]);
    const pass = newPass();
    for (let i = 0; i < 30; i++) {
      await walkChain("one", {
        fetchPrefab: source.fetchPrefab,
        pass,
        limits: { budget: LIMIT_FLOORS.budget },
      });
    }
    expect(pass.fetches).toBe(1);
    expect(source.asked).toEqual(["one"]);
  });

  it("exhaustion is PARTIAL: what resolved before it stands", async () => {
    const source = wide(40);
    const pass = newPass();
    const results: Array<{ ref: string; ok: boolean }> = [];
    for (let i = 0; i < 40; i++) {
      const { chain, marks } = await walkChain(`w${i}`, {
        fetchPrefab: source.fetchPrefab,
        pass,
        limits: { budget: LIMIT_FLOORS.budget },
      });
      results.push({ ref: `w${i}`, ok: chain.length > 0 && !marks.includes("BUDGET_EXHAUSTED") });
    }
    expect(results.filter((r) => r.ok).length).toBe(LIMIT_FLOORS.budget);
    expect(results.filter((r) => !r.ok).length).toBe(40 - LIMIT_FLOORS.budget);
  });

  it("a warmer cache in a later pass completes what the last one could not", async () => {
    // §4: "a later wave with a warmer cache may complete them." The cache
    // is what carries forward; the counter resets with the wave.
    const source = wide(20);
    const shared: ResolvePass = newPass();

    for (let i = 0; i < 20; i++) {
      await walkChain(`w${i}`, { fetchPrefab: source.fetchPrefab, pass: shared, limits: { budget: LIMIT_FLOORS.budget } });
    }
    // A second wave over the SAME cache, with the counter reset.
    const second: ResolvePass = { cache: shared.cache, fetches: 0 };
    const marks: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await walkChain(`w${i}`, { fetchPrefab: source.fetchPrefab, pass: second, limits: { budget: LIMIT_FLOORS.budget } });
      marks.push(...r.marks);
    }
    expect(marks).not.toContain("BUDGET_EXHAUSTED");
  });

  it("admits the budget floor and refuses below it", async () => {
    const source = palette([doc("one")]);
    await expect(
      walkChain("one", { fetchPrefab: source.fetchPrefab, pass: newPass(), limits: { budget: LIMIT_FLOORS.budget } }),
    ).resolves.toBeDefined();
    await expect(
      walkChain("one", { fetchPrefab: source.fetchPrefab, pass: newPass(), limits: { budget: 15 } }),
    ).rejects.toThrow(/budget/i);
  });
});

describe("fail-soft, for all four marks (#173 tests 13-15)", () => {
  it("no stop state throws, and each returns what it had", async () => {
    // Asserted for ALL FOUR rather than a representative one: fail-soft
    // is frozen in §4's table, and a single unguarded branch is a world
    // that can crash a shell by authoring it.
    const cases: Array<[string, () => Promise<unknown>]> = [
      [
        "CYCLE",
        () => walkChain("a", { fetchPrefab: palette([doc("a", { parent: "a" })]).fetchPrefab, pass: newPass() }),
      ],
      [
        "DEPTH_CAPPED",
        () =>
          walkChain("9", {
            fetchPrefab: palette(
              Array.from({ length: 10 }, (_, i) => doc(String(i), i > 0 ? { parent: String(i - 1) } : {})),
            ).fetchPrefab,
            pass: newPass(),
            limits: { depth: LIMIT_FLOORS.depth },
          }),
      ],
      [
        "BUDGET_EXHAUSTED",
        async () => {
          const source = palette(Array.from({ length: 20 }, (_, i) => doc(`w${i}`)));
          const pass = newPass();
          let last: unknown;
          for (let i = 0; i < 20; i++) {
            last = await walkChain(`w${i}`, { fetchPrefab: source.fetchPrefab, pass, limits: { budget: LIMIT_FLOORS.budget } });
          }
          return last;
        },
      ],
      ["UNRESOLVED", () => walkChain("ghost", { fetchPrefab: palette([]).fetchPrefab, pass: newPass() })],
    ];

    for (const [name, run] of cases) {
      const result = (await run()) as { marks: string[] };
      expect(result, `${name} threw or returned nothing`).toBeDefined();
      expect(result.marks, `${name} produced no mark`).toContain(name);
    }
  });

  it("a missing prefab still renders the placement's own transform and overrides", async () => {
    // §4: "Deleting a prefab needs no referential pre-check: an orphaned
    // placement is an UNRESOLVED mark the next resolve already survives."
    const source = palette([]);
    const { chain, marks } = await walkChain("ghost", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    expect(marks).toContain("UNRESOLVED");
    const entity = resolveEntity(chain, placement("ghost", { colour: "ash" }));
    expect(entity.transform).toEqual(transform);
    expect(entity.properties).toEqual({ colour: "ash" });
  });

  it("a fetcher that THROWS is a mark, not a crash", async () => {
    // §4 stops and marks UNRESOLVED "on miss/404/offline". A miss is a
    // fetcher returning nothing; OFFLINE is a fetcher rejecting, and it
    // is the likeliest of the three in the field — a dropped connection,
    // a CORS refusal, a DNS failure.
    //
    // Without this test, making the catch rethrow leaves the whole suite
    // GREEN: every other fail-soft test uses a fetcher that returns
    // `undefined`, so the one branch that turns a network error into a
    // mark is never executed.
    const asked: string[] = [];
    const fetchPrefab = async (ref: string): Promise<PrefabDoc | undefined> => {
      asked.push(ref);
      throw new Error("offline");
    };

    const result = await walkChain("anything", { fetchPrefab, pass: newPass() });
    expect(result.marks).toContain("UNRESOLVED");
    expect(result.chain).toEqual([]);
    expect(asked).toEqual(["anything"]);

    // ...and the placement still renders on its own terms.
    const entity = resolveEntity(result.chain, placement("anything", { colour: "ash" }));
    expect(entity.transform).toEqual(transform);
    expect(entity.properties).toEqual({ colour: "ash" });
  });

  it("a throwing fetcher is not retried within the pass", async () => {
    // Negative caching, and it is the budget's business: without it a
    // wide broken world pays its budget twice, and the budget exists to
    // bound exactly that world.
    let calls = 0;
    const fetchPrefab = async (): Promise<PrefabDoc | undefined> => {
      calls += 1;
      throw new Error("offline");
    };
    const pass = newPass();
    await walkChain("x", { fetchPrefab, pass });
    await walkChain("x", { fetchPrefab, pass });
    expect(calls).toBe(1);
  });

  it("a malformed prefab document is a mark, not a crash", async () => {
    // Untrusted author data reaches this code by construction, and a
    // document can be wrong in ways a type cannot prevent once it has
    // been through JSON.
    const broken = { ref: "bad", label: "bad", parent: 42, defaults: null, bindings: "nope" };
    const source = {
      asked: [] as string[],
      fetchPrefab: async (ref: string) => {
        source.asked.push(ref);
        return broken as unknown as PrefabDoc;
      },
    };
    const result = await walkChain("bad", { fetchPrefab: source.fetchPrefab, pass: newPass() });
    expect(result).toBeDefined();
    expect(() => resolveEntity(result.chain, placement("bad"))).not.toThrow();
  });
});

describe("cross-origin is blocked, and never fetched (#173 test 16, D-1)", () => {
  it("refuses an absolute-URL parent without asking for it", async () => {
    // Cross-origin resolution stays blocked until URL pinning is settled,
    // jointly with hierarchical VEML includes. Asserted on
    // the FETCHER, because "did not fetch" is the property — a block that
    // fetched and then discarded the result would still have made the
    // request a hostile world wanted.
    const source = palette([doc("local", { parent: "https://elsewhere.example/evil.glb" })]);
    const { chain, marks } = await walkChain("local", {
      fetchPrefab: source.fetchPrefab,
      pass: newPass(),
    });
    expect(marks).toContain("UNRESOLVED");
    expect(chain.map((d) => d.ref)).toEqual(["local"]);
    expect(source.asked, "the cross-origin ref was fetched").toEqual(["local"]);
  });

  it("blocks protocol-relative and scheme-bearing refs too", async () => {
    for (const evil of ["//elsewhere.example/x.glb", "http://a.example/x", "data:text/plain,x"]) {
      const source = palette([doc("local", { parent: evil })]);
      const { marks } = await walkChain("local", {
        fetchPrefab: source.fetchPrefab,
        pass: newPass(),
      });
      expect(marks, `${evil} was not blocked`).toContain("UNRESOLVED");
      expect(source.asked).toEqual(["local"]);
    }
  });
});
