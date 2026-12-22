// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin host end to end (`worldos-plugin-hosting.md`).
 *
 * Every plugin here is a REAL child process running the BUILT runner from
 * `dist/`, because "a plugin starts, gets its context and answers" is a
 * claim about what a deployed host does, and an in-process fake shares its
 * assumptions with the code under test. The `process:binary` plugin is a
 * script that speaks MQTT itself, following the wire convention with no
 * TypeScript bus underneath: it stands in for the Luanti proxy's Go plugin.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createWorldOS } from "../../src/index.js";
import { createProcessHost, type ProcessHost } from "../../src/host-process/index.js";
import { startPluginHost, type PluginHost, type PluginHostOptions, type PluginLogEntry } from "../../src/host-process/plugins/index.js";
import type { MutationEvent } from "../../src/types.js";
import { DIST, buildFresh } from "../support/built.js";

const RUNNER = join(DIST, "host-process", "plugins", "runner.js");
const MQTT = pathToFileURL(createRequire(import.meta.url).resolve("mqtt")).href;

beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Booted {
  dir: string;
  host: ProcessHost;
  ph: PluginHost;
  logs: PluginLogEntry[];
  events: MutationEvent[];
}

function world(): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-plugins-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function boot(dir: string, opts: Partial<PluginHostOptions> = {}): Promise<Booted> {
  const host = await createProcessHost({ dir, syncAttached: false, store: "json" });
  const events: MutationEvent[] = [];
  host.onPublish((e) => void events.push(e));
  const wos = createWorldOS(host);
  const logs: PluginLogEntry[] = [];
  const ph = await startPluginHost({
    dir,
    wos,
    store: host.store,
    runner: RUNNER,
    log: (e) => void logs.push(e),
    restart: { initialMs: 50, maxMs: 200 },
    stopGraceMs: 1000,
    ...opts,
  });
  cleanup.push(async () => {
    await ph.stop();
    await host.close();
  });
  return { dir, host, ph, logs, events };
}

function nodePlugin(dir: string, name: string, code: string, extra: { scopes?: string[]; runtime?: string; config?: unknown; manifestName?: string; settings?: object } = {}): void {
  const folder = join(dir, "plugins", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.mjs"), code);
  writeFileSync(
    join(folder, "plugin.json"),
    JSON.stringify({ name: extra.manifestName ?? name, version: "0.1.0", entry: "./main.mjs", runtime: extra.runtime ?? "process:node", scopes: extra.scopes ?? [] }),
  );
  if (extra.config !== undefined || extra.settings) {
    writeFileSync(join(dir, "plugins", `${name}.config.json`), JSON.stringify({ ...(extra.settings ?? {}), ...(extra.config !== undefined ? { config: extra.config } : {}) }));
  }
}

const ECHO = `
export async function start(ctx) {
  ctx.log.info("echo up", { config: ctx.config });
  ctx.bus.handle("echo/ask", (body) => ({ echoed: body, config: ctx.config }));
}`;

/** The polyglot stand-in: MQTT and the §6 convention, nothing from WorldOS. */
function binaryPlugin(dir: string, name: string): void {
  const folder = join(dir, "plugins", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "raw.mjs"),
    `
import mqtt from ${JSON.stringify(MQTT)};
import { randomBytes } from "node:crypto";
let line = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  line += d;
  const nl = line.indexOf("\\n");
  if (nl >= 0 && !globalThis.started) { globalThis.started = true; run(JSON.parse(line.slice(0, nl))); }
});
process.stdin.on("end", () => process.exit(0));
const id = () => BigInt("0x" + randomBytes(16).toString("hex")).toString(36);
function run(start) {
  const me = start.bus.username.replace(/:/g, "-");
  const c = mqtt.connect(start.bus.url, { clientId: start.bus.username, username: start.bus.username, password: start.bus.password, reconnectPeriod: 0 });
  const waiting = new Map();
  c.on("connect", () => {
    c.subscribe(["wos/reply/" + me + "/+", "wos/host/stop/" + start.name, "raw/relay"], () => {
      c.publish("wos/host/ready/" + start.name, JSON.stringify({ body: null }));
    });
  });
  c.on("message", (topic, payload) => {
    const m = JSON.parse(payload.toString());
    if (topic.startsWith("wos/reply/")) { waiting.get(m.id)?.(m); waiting.delete(m.id); return; }
    if (topic === "wos/host/stop/" + start.name) { c.publish(m.reply_to, JSON.stringify({ id: m.id, ok: true, body: null }), () => process.exit(0)); return; }
    if (topic === "raw/relay") {
      const ask = id();
      waiting.set(ask, (r) => c.publish(m.reply_to, JSON.stringify({ id: m.id, ok: true, body: { relayed: r.body, from: "raw" } })));
      c.publish("echo/ask", JSON.stringify({ id: ask, reply_to: "wos/reply/" + me + "/" + ask, body: m.body }));
    }
  });
}
`,
  );
  const node = process.execPath;
  let entry: string;
  if (process.platform === "win32") {
    entry = "./plugin.cmd";
    writeFileSync(join(folder, "plugin.cmd"), `@"${node}" "%~dp0raw.mjs"\r\n`);
  } else {
    entry = "./plugin.sh";
    writeFileSync(join(folder, "plugin.sh"), `#!/bin/sh\nexec "${node}" "$(dirname "$0")/raw.mjs"\n`);
    chmodSync(join(folder, "plugin.sh"), 0o755);
  }
  writeFileSync(join(folder, "plugin.json"), JSON.stringify({ name, version: "0.1.0", entry, runtime: "process:binary", scopes: [] }));
}

