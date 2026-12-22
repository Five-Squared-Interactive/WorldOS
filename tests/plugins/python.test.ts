// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `process:python` plugins: their own environment, the Python runner, and
 * the sample, end to end against a real `serveFloor`.
 *
 * These tests need a Python 3.11 or later on the machine, and say so by
 * failing: a host that claims to run Python plugins is not shown to by a
 * suite that skipped.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { startBroker } from "../../src/host-process/plugins/broker.js";
import { discoverPlugins } from "../../src/host-process/plugins/manifest.js";
import { setupPythonPlugins, venvDir, venvPython } from "../../src/host-process/plugins/python-env.js";
import { buildFresh, PKG } from "../support/built.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { post, serve, worldDir, type Served } from "./served.js";

const SAMPLE = join(PKG, "examples", "plugins", "py-sample");
const RUNNER_PY = join(PKG, "python", "runner.py");

let issuer: TestIssuer;
beforeAll(async () => {
  buildFresh();
  issuer = await startIssuer();
}, 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A world directory holding the Python sample, with or without its environment. */
function world(o: { setup?: boolean; main?: string; requirements?: string } = {}): string {
  const dir = worldDir(cleanup);
  cpSync(SAMPLE, join(dir, "plugins", "py-sample"), { recursive: true });
  if (o.main !== undefined) writeFileSync(join(dir, "plugins", "py-sample", "main.py"), o.main);
  if (o.requirements !== undefined) writeFileSync(join(dir, "plugins", "py-sample", "requirements.txt"), o.requirements);
  if (o.setup !== false) {
    const made = setupPythonPlugins(dir);
    expect(made, JSON.stringify(made)).toEqual([{ name: "py-sample", ok: true, detail: "environment made" }]);
  }
  return dir;
}

describe("this machine can run the Python tests", () => {
  it("has a Python 3.11 or later", () => {
    const found = ["python3", "python", "py"].some((p) => spawnSync(p, ["-c", "import sys, venv; sys.exit(0 if sys.version_info >= (3, 11) else 1)"], { stdio: "ignore", windowsHide: true }).status === 0);
    expect(found, "no python3, python or py on PATH: these tests cannot run here, and must not pass by being skipped").toBe(true);
  });
});

describe("a Python plugin's manifest and environment", () => {
  it("is refused with no environment, naming the command that makes one, and the other plugins still load", () => {
    const dir = world({ setup: false });
    mkdirSync(join(dir, "plugins", "other"), { recursive: true });
    writeFileSync(join(dir, "plugins", "other", "main.mjs"), "export function start() {}");
    writeFileSync(join(dir, "plugins", "other", "plugin.json"), JSON.stringify({ name: "other", version: "1", entry: "./main.mjs", runtime: "process:node", scopes: [] }));
    const found = discoverPlugins(dir);
    expect(found.plugins.map((p) => p.name)).toEqual(["other"]);
    expect(found.refused).toHaveLength(1);
    expect(found.refused[0]!.reason).toMatch(/no Python environment yet/);
    expect(found.refused[0]!.reason).toContain(`worldos plugins setup ${dir}`);
  });

  it("loads once its environment is made", () => {
    const found = discoverPlugins(world());
    expect(found.refused).toEqual([]);
    expect(found.plugins[0]!.manifest.runtime).toBe("process:python");
    expect(found.plugins[0]!.manifest.requests).toHaveProperty("whoami");
  });

  it("is refused when its requirements changed since the environment was made", () => {
    const dir = world();
    writeFileSync(join(dir, "plugins", "py-sample", "requirements.txt"), "requests==2.32.0\n");
    const found = discoverPlugins(dir);
    expect(found.plugins).toEqual([]);
    expect(found.refused[0]!.reason).toMatch(/requirements changed/);
    expect(found.refused[0]!.reason).toContain("worldos plugins setup");
  });

  it("is refused when its environment was never finished", () => {
    const dir = world();
    rmSync(join(venvDir(dir, "py-sample"), "worldos-requirements.sha256"));
    expect(discoverPlugins(dir).refused[0]!.reason).toMatch(/not finished/);
  });

  it("serve never makes an environment: the plugin is refused and nothing is created", async () => {
    const dir = world({ setup: false });
    const s = await serve(cleanup, { dir, plugins: {} });
    expect(s.server.plugins!.names()).toEqual([]);
    expect(s.server.plugins!.refused().map((r) => r.name)).toEqual(["py-sample"]);
    expect(existsSync(venvDir(dir, "py-sample"))).toBe(false);
    expect((await post(`${s.server.url}/plugins/py-sample/whoami`, null)).status).toBe(404);
  });
});

describe("worldos plugins setup", () => {
  it("makes the environment in a fresh directory, with nothing in it that could have come from a network", () => {
    const dir = world();
    const python = venvPython(venvDir(dir, "py-sample"));
    expect(existsSync(python)).toBe(true);
    // No pip was put in it, so nothing was or can be installed: an environment for a plugin with no requirements is made offline.
    expect(spawnSync(python, ["-I", "-m", "pip", "--version"], { stdio: "ignore", windowsHide: true }).status).not.toBe(0);
    const prefix = spawnSync(python, ["-I", "-c", "import sys; print(sys.prefix != sys.base_prefix)"], { encoding: "utf8", windowsHide: true });
    expect(prefix.stdout.trim()).toBe("True");
    expect(setupPythonPlugins(dir)).toEqual([{ name: "py-sample", ok: true, detail: "already set up" }]);
  });

  it("runs from the command line, and says what it did", () => {
    const dir = world({ setup: false });
    const out = spawnSync(process.execPath, [join(PKG, "bin", "worldos.mjs"), "plugins", "setup", dir], { encoding: "utf8", windowsHide: true });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toMatch(/py-sample: environment made/);
    expect(discoverPlugins(dir).refused).toEqual([]);
  });

  it("exits 1 and says why when an environment cannot be made", () => {
    const dir = world({ setup: false });
    const out = spawnSync(process.execPath, [join(PKG, "bin", "worldos.mjs"), "plugins", "setup", dir, "--python", join(dir, "no-such-python")], { encoding: "utf8", windowsHide: true });
    expect(out.status).toBe(1);
    expect(out.stdout + out.stderr).toMatch(/no Python 3\.11 or later was found/);
  });
});

const owned = () => ({ identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] }, owner: `${issuer.url}#alice` });
const pass = (sub: string) => ({ authorization: `Bearer ${issuer.token(sub)}` });

