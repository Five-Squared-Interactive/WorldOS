// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `resolve` belongs to the shell, not the authority.
 *
 * §2.1: "One module is deliberately NOT part of the authority: `resolve`
 * runs **client-side** (design description §7) and ships as a standalone
 * library consumable by any shell — the authority never merges, it serves
 * sparse placements and prefab documents."
 *
 * §2.2 lists it as a subpath export, `@fivesqd/worldos/resolve`,
 * "importable by any shell with no core dependency".
 *
 * A METHOD ON THE AUTHORITY would be the exact opposite, and is easy to
 * miss because with one host it costs nothing. At two it does: a tab
 * authority that merges is doing the shell's work, and a library cannot
 * be importable without the core while it hangs off the core's interface.
 */
import { describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import { resolveEntities } from "../../src/resolve.js";

const transform = {
  position: { x: 4, y: 0, z: 4 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

const prefab = {
  ref: "cafe-table",
  asset: "assets/cafe-table.glb",
  label: "cafe-table",
  defaults: { materialVariant: "oak" },
  bindings: [],
};

const place = (id: string) => ({
  principal: "open-world",
  attachment: "shell",
  op: "put" as const,
  path: `entities/${id}`,
  body: { prefab_ref: "cafe-table", transform, overrides: { colour: "ash" } },
});

describe("the authority serves documents and does not merge (#158 test 6)", () => {
  it("exposes no resolve", async () => {
    const wos = createWorldOS(createMemoryHost({ prefabs: [prefab] }));
    expect((wos as Record<string, unknown>).resolve).toBeUndefined();
  });

  it("still serves the sparse placements and the prefab documents a shell needs", async () => {
    // Removing the merge must not remove the INPUTS to it. A shell needs
    // the placements (sparse, with their own overrides) and the palette;
    // if either stopped being served, moving resolve would have broken
    // the shell rather than relocated the work.
    const wos = createWorldOS(createMemoryHost({ prefabs: [prefab] }));
    await wos.submit(place("table-1"));

    const snapshot = await wos.snapshot();
    expect(snapshot.placements[0]).toMatchObject({
      prefab_ref: "cafe-table",
      overrides: { colour: "ash" },
    });
    expect((await wos.palette()).prefabs[0]).toMatchObject({ ref: "cafe-table" });
  });
});

describe("a shell can do the merge itself (#158 test 6, the other half)", () => {
  it("produces what the authority's method used to", async () => {
    const wos = createWorldOS(createMemoryHost({ prefabs: [prefab] }));
    await wos.submit(place("table-1"));

    const [entity] = await resolveEntities(await wos.snapshot(), {
      prefabs: async () => (await wos.palette()).prefabs,
    });

    expect(entity).toEqual({
      id: "table-1",
      prefab_ref: "cafe-table",
      transform,
      // defaults, then overrides — the order §3.3 states.
      properties: { materialVariant: "oak", colour: "ash" },
    });
  });
});

describe("the library carries no core dependency (#158 test 5)", () => {
  it("imports nothing from the core, asserted on the TRANSITIVE module graph", async () => {
    // By eye this is easy to believe and easy to break: one convenience
    // import of a type from `../index.js` and the subpath export drags
    // the authority into every shell that wants a merge.
    //
    // Not a per-line check over a hand-listed set of files with an
    // allowlist. That shape has two problems and the second is the
    // serious one:
    //
    //   - it needs editing whenever a pure module is added, so the
    //     natural way to add one is to widen the guard;
    //   - it cannot see INDIRECT reach. If `core/merge.ts` imported a
    //     store, `resolve.ts`'s own import lines would still look clean,
    //     and only merge.ts happening to be on the hand-written list
    //     would catch it. Add a pure module, forget to list it, and the
    //     guard silently stops covering the path through it.
    //
    // So: walk the graph from the published entry point and assert what
    // it actually REACHES. That is the property; a file list is an
    // approximation of it.
    const { readFileSync, existsSync } = await import("node:fs");
    const { dirname, join, resolve: resolvePath } = await import("node:path");
    const root = join(import.meta.dirname, "..", "..", "src");

    const importsOf = (file: string): string[] => {
      const text = readFileSync(file, "utf8");
      const out: string[] = [];
      for (const m of text.matchAll(/^\s*import\s[^'"]*from\s+["']([^"']+)["']/gm)) out.push(m[1]!);
      for (const m of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push(m[1]!);
      // A DYNAMIC import is deferred, but it still reaches: a shell that
      // awaits it has the authority in its bundle either way.
      for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
      return out;
    };

    const reached: string[] = [];
    const seen = new Set<string>();
    const queue = [join(root, "resolve.ts")];
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      reached.push(file.slice(root.length + 1).replace(/\\/g, "/"));
      for (const spec of importsOf(file)) {
        if (!spec.startsWith(".")) continue; // a package or a builtin, not our graph
        const asTs = resolvePath(dirname(file), spec.replace(/\.js$/, ".ts"));
        if (existsSync(asTs)) queue.push(asTs);
      }
    }

    // The authority, its store bindings, and every host adapter. A shell
    // that wants the merge must be able to take it without any of them.
    const forbidden = reached.filter(
      (rel) => rel === "index.ts" || rel.startsWith("store/") || rel.startsWith("host-"),
    );
    expect(forbidden, `@fivesqd/worldos/resolve reaches the core via: ${forbidden.join(", ")}`).toEqual([]);

    // A guard that reached nothing would pass the assertion above while
    // proving nothing — this is the calibration that keeps it honest.
    expect(reached, "the graph walk found nothing").toContain("core/merge.ts");
  });

  it("is reachable as its own entry point", async () => {
    // The subpath export §2.2 names. A shell should not have to know the
    // internal path, and the package should not be able to move the file
    // without noticing that it was a published surface.
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8"),
    ) as { exports?: Record<string, unknown> };
    expect(pkg.exports).toBeDefined();
    expect(Object.keys(pkg.exports!)).toContain("./resolve");
  });
});
