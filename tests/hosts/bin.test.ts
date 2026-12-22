// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * The operator's entry: `worldos serve --worlds <dir>` starts the
 * multi-world host from the built package, prints where it listens, and
 * answers for a world directory made under the root.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tableRecord } from "../floor/fixture.js";

const BIN = join(import.meta.dirname, "..", "..", "bin", "worldos.mjs");
const DIST = join(import.meta.dirname, "..", "..", "dist", "host-process", "worlds.js");

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanup.reverse()) c();
  cleanup = [];
});

describe("worldos serve --worlds", () => {
  it.skipIf(!existsSync(DIST))("serves every world under a directory from the built package, and says where", async () => {
    const root = mkdtempSync(join(tmpdir(), "worldos-bin-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "garden", "assets"), { recursive: true });
    const child = spawn(process.execPath, [BIN, "serve", "--worlds", root, "--port", "0", "--store", "json"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    cleanup.push(() => void child.kill());
    const line = await new Promise<string>((ok, fail) => {
      let out = "";
      child.stdout.on("data", (d) => {
        out += String(d);
        const m = /at (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (m) ok(m[1]!);
      });
      child.stderr.on("data", (d) => fail(new Error(String(d))));
      child.on("exit", (code) => fail(new Error(`exited ${code}: ${out}`)));
    });
    expect(line).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(`${line}/garden/entities`)).json()).toMatchObject({ world_seq: 0, placements: [] });
    expect((await fetch(`${line}/attic/entities`)).status).toBe(404);
  });

  it.skipIf(!existsSync(DIST))("--limit-writes-per-minute caps every world's writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "worldos-bin-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "garden", "assets"), { recursive: true });
    writeFileSync(join(root, "garden", "assets", "bench.glb"), "");
    const child = spawn(process.execPath, [BIN, "serve", "--worlds", root, "--port", "0", "--store", "json", "--limit-writes-per-minute", "1"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    cleanup.push(() => void child.kill());
    const url = await new Promise<string>((ok, fail) => {
      let out = "";
      child.stdout.on("data", (d) => {
        out += String(d);
        const m = /at (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
        if (m) ok(m[1]!);
      });
      child.stderr.on("data", (d) => fail(new Error(String(d))));
      child.on("exit", (code) => fail(new Error(`exited ${code}: ${out}`)));
    });
    const put = (id: string) =>
      fetch(`${url}/garden/entities/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(tableRecord("assets/bench.glb")) });
    expect((await put("a")).status).toBe(200);
    expect((await put("b")).status).toBe(429);
  });

  it("a limit that is not a non-negative number is a usage error, not a silent default", async () => {
    const child = spawn(process.execPath, [BIN, "serve", "--worlds", tmpdir(), "--limit-plugins", "lots"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const [code, err] = await new Promise<[number | null, string]>((ok) => {
      let e = "";
      child.stderr.on("data", (d) => (e += String(d)));
      child.on("exit", (c) => ok([c, e]));
    });
    expect(code).toBe(2);
    expect(err).toMatch(/--limit-plugins takes a non-negative number/);
  });
});
