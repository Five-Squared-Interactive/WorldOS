// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * A graceful stop of the BUILT host, as a child process: what `docker stop`
 * does to it.
 *
 * Two triggers reach the same stop. SIGTERM is the one a container
 * sends; it runs only where a signal can be handled, because on Windows
 * `process.kill(pid, "SIGTERM")` ends the child outright. The `shutdown`
 * message over an IPC channel works on every platform, so the sequence
 * itself is tested everywhere.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createProcessHost } from "../../src/host-process/index.js";
import { tableRecord } from "../floor/fixture.js";
import { buildFresh } from "../support/built.js";

const BIN = join(import.meta.dirname, "..", "..", "bin", "worldos.mjs");
const BOUND_MS = 8_000;

beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** A world directory with a palette file and one plugin whose stop() takes `stopMs` and leaves a mark. */
function worldWithPlugin(stopMs: number): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-shutdown-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", "bench.glb"), "");
  const folder = join(dir, "plugins", "keeper");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "main.mjs"),
    `import { writeFileSync } from "node:fs";
let ctx;
export async function start(c) { ctx = c; }
export async function stop() {
  ctx.log.info("keeper stopping");
  await new Promise((r) => setTimeout(r, ${stopMs}));
  writeFileSync("stopped", String(Date.now()));
}
`,
  );
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name: "keeper", version: "0.1.0", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
  return dir;
}

interface Host {
  child: ChildProcess;
  url: string;
  out: () => string;
  exited: Promise<{ code: number | null; at: number; markerAtExit: boolean }>;
}

async function start(dir: string): Promise<Host> {
  const child = spawn(process.execPath, [BIN, "serve", dir, "--port", "0", "--shutdown-timeout-ms", String(BOUND_MS)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  cleanup.push(() => {
    if (child.exitCode === null) child.kill();
  });
  let out = "";
  child.stderr!.on("data", (d) => (out += String(d)));
  const exited = new Promise<{ code: number | null; at: number; markerAtExit: boolean }>((ok) =>
    child.once("exit", (code) => ok({ code, at: Date.now(), markerAtExit: existsSync(join(dir, "plugin-data", "keeper", "stopped")) })),
  );
  const url = await new Promise<string>((ok, fail) => {
    child.stdout!.on("data", (d) => {
      out += String(d);
      const m = /at (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) ok(m[1]!);
    });
    void exited.then(({ code }) => fail(new Error(`exited ${code}: ${out}`)));
  });
  return { child, url, out: () => out, exited };
}

/** Until the host answers ready: its plugin has started. */
async function ready(url: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const r = await fetch(`${url}/readyz`).catch(() => null);
    if (r?.status === 200) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("the host never became ready");
}

type Trigger = { name: string; skip: boolean; send: (child: ChildProcess) => void };
const TRIGGERS: Trigger[] = [
  // Windows has no SIGTERM a Node child can handle: kill() there terminates.
  { name: "SIGTERM", skip: process.platform === "win32", send: (c) => void c.kill("SIGTERM") },
  { name: "the shutdown message", skip: false, send: (c) => void c.send("shutdown") },
];

for (const trigger of TRIGGERS) {
  describe(`a graceful stop on ${trigger.name}`, () => {
    it.skipIf(trigger.skip)("keeps every acknowledged write, refuses every write after it with 503, and exits 0 within the bound", async () => {
      const dir = worldWithPlugin(1500);
      const host = await start(dir);
      await ready(host.url);

      const acked: string[] = [];
      const afterStop: Array<number | "gone"> = [];
      const unexpected: string[] = [];
      let n = 0;
      let signalled = false;
      const writer = async () => {
        for (;;) {
          const id = `w${(n += 1)}`;
          const sentAfter = signalled && host.out().includes("worldos: stopping");
          let status: number;
          try {
            const r = await fetch(`${host.url}/entities/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(tableRecord("assets/bench.glb")) });
            status = r.status;
            await r.arrayBuffer();
          } catch {
            if (sentAfter) afterStop.push("gone");
            return;
          }
          if (status === 200) acked.push(id);
          if (sentAfter) afterStop.push(status);
          else if (status !== 200 && status !== 503) unexpected.push(`${id}: ${status}`);
        }
      };
      const writers = [writer(), writer(), writer()];
      while (acked.length < 20) await new Promise((r) => setTimeout(r, 10));

      const sentAt = Date.now();
      signalled = true;
      trigger.send(host.child);
      const exit = await host.exited;
      await Promise.all(writers);

      expect(unexpected).toEqual([]);
      expect(exit.code).toBe(0);
      expect(exit.at - sentAt).toBeLessThan(BOUND_MS);
      expect(afterStop.filter((s) => s !== "gone").length).toBeGreaterThan(0);
      expect(afterStop.filter((s) => s !== 503 && s !== "gone")).toEqual([]);

      // The stop checkpointed the store: the database file alone, copied as
      // a backup copies it, holds every write that was acknowledged.
      const copy = mkdtempSync(join(tmpdir(), "wos-shutdown-copy-"));
      cleanup.push(() => rmSync(copy, { recursive: true, force: true }));
      copyFileSync(join(dir, "world.db"), join(copy, "world.db"));
      const alone = await createProcessHost({ dir: copy, store: "sqlite" });
      const inCopy = new Set((await alone.store.placements()).map((p) => p.id));
      await alone.close();
      expect(acked.filter((id) => !inCopy.has(id))).toEqual([]);

      // And after a restart, the host serves every one of them.
      const again = await start(dir);
      const snapshot = (await (await fetch(`${again.url}/entities`)).json()) as { placements: Array<{ id: string }> };
      const served = new Set(snapshot.placements.map((p) => p.id));
      expect(acked.filter((id) => !served.has(id))).toEqual([]);
      again.child.send("shutdown");
      await again.exited;
    }, 60_000);

    it.skipIf(trigger.skip)("stops the plugin through the supervisor before the host exits", async () => {
      const dir = worldWithPlugin(200);
      const host = await start(dir);
      await ready(host.url);
      trigger.send(host.child);
      const exit = await host.exited;
      expect(exit.code).toBe(0);
      expect(host.out()).toMatch(/\[keeper\] info: keeper stopping/);
      expect(exit.markerAtExit).toBe(true);
      expect(Number(readFileSync(join(dir, "plugin-data", "keeper", "stopped"), "utf8"))).toBeLessThanOrEqual(exit.at);
    }, 60_000);
  });
}