describe("loading and running (#516 test 1)", () => {
  it("starts a process:node plugin from its manifest, with its config, logging, answering", async () => {
    const dir = world();
    nodePlugin(dir, "echo", ECHO, { config: { greeting: "hi" } });
    const b = await boot(dir);
    await b.ph.waitFor("echo", "running", 15_000);
    const op = await b.ph.client();
    await expect(op.request("echo/ask", { n: 1 }, 5000)).resolves.toEqual({ echoed: { n: 1 }, config: { greeting: "hi" } });
    expect(b.logs).toContainEqual(expect.objectContaining({ plugin: "echo", level: "info", msg: "echo up", detail: { config: { greeting: "hi" } } }));
  });

  it("carries one plugin's request to another and its reply back", async () => {
    const dir = world();
    nodePlugin(dir, "echo", ECHO);
    nodePlugin(
      dir,
      "asker",
      `export async function start(ctx) { ctx.bus.handle("asker/go", (body) => ctx.bus.request("echo/ask", body, 5000)); }`,
    );
    const b = await boot(dir);
    await b.ph.waitFor("echo", "running", 15_000);
    await b.ph.waitFor("asker", "running", 15_000);
    const op = await b.ph.client();
    await expect(op.request("asker/go", { via: "asker" }, 5000)).resolves.toEqual({ echoed: { via: "asker" }, config: {} });
  });

  it("runs the plugin in its own data folder", async () => {
    const dir = world();
    nodePlugin(dir, "pwd", `import { writeFileSync } from "node:fs"; export function start() { writeFileSync("here.txt", process.cwd()); }`);
    const b = await boot(dir);
    await b.ph.waitFor("pwd", "running", 15_000);
    expect(existsSync(join(dir, "plugin-data", "pwd", "here.txt"))).toBe(true);
  });
});

describe("a plugin in another language (#516 test 3)", () => {
  it("asks and answers a process:node plugin through the wire convention alone", async () => {
    const dir = world();
    nodePlugin(dir, "echo", ECHO);
    binaryPlugin(dir, "raw");
    const b = await boot(dir);
    await b.ph.waitFor("echo", "running", 15_000);
    await b.ph.waitFor("raw", "running", 15_000).catch((e) => {
      throw new Error(`${e.message}
${JSON.stringify(b.logs, null, 1)}`);
    });
    const op = await b.ph.client();
    await expect(op.request("raw/relay", { n: 7 }, 5000)).resolves.toEqual({ relayed: { echoed: { n: 7 }, config: {} }, from: "raw" });
    void b.logs;
  });
});

