// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The colocation mechanism itself.
 *
 * Two properties, and neither is provable from inside a colocated test:
 *
 *  1. A `.test.ts` under `src/` is COLLECTED. A test cannot assert its
 *     own collection — if the `include` drops `src/**`, that test simply
 *     never runs, and a suite that never runs it is green.
 *  2. It is NOT BUILT. A `.test.ts` in `dist/` would ship test code to
 *     consumers and drag vitest into the published module graph.
 *
 * So this file lives in `tests/`, where it is collected by the pattern
 * that has always worked, and checks on the other one's behalf.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COLOCATION_PROOF } from "../src/colocation.test.js";

const PKG = join(import.meta.dirname, "..");

describe("tests colocated with the source are collected (#177 step 1)", () => {
  it("vitest lists the file under src/ among the tests it will run", () => {
    // Asked of vitest itself, rather than inferred from the config: the
    // config is the thing under test, and re-reading it here would only
    // assert that a string in the test equals a string in the config.
    const out = execFileSync(
      process.execPath,
      [join(PKG, "node_modules", "vitest", "vitest.mjs"), "list", "--filesOnly"],
      { cwd: PKG, encoding: "utf8", stdio: "pipe", windowsHide: true },
    );
    const listed = out.split("\n").map((l) => l.trim().replace(/\\/g, "/"));
    expect(
      listed.some((l) => l.endsWith("src/colocation.test.ts")),
      `vitest does not collect src/**/*.test.ts. Listed:\n${out}`,
    ).toBe(true);
  });

  it("the colocated module really loaded", () => {
    // Belt to the braces above: `list` proves collection, an import
    // proves the file is loadable under the same resolution the suite
    // uses.
    expect(COLOCATION_PROOF).toBe("src-colocated-test-ran");
  });
});

describe("colocated tests never reach the build output (#177 step 1)", () => {
  it("a FRESH build into a clean directory emits no test code", () => {
    // Build into a scratch outDir rather than inspecting `dist/`.
    //
    // **tsc does not remove stale outputs.** A `dist/` left by any
    // earlier build — one made before the exclude existed, say, which
    // emitted `colocation.test.d.ts` — survives the next build, so a scan
    // of `dist/` passes or fails depending on history.
    //
    // Scanning `dist/` would assert a property of a DIRECTORY, which any
    // earlier build can dirty, while claiming to assert a property of
    // the BUILD. A clean outDir is the difference.
    const out = mkdtempSync(join(tmpdir(), "wos-build-"));
    try {
      execFileSync(
        process.execPath,
        [join(PKG, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json", "--outDir", out],
        { cwd: PKG, encoding: "utf8", stdio: "pipe", windowsHide: true },
      );
      const emitted: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) walk(full);
          else emitted.push(full.slice(out.length + 1).replace(/\\/g, "/"));
        }
      };
      walk(out);
      expect(emitted.length, "the build emitted nothing — the check would be vacuous").toBeGreaterThan(0);
      expect(
        emitted.filter((f) => /\.test\.(js|d\.ts)$/.test(f)),
        "test code was emitted by the build",
      ).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("tsc is configured to exclude them, so a fresh build cannot regress", () => {
    // The build check above proves what tsc DID once. This proves the
    // rule it will follow next time, without paying for another build.
    const shown = execFileSync(
      process.execPath,
      [join(PKG, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json", "--showConfig"],
      { cwd: PKG, encoding: "utf8", stdio: "pipe", windowsHide: true },
    );
    const config = JSON.parse(shown) as { exclude?: string[]; files?: string[] };
    const excluded = (config.exclude ?? []).some((e) => e.replace(/\\/g, "/").includes("*.test.ts"));
    // `--showConfig` resolves `include`/`exclude` into a concrete file
    // list, so the surest check is that the colocated test is not in it.
    const files = (config.files ?? []).map((f) => f.replace(/\\/g, "/"));
    const leaked = files.filter((f) => /\.test\.ts$/.test(f));
    expect(leaked, "tsc would compile a colocated test").toEqual([]);
    expect(excluded || files.length > 0, "tsconfig did not resolve").toBe(true);
  });
});
