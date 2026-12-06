// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Where a served world's plugin bus listens. By default it listens on loopback only. A world whose plugins
 * run in containers beside it names other addresses in `worldos.config.json` (`bus.binds`): a planet's Luanti
 * proxy, in its own container, reaches the bus by the WorldOS container's name, which loopback never answers.
 *
 * Against the BUILT server, as the other served-world tests are.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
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

function world(config?: object): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-bus-binds-"));
  dirs.push(dir);
  const folder = join(dir, "plugins", "echo");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.mjs"), `export function start(ctx) { ctx.bus.handle("echo/ask", (b) => b); }`);
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "echo", version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
  if (config) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  return dir;
}

/** One of this machine's own addresses that is not loopback: what another container would dial. */
const outward = Object.values(networkInterfaces())
  .flat()
  .find((a) => a && a.family === "IPv4" && !a.internal)?.address;

/** Whether a TCP connection to `host:port` is accepted. */
function reaches(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    s.setTimeout(3000);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
    s.once("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

describe.skipIf(!outward)("a served world's plugin bus", () => {
  it("listens on loopback only when the world names no binds", async () => {
    const { serveFloor } = (await import(HTTP)) as typeof import("../../src/host-process/http.js");
    const server = await serveFloor({ dir: world(), store: "json" });
    try {
      const port = server.plugins!.broker.port;
      expect(await reaches("127.0.0.1", port)).toBe(true);
      expect(await reaches(outward!, port)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("listens where worldos.config.json's bus.binds says, and its plugins still reach it", async () => {
    const { serveFloor } = (await import(HTTP)) as typeof import("../../src/host-process/http.js");
    const server = await serveFloor({ dir: world({ bus: { binds: ["0.0.0.0"] } }), store: "json" });
    try {
      const port = server.plugins!.broker.port;
      expect(await reaches(outward!, port)).toBe(true);
      await server.plugins!.waitFor("echo", "running", 15_000);
      const op = await server.plugins!.client();
      await expect(op.request("echo/ask", { hi: 1 }, 5000)).resolves.toEqual({ hi: 1 });
    } finally {
      await server.close();
    }
  });
});
