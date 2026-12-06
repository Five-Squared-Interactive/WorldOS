// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Plugins under one process serving many worlds: a world's plugin count is
 * limited, and one world's plugin crashing in a loop leaves another world's
 * plugin and HTTP answering. Every plugin is a real child process running the
 * built runner.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openWorld, type OpenWorld } from "../../src/host-process/http.js";
import { serveWorlds } from "../../src/host-process/worlds.js";
import { DIST, buildFresh } from "../support/built.js";

const RUNNER = join(DIST, "host-process", "plugins", "runner.js");
beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function plugin(worldDir: string, name: string, code: string): void {
  const folder = join(worldDir, "plugins", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.mjs"), code);
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name, version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
}
const ECHO = `export async function start(ctx) { ctx.bus.handle("echo/ask", (body) => ({ echoed: body })); }`;
/** A plugin that comes up, then exits `afterMs` later: a crash loop under the supervisor. */
const crash = (afterMs: number) => `export async function start() { setTimeout(() => process.exit(1), ${afterMs}); }`;

function root(): string {
  const r = mkdtempSync(join(tmpdir(), "worlds-plugins-"));
  cleanup.push(() => rmSync(r, { recursive: true, force: true }));
  return r;
}

/** Serves `dir`, keeping each opened world so a test can reach its plugins. */
async function serveCapturing(dir: string, extra: Record<string, unknown> = {}) {
  const opened = new Map<string, OpenWorld>();
  const server = await serveWorlds({
    dir,
    store: "json",
    pluginRunner: RUNNER,
    pluginLog: () => {},
    ...extra,
    open: async (d: string, o: Parameters<typeof openWorld>[1]) => {
      const w = await openWorld(d, o);
      opened.set(d.slice(d.replace(/\\/g, "/").lastIndexOf("/") + 1), w);
      return w;
    },
  });
  cleanup.push(() => server.close());
  return { server, opened };
}

describe("a world's plugin count is limited", () => {
  it("plugins past the world's limit are not started, and say why; the world serves", async () => {
    const r = root();
    const garden = join(r, "garden");
    mkdirSync(join(garden, "assets"), { recursive: true });
    writeFileSync(join(garden, "worldos.config.json"), JSON.stringify({ limits: { plugins: 1 } }));
    plugin(garden, "alpha", ECHO);
    plugin(garden, "beta", ECHO);
    const { server, opened } = await serveCapturing(r);
    expect((await fetch(`${server.url}/garden/entities`)).status).toBe(200);
    const ph = opened.get("garden")!.plugins!;
    await ph.waitFor("alpha", "running", 15_000);
    expect(ph.state("beta")).toBeUndefined();
    expect(ph.refused()).toEqual([{ name: "beta", reason: expect.stringMatching(/limit/) }]);
  }, 60_000);
});

// A crash-looping plugin is "running" for a while on every launch, between
// coming up and exiting, and on a busy machine that while grows. So the test
// waits for the crashes themselves rather than reading the state at one
// moment; the slow case has a launch that outlasts the steady checks.
describe.each([
  ["exits at once", 20],
  ["takes a while to exit", 3000],
])("one world's plugin crashing in a loop (it %s)", (_label, afterMs) => {
  it("leaves another world's plugin answering on its bus and its HTTP answering", async () => {
    const r = root();
    for (const id of ["garden", "loft"]) mkdirSync(join(r, id, "assets"), { recursive: true });
    plugin(join(r, "garden"), "flaky", crash(afterMs));
    plugin(join(r, "loft"), "steady", ECHO);
    const { server, opened } = await serveCapturing(r);
    expect((await fetch(`${server.url}/garden/entities`)).status).toBe(200);
    expect((await fetch(`${server.url}/loft/entities`)).status).toBe(200);
    const loft = opened.get("loft")!.plugins!;
    const garden = opened.get("garden")!.plugins!;
    await loft.waitFor("steady", "running", 15_000);
    await garden.waitFor("flaky", "crashed", 20_000);
    const bus = await loft.client();
    for (let i = 0; i < 5; i += 1) {
      await pause(300);
      expect(await bus.request("echo/ask", { i }, 5_000)).toEqual({ echoed: { i } });
      expect((await fetch(`${server.url}/loft/entities`)).status).toBe(200);
    }
    // The loop went round: restarted after its crash, and crashed again.
    await garden.waitFor("flaky", "running", 20_000);
    await garden.waitFor("flaky", "crashed", 20_000);
  }, 60_000);
});
