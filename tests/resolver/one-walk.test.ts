// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Traversal exists in exactly ONE place.
 *
 * This is not defensive padding. `$prefab` walking is easy to implement
 * twice — once for the write path's seed, once for the shell's resolve —
 * with two different lookup strategies.
 *
 * Two walks do not announce themselves: both pass every behavioural test,
 * because each is individually correct. They diverge later, quietly, when
 * one gains a guard the other does not — which for a cycle guard means a
 * hang on one code path and not the other.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");

/** Every `.ts` under `src/`, with its text. */
function sources(): Array<{ path: string; rel: string; text: string }> {
  const out: Array<{ path: string; rel: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".ts")) {
        out.push({ path: full, rel: full.slice(SRC.length + 1).replace(/\\/g, "/"), text: readFileSync(full, "utf8") });
      }
    }
  };
  walk(SRC);
  return out;
}

describe("only one module follows a `parent` edge (#173 test 4)", () => {
  it("names `.parent` nowhere but the walker and the type that declares it", async () => {
    // Reading `doc.parent` IS the walk. A second reader is a second
    // traversal even when it is three lines long, and three lines is
    // exactly the size the last two were.
    const allowed = new Set(["core/chain.ts", "types.ts"]);
    const offenders: string[] = [];

    for (const file of sources()) {
      if (allowed.has(file.rel)) continue;
      for (const [i, line] of file.text.split("\n").entries()) {
        const code = line.replace(/\/\/.*$/, "");
        if (/\.parent\b|\["parent"\]|\bparent:/.test(code)) {
          offenders.push(`${file.rel}:${i + 1}  ${line.trim()}`);
        }
      }
    }

    expect(offenders, "a second `$prefab` traversal has appeared").toEqual([]);
  });

  it("has both call sites reach the SAME walker", async () => {
    // The authority's seed path (§3.3) and the shell's resolve both need
    // a chain. They must not each grow one.
    const byRel = new Map(sources().map((f) => [f.rel, f.text]));
    for (const caller of ["index.ts", "resolve.ts"]) {
      const text = byRel.get(caller);
      expect(text, `${caller} is missing`).toBeDefined();
      expect(text!, `${caller} does not use the shared walker`).toMatch(
        /from\s+["']\.(\/core)?\/chain\.js["']/,
      );
    }
  });
});
