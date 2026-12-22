// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * On Windows a process with no console that starts a console program gets
 * a new console window for it, on the operator's screen. A host that runs
 * plugins would open one per plugin, and one more for everything a plugin
 * starts. These checks hold the options that prevent it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeSpawnOptions } from "../../src/host-process/plugins/supervisor.js";

const PKG = join(import.meta.dirname, "..", "..");

describe("a plugin's process opens no console window", () => {
  it("on Windows it is given a hidden console of its own, and is not detached from every console", () => {
    // Detached, a process has no console at all, and whatever it starts next is given a visible one: a Python
    // environment's launcher starts the real interpreter that way. A hidden console is inherited instead.
    expect(runtimeSpawnOptions("win32")).toEqual({ windowsHide: true, detached: false });
  });

  it("elsewhere it leads its own process group, so the whole tree can be ended at once", () => {
    for (const platform of ["linux", "darwin"] as const) expect(runtimeSpawnOptions(platform)).toEqual({ windowsHide: true, detached: true });
  });
});

describe("nothing the host or its samples start opens a console window", () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "node_modules" || name === "legacy" ? [] : sources(path);
      return /\.(ts|mjs|js)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
    });

  it("every process the package starts is started hidden", () => {
    const starts = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(/g;
    const seen: string[] = [];
    for (const file of [...sources(join(PKG, "src")), ...sources(join(PKG, "bin")), ...sources(join(PKG, "examples"))]) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(starts)) {
        // The call, to the end of the line its statement ends on.
        const rest = text.slice(m.index);
        const call = rest.slice(0, rest.search(/[;{]\s*$/m) + 1);
        seen.push(file);
        expect(/windowsHide: true|,\s*opts\)|\.\.\.opts\b/.test(call), `${file}: ${call.slice(0, 120)}`).toBe(true);
      }
    }
    // The supervisor, the Python environment and the sample that runs a program are all among them.
    for (const name of ["supervisor.ts", "python-env.ts", join("job-runner", "main.mjs")]) expect(seen.some((f) => f.endsWith(name)), name).toBe(true);
  });

  it("the options the supervisor's launches share are the hidden ones", () => {
    const text = readFileSync(join(PKG, "src", "host-process", "plugins", "supervisor.ts"), "utf8");
    expect(text).toMatch(/const opts: SpawnOptions = \{[^}]*\.\.\.runtimeSpawnOptions\(process\.platform\)/);
  });

  it("the Python runner starts no process of its own", () => {
    // Were it to, each start would need CREATE_NO_WINDOW on Windows. It has none to give that to.
    for (const file of [join(PKG, "python", "runner.py"), join(PKG, "examples", "plugins", "py-sample", "main.py")]) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\bsubprocess\b|\bos\.system\b|\bos\.popen\b|\bos\.spawn|\bos\.exec/);
    }
  });
});
