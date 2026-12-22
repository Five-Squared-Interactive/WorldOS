// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The served world runs its plugins (`worldos-plugin-hosting.md` §1;
 * detailed design §2.0: the process host "runs the plugin runtime"), and a
 * world without plugins pays nothing for them: the broker and the MQTT
 * client are loaded only when a `plugins/` folder exists, the same rule
 * the process host holds for `node:sqlite`.
 *
 * Against the BUILT server, because the runner a served world starts is the
 * one beside the built module.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DIST, buildFresh } from "../support/built.js";

const HTTP = pathToFileURL(join(DIST, "host-process", "http.js")).href;

beforeAll(() => buildFresh(), 120_000);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function world(withPlugin: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-floor-plugins-"));
  dirs.push(dir);
  if (withPlugin) {
    const folder = join(dir, "plugins", "echo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "main.mjs"), `export function start(ctx) { ctx.bus.handle("echo/ask", (b) => b); }`);
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "echo", version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
  }
  return dir;
}

/** Every bare (non-`node:`) specifier a fresh process resolves while running `body`. */
function packagesLoadedBy(body: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "wos-plugin-eager-"));
  dirs.push(dir);
  const script = join(dir, "probe.mjs");
  writeFileSync(
    script,
    [
      'import { registerHooks } from "node:module";',
      "const seen = [];",
      "registerHooks({ resolve(spec, ctx, next) { seen.push(spec); return next(spec, ctx); } });",
      body,
      'console.log("SPECS " + JSON.stringify(seen.filter((s) => !s.startsWith("node:") && !s.startsWith(".") && !s.startsWith("file:"))));',
      "process.exit(0);",
    ].join("\n"),
  );
  const out = execFileSync(process.execPath, [script], { encoding: "utf8", stdio: "pipe", windowsHide: true });
  const line = out.split("\n").find((l) => l.startsWith("SPECS "));
  expect(line, `no SPECS line:\n${out}`).toBeDefined();
  return JSON.parse(line!.slice(6)) as string[];
}

describe("a served world and its plugins", () => {
  it("starts the plugins of a world that has them, and stops them on close", async () => {
    const { serveFloor } = (await import(HTTP)) as typeof import("../../src/host-process/http.js");
    const server = await serveFloor({ dir: world(true), store: "json" });
    expect(server.plugins).toBeDefined();
    await server.plugins!.waitFor("echo", "running", 15_000);
    const op = await server.plugins!.client();
    await expect(op.request("echo/ask", { hi: 1 }, 5000)).resolves.toEqual({ hi: 1 });
    await server.close();
    expect(server.plugins!.state("echo")).toBe("stopped");
  });

  it("loads no broker and no MQTT client for a world without plugins", () => {
    const loaded = packagesLoadedBy(`
      const { serveFloor } = await import(${JSON.stringify(HTTP)});
      const s = await serveFloor({ dir: ${JSON.stringify(world(false))}, store: "json" });
      if (s.plugins !== undefined) throw new Error("a world without plugins got a plugin host");
      await s.close();
    `);
    // The next test is this one's positive control: the same probe does see aedes.
    expect(loaded).not.toContain("aedes");
    expect(loaded).not.toContain("mqtt");
  });

  it("does load them for a world with plugins (the gate's positive control)", () => {
    const loaded = packagesLoadedBy(`
      const { serveFloor } = await import(${JSON.stringify(HTTP)});
      const s = await serveFloor({ dir: ${JSON.stringify(world(true))}, store: "json" });
      await s.close();
    `);
    expect(loaded).toContain("aedes");
  });
});
