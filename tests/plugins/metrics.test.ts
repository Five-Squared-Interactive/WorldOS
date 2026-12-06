// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A world's plugins, as an operator sees them through the meter: how often
 * each plugin is restarted after a crash, and how many messages its bus
 * carries, by the class of topic they travel on. Both are scoped with the
 * world, like every other count.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Meter } from "../../src/index.js";
import { openWorld, type OpenWorld } from "../../src/host-process/http.js";
import { serveWorlds } from "../../src/host-process/worlds.js";
import { DIST, buildFresh } from "../support/built.js";

const RUNNER = join(DIST, "host-process", "plugins", "runner.js");
beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

type Attrs = Record<string, string | number>;
const adds: Array<{ name: string; value: number; attrs: Attrs }> = [];
const meter: Meter = {
  createCounter: (name) => ({ add: (value, attrs = {}) => void adds.push({ name, value, attrs }) }),
  createHistogram: () => ({ record: () => {} }),
};

function plugin(worldDir: string, name: string, code: string): void {
  const folder = join(worldDir, "plugins", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.mjs"), code);
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name, version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
}
const ECHO = `export async function start(ctx) { ctx.bus.handle("echo/ask", (body) => ({ echoed: body })); }`;
const CRASH = `export async function start() { setTimeout(() => process.exit(1), 20); }`;

async function serveCapturing(dir: string) {
  const opened = new Map<string, OpenWorld>();
  const server = await serveWorlds({
    dir,
    store: "json",
    pluginRunner: RUNNER,
    pluginLog: () => {},
    meter,
    open: async (d: string, o: Parameters<typeof openWorld>[1]) => {
      const w = await openWorld(d, o);
      opened.set(d.slice(d.replace(/\\/g, "/").lastIndexOf("/") + 1), w);
      return w;
    },
  });
  cleanup.push(() => server.close());
  return { server, opened };
}

describe("a world's plugins, through the meter", () => {
  it("counts each restart after a crash, for that plugin in that world", async () => {
    adds.length = 0;
    const r = mkdtempSync(join(tmpdir(), "worlds-plugin-metrics-"));
    cleanup.push(() => rmSync(r, { recursive: true, force: true }));
    mkdirSync(join(r, "garden", "assets"), { recursive: true });
    plugin(join(r, "garden"), "flaky", CRASH);
    const { server, opened } = await serveCapturing(r);
    expect((await fetch(`${server.url}/garden/entities`)).status).toBe(200);
    const garden = opened.get("garden")!.plugins!;
    await garden.waitFor("flaky", "crashed", 20_000);
    await garden.waitFor("flaky", "running", 20_000);
    const restarts = adds.filter((a) => a.name === "worldos.plugin.restarts");
    expect(restarts.length).toBeGreaterThan(0);
    expect(restarts[0]).toEqual({ name: "worldos.plugin.restarts", value: 1, attrs: { world: "garden", plugin: "flaky" } });
  }, 60_000);

  it("counts the messages its bus carries by topic class", async () => {
    adds.length = 0;
    const r = mkdtempSync(join(tmpdir(), "worlds-plugin-metrics-"));
    cleanup.push(() => rmSync(r, { recursive: true, force: true }));
    mkdirSync(join(r, "loft", "assets"), { recursive: true });
    plugin(join(r, "loft"), "steady", ECHO);
    const { server, opened } = await serveCapturing(r);
    expect((await fetch(`${server.url}/loft/entities`)).status).toBe(200);
    const loft = opened.get("loft")!.plugins!;
    await loft.waitFor("steady", "running", 15_000);
    const bus = await loft.client();
    for (let i = 0; i < 3; i += 1) expect(await bus.request("echo/ask", { i }, 5_000)).toEqual({ echoed: { i } });
    const echo = adds.filter((a) => a.name === "worldos.bus.messages" && a.attrs["topic_class"] === "echo");
    expect(echo.length).toBeGreaterThanOrEqual(3);
    expect(echo[0]!.attrs).toEqual({ world: "loft", topic_class: "echo" });
  }, 60_000);
});