describe("the Python sample, end to end", () => {
  it("becomes ready and answers a verb with the host's principal", async () => {
    const s = await serve(cleanup, { dir: world(), config: owned(), plugins: {} });
    expect(s.server.plugins!.state("py-sample")).toBe("running");
    // The plugin is running once it is ready; its log line travels separately and may land a moment later.
    const up = (l: { plugin?: string; level?: string; msg?: string }) => l.plugin === "py-sample" && l.level === "info" && l.msg === "the Python sample is up";
    for (let i = 0; i < 40 && !s.logs.some(up); i++) await pause(100);
    expect(s.logs.some(up)).toBe(true);
    const anonymous = await post(`${s.server.url}/plugins/py-sample/whoami`, { principal: "forged" });
    expect(await anonymous.json()).toEqual({ principal: null, scopes: [], body: { principal: "forged" } });
    const alice = await post(`${s.server.url}/plugins/py-sample/whoami`, [1, "two"], pass("alice"));
    expect(await alice.json()).toEqual({ principal: `${issuer.url}#alice`, scopes: ["owner", "palette", "placement"], body: [1, "two"] });
  });

  it("reads the snapshot, publishes a file whose bytes match, and tells visitors", async () => {
    const s = await serve(cleanup, { dir: world(), config: owned(), plugins: {} });
    const res = await post(`${s.server.url}/plugins/py-sample/report`, null, pass("alice"));
    expect(res.status).toBe(200);
    const got = (await res.json()) as { placements: number; file: string; n: number };
    expect(got.placements).toBe(0);
    expect(got.file).toMatch(/^assets\/plugins\/py-sample\/[0-9a-f]{64}\.json$/);
    const file = await fetch(`${s.server.url}/${got.file}`);
    expect(file.headers.get("content-type")).toBe("application/json");
    expect(await file.json()).toEqual({ placements: 0, world_seq: 0 });
    const topic = (await (await fetch(`${s.server.url}/plugins/py-sample/topics/report`)).json()) as { n: number; body: unknown };
    expect(topic).toEqual({ n: got.n, body: { placements: 0, file: got.file } });
  });

  it("holds data for visitors, replaced in place, and refuses what is not bytes", async () => {
    const dir = world({
      main: `
def start(ctx):
    def hold(request):
        body = request["body"]
        try:
            what = bytes([body["fill"]]) * body["bytes"] if "bytes" in body else body["what"]
            return {"status": 200, "body": ctx.data.put(body["name"], what)}
        except Exception as e:
            return {"status": 500, "body": {"code": getattr(e, "code", None), "kind": type(e).__name__}}
    ctx.requests.handle("whoami", hold)
`,
    });
    const manifest = join(dir, "plugins", "py-sample", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), data: { "near-shade": { who: "reader" } } }));
    const s = await serve(cleanup, { dir, plugins: {} });
    const hold = async (body: object) => {
      const res = await post(`${s.server.url}/plugins/py-sample/whoami`, body);
      return { status: res.status, body: await res.json() };
    };
    const held = async () => {
      const res = await fetch(`${s.server.url}/plugins/py-sample/data/near-shade`);
      return { type: res.headers.get("content-type"), bytes: Buffer.from(await res.arrayBuffer()) };
    };
    expect(await hold({ name: "near-shade", bytes: 1024, fill: 7 })).toEqual({ status: 200, body: { size: 1024 } });
    const first = await held();
    expect(first.type).toBe("application/octet-stream");
    expect(first.bytes.equals(Buffer.alloc(1024, 7))).toBe(true);
    expect(await hold({ name: "near-shade", bytes: 8, fill: 9 })).toEqual({ status: 200, body: { size: 8 } });
    expect((await held()).bytes.equals(Buffer.alloc(8, 9))).toBe(true);
    expect(await hold({ name: "near-shade", what: "text" })).toEqual({ status: 500, body: { code: null, kind: "TypeError" } });
    expect(await hold({ name: "far", bytes: 4, fill: 1 })).toEqual({ status: 500, body: { code: "FORBIDDEN", kind: "BusError" } });
    expect(await hold({ name: "near-shade", bytes: 8 * 1024 * 1024 + 1, fill: 1 })).toEqual({ status: 500, body: { code: "INVALID_RECORD", kind: "BusError" } });
    // The refusals left what was held, and the plugin running.
    expect((await held()).bytes.equals(Buffer.alloc(8, 9))).toBe(true);
  }, 60_000);

  it("becomes ready and answers when its code asks about standard input, as it is loaded and later in a handler", async () => {
    // What a library may do as it is imported (numpy does on Windows): ask about standard input. The runner
    // watches standard input to know when its host has gone, and must not leave a read waiting on it, or on
    // Windows the question waits too and the plugin never finishes loading.
    const touch = `
import os
import sys

def touch_stdin():
    # Each asks the system about standard input itself. On Windows such a question waits behind a read already
    # waiting on the same pipe, however long that read waits.
    os.close(os.dup(0))
    os.fstat(0)
    os.isatty(0)
    sys.stdin.isatty()
    try:
        sys.stdin.buffer.flush()
    except Exception:
        pass
    return sys.stdin.closed
`;
    const dir = world({
      main: `${touch}
touch_stdin()

def start(ctx):
    def whoami(request):
        return {"status": 200, "body": {"closed": touch_stdin()}}
    ctx.requests.handle("whoami", whoami)
`,
    });
    const s = await serve(cleanup, { dir, plugins: {} });
    expect(s.server.plugins!.state("py-sample")).toBe("running");
    for (let i = 0; i < 3; i++) {
      const res = await post(`${s.server.url}/plugins/py-sample/whoami`, null);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ closed: false });
    }
    // It still leaves when its host does.
    await s.server.close();
    expect(s.server.plugins!.state("py-sample")).toBe("stopped");
  }, 60_000);

  it("stops politely", async () => {
    const s = await serve(cleanup, { dir: world(), plugins: {} });
    const began = Date.now();
    await s.server.close();
    expect(s.server.plugins!.state("py-sample")).toBe("stopped");
    const stopping = (l: { plugin?: string; msg?: string }) => l.plugin === "py-sample" && l.msg === "the Python sample is stopping";
    for (let i = 0; i < 40 && !s.logs.some(stopping); i++) await pause(100);
    expect(s.logs.some(stopping)).toBe(true);
    expect(Date.now() - began).toBeLessThan(4000);
  });

  it("is killed after the grace period when it ignores the stop", async () => {
    const stubborn = `
import time
def start(ctx):
    ctx.requests.handle("whoami", lambda r: {"status": 200, "body": "here"})
def stop():
    time.sleep(60)
`;
    const dir = world({ main: stubborn });
    writeFileSync(join(dir, "plugins", "py-sample.config.json"), JSON.stringify({ stopGraceMs: 700 }));
    const s = await serve(cleanup, { dir, plugins: {} });
    expect((await post(`${s.server.url}/plugins/py-sample/whoami`, null)).status).toBe(200);
    const began = Date.now();
    await s.server.close();
    expect(s.server.plugins!.state("py-sample")).toBe("stopped");
    expect(Date.now() - began).toBeGreaterThanOrEqual(600);
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it("exits when its standard input closes", async () => {
    const dir = world();
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const ready = new Promise<void>((ok) => broker.onReady((name) => name === "py-sample" && ok()));
    const child = spawn(venvPython(venvDir(dir, "py-sample")), ["-I", "-u", RUNNER_PY], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    cleanup.push(() => void child.kill());
    const exited = new Promise<number | null>((ok) => child.once("exit", (code) => ok(code)));
    child.stdin.write(`${JSON.stringify({ name: "py-sample", entry: join(dir, "plugins", "py-sample", "main.py"), config: {}, bus: { url: broker.url, ...broker.issue("py-sample") }, launch: "l1" })}\n`);
    await ready;
    child.stdin.end();
    expect(await Promise.race([exited, pause(5000).then(() => "still running")])).toBe(0);
  });
});

const WHERE = `
import sys
def start(ctx):
    ctx.requests.handle("where", lambda r: {"status": 200, "body": {"prefix": sys.prefix, "base_prefix": sys.base_prefix, "path": sys.path, "isolated": bool(sys.flags.isolated)}})
`;

describe("the samples tell visitors nothing about the machine", () => {
  it("the Python sample has no verb that describes its interpreter or its paths", async () => {
    const manifest = JSON.parse(readFileSync(join(SAMPLE, "plugin.json"), "utf8")) as { requests: Record<string, unknown> };
    expect(Object.keys(manifest.requests).sort()).toEqual(["report", "wait", "whoami"]);
    const source = readFileSync(join(SAMPLE, "main.py"), "utf8");
    expect(source).not.toMatch(/sys.(prefix|path|base_prefix|executable)/);
  });
});

describe("a Python plugin runs in its own environment", () => {
  it("imports only from it, with the PATH stripped and PYTHONPATH poisoned", async () => {
    // The plugin under test says where it runs from; the sample itself tells visitors no such thing.
    const dir = world({ main: WHERE });
    const manifestFile = join(dir, "plugins", "py-sample", "plugin.json");
    writeFileSync(manifestFile, JSON.stringify({ ...(JSON.parse(readFileSync(manifestFile, "utf8")) as object), requests: { where: { who: "reader" } } }));
    const poison = mkdtempSync(join(tmpdir(), "wos-poison-"));
    cleanup.push(() => rmSync(poison, { recursive: true, force: true }));
    // A module the runner itself imports: were PYTHONPATH honoured, the runner would not start at all.
    writeFileSync(join(poison, "json.py"), "raise RuntimeError('imported from PYTHONPATH')\n");
    const empty = mkdtempSync(join(tmpdir(), "wos-nopath-"));
    cleanup.push(() => rmSync(empty, { recursive: true, force: true }));
    const saved = { PATH: process.env.PATH, Path: process.env.Path, PYTHONPATH: process.env.PYTHONPATH, PYTHONHOME: process.env.PYTHONHOME };
    cleanup.push(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    // No Python is reachable by name. Windows keeps its own tools, which stopping a plugin's process tree needs.
    const stripped = process.platform === "win32" ? `${empty};${join(process.env.SystemRoot ?? "C:\\Windows", "System32")}` : empty;
    delete process.env.Path;
    process.env.PATH = stripped;
    process.env.PYTHONPATH = poison;
    expect(spawnSync("python", ["--version"], { stdio: "ignore", windowsHide: true }).status).not.toBe(0);

    const s: Served = await serve(cleanup, { dir, plugins: {} });
    const where = (await (await post(`${s.server.url}/plugins/py-sample/where`, null)).json()) as { prefix: string; base_prefix: string; path: string[]; isolated: boolean };
    const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    expect(same(where.prefix, venvDir(dir, "py-sample")), `sys.prefix is ${where.prefix}`).toBe(true);
    expect(same(where.prefix, where.base_prefix)).toBe(false);
    expect(where.isolated).toBe(true);
    expect(where.path.some((p) => same(p, poison))).toBe(false);
  });

  it("imports only from it even when the operator passes PYTHONPATH on to the plugin", async () => {
    // The host hands a plugin few of its own variables, so a poisoned PYTHONPATH in the host's environment
    // never arrives. An operator can name it for a plugin, though, and then only the way the interpreter is
    // started keeps it out. The poison is a module the runner itself imports: were it honoured, the plugin
    // would not start at all.
    const dir = world({ main: WHERE });
    const manifestFile = join(dir, "plugins", "py-sample", "plugin.json");
    writeFileSync(manifestFile, JSON.stringify({ ...(JSON.parse(readFileSync(manifestFile, "utf8")) as object), requests: { where: { who: "reader" } } }));
    writeFileSync(join(dir, "plugins", "py-sample.config.json"), JSON.stringify({ env: ["PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME"] }));
    const poison = mkdtempSync(join(tmpdir(), "wos-poison-"));
    cleanup.push(() => rmSync(poison, { recursive: true, force: true }));
    writeFileSync(join(poison, "json.py"), "raise RuntimeError('imported from PYTHONPATH')\n");
    writeFileSync(join(poison, "sitecustomize.py"), "raise RuntimeError('sitecustomize from PYTHONPATH')\n");
    const saved = process.env.PYTHONPATH;
    process.env.PYTHONPATH = poison;
    cleanup.push(() => {
      if (saved === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = saved;
    });

    const s: Served = await serve(cleanup, { dir, plugins: {} });
    expect(s.server.plugins!.state("py-sample")).toBe("running");
    const res = await post(`${s.server.url}/plugins/py-sample/where`, null);
    expect(res.status).toBe(200);
    const where = (await res.json()) as { prefix: string; path: string[]; isolated: boolean };
    const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
    expect(where.path.some((p) => same(p, poison))).toBe(false);
    // Nor is the folder the runner lives in on its path, as it would be for a script started the usual way.
    expect(where.path.some((p) => same(p, join(PKG, "python")))).toBe(false);
    expect(same(where.prefix, venvDir(dir, "py-sample"))).toBe(true);
  });
});

describe("a slow handler does not stall the plugin", () => {
  it("answers a second verb while the first sleeps two seconds", async () => {
    const s = await serve(cleanup, { dir: world(), plugins: {} });
    const began = Date.now();
    const slow = post(`${s.server.url}/plugins/py-sample/wait`, { seconds: 2 });
    await pause(200);
    const quick = await post(`${s.server.url}/plugins/py-sample/whoami`, "quick");
    const quickAt = Date.now() - began;
    expect(quick.status).toBe(200);
    expect(quickAt).toBeLessThan(1500);
    expect((await slow).status).toBe(200);
    expect(Date.now() - began).toBeGreaterThanOrEqual(1900);
  });
});
