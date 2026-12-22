// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Build the package on demand, for the tests that must exercise `dist/`.
 *
 * Two gates need the BUILT artifact rather than the sources, for the same
 * reason: tests that never import from `dist/` let a broken import path
 * in the built output survive a green suite.
 *
 *   - the recovery gate, because durability is a property of what a
 *     deployed process does with a file;
 *   - the eager-import gate, because "does not load at runtime" is
 *     answerable only by loading it.
 *
 * Extracted here so the two cannot drift into two different ideas of what
 * "built" means.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const PKG = join(import.meta.dirname, "..", "..");
export const DIST = join(PKG, "dist");

/** Entry points every consumer of `DIST` relies on existing. */
const REQUIRED = ["index.js", join("host-process", "index.js"), join("host-process", "sqlite-store.js")];

export function ensureBuilt(): void {
  if (REQUIRED.every((f) => existsSync(join(DIST, f)))) return;
  execFileSync(
    process.execPath,
    [join(PKG, "node_modules", "typescript", "bin", "tsc"), "-p", join(PKG, "tsconfig.json")],
    { cwd: PKG, stdio: "pipe", windowsHide: true },
  );
}

/**
 * Build now, whatever is already in `dist/`. The plugin tests spawn the
 * built runner, and a stale `dist/` would test yesterday's runner against
 * today's host.
 */
export function buildFresh(): void {
  execFileSync(
    process.execPath,
    [join(PKG, "node_modules", "typescript", "bin", "tsc"), "-p", join(PKG, "tsconfig.json")],
    { cwd: PKG, stdio: "pipe", windowsHide: true },
  );
}
