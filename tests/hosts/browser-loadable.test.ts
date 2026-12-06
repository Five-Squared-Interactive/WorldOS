// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Everything a TAB imports must be loadable in a tab.
 *
 * A `node:` import reached indirectly — say `node:fs` through a store
 * module that also holds a file-backed storage — fails in a browser
 * before a line of it runs, leaving the tab host unusable in the only
 * place it exists for, while every Node test stays green.
 *
 * This walks the static import graph from each browser-reachable entry
 * and fails on any `node:` builtin. It is not a substitute for loading
 * the thing in a browser — nothing is — but it turns a defect that
 * needed a manual probe into one the suite catches.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");

/** Entries a browser reaches: the core, the tab host, the merge library. */
const BROWSER_ENTRIES = ["index.ts", "host-worker/index.ts", "resolve.ts"];

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  // Static imports only. A dynamic import() is deferred and can be
  // platform-guarded; a static one is resolved before the module body
  // runs, which is what makes it fatal in a browser.
  for (const m of text.matchAll(/^\s*import\s[^'"]*from\s+["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push(m[1]!);
  return out;
}

function walk(entry: string): { files: string[]; builtins: Array<{ file: string; spec: string }> } {
  const seen = new Set<string>();
  const builtins: Array<{ file: string; spec: string }> = [];
  const queue = [join(SRC, entry)];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);

    for (const spec of importsOf(file)) {
      if (spec.startsWith("node:")) {
        builtins.push({ file: file.slice(SRC.length + 1), spec });
        continue;
      }
      if (!spec.startsWith(".")) continue; // a bare package is the bundler's problem
      const resolved = resolvePath(dirname(file), spec).replace(/\.js$/, ".ts");
      queue.push(resolved);
    }
  }
  return { files: [...seen], builtins };
}

describe("the browser-reachable graph imports no Node builtin", () => {
  for (const entry of BROWSER_ENTRIES) {
    it(`${entry} loads without a Node runtime`, () => {
      const { builtins } = walk(entry);
      expect(
        builtins.map((b) => `${b.file} imports ${b.spec}`),
        `a static \`node:\` import anywhere in this graph makes ${entry} fail to load ` +
          `in a browser, before any of its code runs — which is how the worker host ` +
          `shipped unusable in a tab with every test green`,
      ).toEqual([]);
    });
  }

  it("still reaches the store, so the check is not vacuous", () => {
    // If the traversal silently stopped at the first file, the assertion
    // above would pass for a graph of one module and prove nothing.
    const { files } = walk("host-worker/index.ts");
    expect(files.some((f) => f.endsWith("json-store.ts"))).toBe(true);
  });

  it("lets the PROCESS host keep its filesystem", () => {
    // The rule is about what a browser reaches, not a ban. The process
    // host binds `node:fs` and should — that is what it is for.
    const { builtins } = walk("host-process/index.ts");
    expect(builtins.length).toBeGreaterThan(0);
  });
});