describe("writes through the front door (#516 test 4)", () => {
  const record = { prefab_ref: "cube", transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } } };
  const writer = `export async function start(ctx) {
    ctx.bus.handle("w/put", (b) => ctx.world.put(b.path, b.record));
    ctx.bus.handle("w/snap", () => ctx.world.snapshot());
    ctx.bus.handle("w/take", () => ctx.world.take("entities/a"));
  }`;

  it("authorizes a plugin's put by its manifest scopes, persists and publishes it", async () => {
    const dir = world();
    nodePlugin(dir, "w", writer, { scopes: ["placement"] });
    const b = await boot(dir);
    await b.ph.waitFor("w", "running", 15_000);
    const op = await b.ph.client();
    const ack = (await op.request("w/put", { path: "entities/a", record }, 5000)) as { seq: number };
    expect(ack.seq).toBeGreaterThan(0);
    const row = await b.host.store.placement("a");
    expect(row?.writer).toMatch(/^plugin:w:[a-z0-9]+$/);
    expect(b.events.some((e) => e.kind === "placement-put" && e.id === "a")).toBe(true);
    const snap = (await op.request("w/snap", {}, 5000)) as { placements: Array<{ id: string }> };
    expect(snap.placements.map((p) => p.id)).toContain("a");
  });

  it("refuses a write the plugin's scopes do not cover", async () => {
    const dir = world();
    nodePlugin(dir, "w", writer, { scopes: [] });
    const b = await boot(dir);
    await b.ph.waitFor("w", "running", 15_000);
    const op = await b.ph.client();
    await expect(op.request("w/put", { path: "entities/a", record }, 5000)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await b.host.store.placement("a")).toBeUndefined();
  });

  it("answers UNSUPPORTED for leases", async () => {
    const dir = world();
    nodePlugin(dir, "w", writer, { scopes: ["placement"] });
    const b = await boot(dir);
    await b.ph.waitFor("w", "running", 15_000);
    const op = await b.ph.client();
    await expect(op.request("w/take", {}, 5000)).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });
});

describe("grants follow the manifests (#516 test 5)", () => {
  it("withdraws a scope removed from the manifest, and a deleted plugin's grants, at the next start", async () => {
    const dir = world();
    nodePlugin(dir, "w", ECHO, { scopes: ["placement"] });
    nodePlugin(dir, "gone", ECHO, { scopes: ["placement"] });
    const first = await boot(dir);
    await first.ph.waitFor("w", "running", 15_000);
    const principals = async (h: ProcessHost) => (await h.store.grants()).map((g) => `${g.principal}/${g.scope}`).sort();
    expect(await principals(first.host)).toEqual(["open-world/placement", "plugin:gone/placement", "plugin:w/placement"]);
    for (const c of cleanup.splice(cleanup.length - 1)) await c();

    nodePlugin(dir, "w", ECHO, { scopes: [] });
    rmSync(join(dir, "plugins", "gone"), { recursive: true });
    const second = await boot(dir);
    await second.ph.waitFor("w", "running", 15_000);
    expect(await principals(second.host)).toEqual(["open-world/placement"]);
  });
});

