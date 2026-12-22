// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The dependency-free Floor stays dependency-free.
 *
 * The process host has a SQLite binding, and the Floor asks for JSON by
 * name, citing §3.2 — "SQLite is the upgrade, not the floor." A STATIC
 * import of `openSqliteStore` would load `node:sqlite` whenever the
 * process host module loads, JSON Floor included, and the demo would
 * print an ExperimentalWarning about a feature it does not use.
 *
 * Nothing would break: Node has the builtin, and no browser loads
 * `host-process`. But `openSqliteStore`'s own module doc claims the
 * binding is "confined behind `PlacementsStore`, which is precisely what
 * that interface is for", and a static import is not confinement. It is
 * the same SHAPE as a platform import reached through a module that does
 * not need it — which, in the browser host, is fatal.
 *
 * These assert what actually happens at RUNTIME, in a child process, over
 * the BUILT package. The sibling `browser-loadable.test.ts` reads the
 * static import graph, which is the right instrument for "can this even
 * load in a browser"; it is the wrong one here, because a dynamic import
 * is invisible to it and the question is whether the module gets pulled
 * in at all.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DIST, ensureBuilt } from "../support/built.js";

let dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/**
 * Run `body` in a fresh Node process and report every `node:` builtin it
 * RESOLVED, via `module.registerHooks`.
 *
 * Not a grep, and not a match on Node's ExperimentalWarning text: the
 * first cannot see a dynamic import and the second is a string Node is
 * free to reword. The resolve hook is the loader itself answering.
 */
function builtinsLoadedBy(body: string): string[] {
  ensureBuilt();
  const dir = mkdtempSync(join(tmpdir(), "wos-eager-"));
  dirs.push(dir);
  const script = join(dir, "probe.mjs");
  writeFileSync(
    script,
    [
      'import { registerHooks } from "node:module";',
      "const seen = [];",
      "registerHooks({",
      "  resolve(spec, ctx, next) { seen.push(spec); return next(spec, ctx); },",
      "});",
      body,
      'console.log("SPECS " + JSON.stringify(seen.filter((s) => s.startsWith("node:"))));',
    ].join("\n"),
    "utf8",
  );

  const out = execFileSync(process.execPath, [script], { encoding: "utf8", stdio: "pipe", windowsHide: true });
  const line = out.split("\n").find((l) => l.startsWith("SPECS "));
  expect(line, `probe printed no SPECS line. stdout:\n${out}`).toBeDefined();
  return JSON.parse(line!.slice(6)) as string[];
}

const HOST = JSON.stringify(pathToFileURL(join(DIST, "host-process", "index.js")).href);

describe("importing the process host does not load node:sqlite (#170)", () => {
  it("pulls in no SQLite for a module that has merely been imported", async () => {
    const builtins = builtinsLoadedBy(`await import(${HOST});`);
    expect(builtins, "the module graph is empty — the probe is not working").toContain("node:fs");
    expect(builtins).not.toContain("node:sqlite");
  });
});

describe("a JSON-store Floor never loads SQLite (#170)", () => {
  it("opens, writes and reads with no SQLite anywhere in the process", async () => {
    // The Floor's actual shape: §3.2's permitted substitution, asked for
    // by name. If asking for JSON still drags SQLite in, the substitution
    // buys nothing it was chosen for.
    const builtins = builtinsLoadedBy(`
      const { createProcessHost } = await import(${HOST});
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "floor-json-"));
      const host = await createProcessHost({ dir, store: "json" });
      await host.store.commit((tx) => tx.setMeta("probe", "1"));
      await host.close();
    `);
    expect(builtins).toContain("node:fs");
    expect(builtins).not.toContain("node:sqlite");
  });
});

describe("the gate can tell the difference (#170)", () => {
  it("DOES see node:sqlite when a sqlite-store host is opened", async () => {
    // The positive control, and it is the assertion that keeps the two
    // above honest: a probe that silently recorded nothing would pass
    // them both while proving nothing at all.
    const builtins = builtinsLoadedBy(`
      const { createProcessHost } = await import(${HOST});
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const dir = mkdtempSync(join(tmpdir(), "floor-sqlite-"));
      const host = await createProcessHost({ dir, store: "sqlite" });
      await host.close();
    `);
    expect(builtins).toContain("node:sqlite");
  });
});