describe("supervision (#516 test 6)", () => {
  it("restarts a crashed plugin with backoff, and stops at the budget", async () => {
    const dir = world();
    nodePlugin(dir, "crash", `import { appendFileSync } from "node:fs"; export function start() { appendFileSync("starts.txt", "x"); setTimeout(() => process.exit(3), 20); }`);
    const b = await boot(dir, { restart: { initialMs: 20, maxMs: 40, budget: 3 } });
    await b.ph.waitFor("crash", "failed", 20_000);
    expect(readFileSync(join(dir, "plugin-data", "crash", "starts.txt"), "utf8")).toBe("xxx");
  });

  it("restarts a plugin killed from outside", async () => {
    const dir = world();
    nodePlugin(dir, "victim", `import { appendFileSync } from "node:fs"; export function start() { appendFileSync("pid.txt", process.pid + "\\n"); }`);
    const b = await boot(dir);
    await b.ph.waitFor("victim", "running", 15_000);
    const first = Number(readFileSync(join(dir, "plugin-data", "victim", "pid.txt"), "utf8").trim());
    process.kill(first, "SIGKILL");
    await b.ph.waitFor("victim", "crashed", 10_000);
    await b.ph.waitFor("victim", "running", 15_000);
    const pids = readFileSync(join(dir, "plugin-data", "victim", "pid.txt"), "utf8").trim().split("\n");
    expect(pids.length).toBe(2);
  });

  it("stops a plugin over the bus, calling its stop()", async () => {
    const dir = world();
    nodePlugin(dir, "polite", `import { writeFileSync } from "node:fs"; export function start() {} export function stop() { writeFileSync("stopped.txt", "yes"); }`);
    const b = await boot(dir);
    await b.ph.waitFor("polite", "running", 15_000);
    await b.ph.stop();
    expect(readFileSync(join(dir, "plugin-data", "polite", "stopped.txt"), "utf8")).toBe("yes");
    expect(b.ph.state("polite")).toBe("stopped");
  });

  it("kills a plugin that ignores the stop, with its child processes", async () => {
    const dir = world();
    nodePlugin(
      dir,
      "stubborn",
      `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
       export function start() {
         const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
         writeFileSync("pids.txt", process.pid + " " + kid.pid);
       }
       export function stop() { return new Promise(() => {}); }`,
    );
    const b = await boot(dir, { stopGraceMs: 300 });
    await b.ph.waitFor("stubborn", "running", 15_000);
    const pids = readFileSync(join(dir, "plugin-data", "stubborn", "pids.txt"), "utf8").trim().split(" ").map(Number);
    await b.ph.stop();
    await pause(500);
    for (const pid of pids) expect(alive(pid), `pid ${pid} survived the stop`).toBe(false);
  });

  it("ends a runner whose stdin closes, so it cannot outlive its host", async () => {
    const dir = world();
    nodePlugin(dir, "echo", ECHO);
    const b = await boot(dir);
    await b.ph.waitFor("echo", "running", 15_000);
    // A second runner on the same broker, started by hand with a credential of its own.
    const cred = b.ph.broker.issue("orphan");
    const child = spawn(process.execPath, [RUNNER], { cwd: dir, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    child.stdin.write(JSON.stringify({ name: "orphan", entry: join(dir, "plugins", "echo", "main.mjs"), config: {}, bus: { url: b.ph.busUrl, ...cred }, launch: "x1" }) + "\n");
    await pause(1500);
    child.stdin.end();
    await expect(Promise.race([exited, pause(5000).then(() => "still running")])).resolves.not.toBe("still running");
  });
});

describe("a bad manifest (#516 test 8)", () => {
  it("stops only that plugin, and says why", async () => {
    const dir = world();
    nodePlugin(dir, "echo", ECHO);
    nodePlugin(dir, "mismatch", ECHO, { manifestName: "other" });
    nodePlugin(dir, "tsplugin", ECHO, { runtime: "ts" });
    nodePlugin(dir, "badscope", ECHO, { scopes: ["owner"] });
    const b = await boot(dir);
    await b.ph.waitFor("echo", "running", 15_000);
    const refused = Object.fromEntries(b.ph.refused().map((r) => [r.name, r.reason]));
    expect(Object.keys(refused).sort()).toEqual(["badscope", "mismatch", "tsplugin"]);
    expect(refused.tsplugin).toMatch(/not supported by this host yet/);
    expect(refused.mismatch).toMatch(/name/);
    expect(refused.badscope).toMatch(/scope/);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
