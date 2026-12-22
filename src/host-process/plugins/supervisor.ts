// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * One plugin's process, across its launches (`worldos-plugin-hosting.md`
 * §4.1, §5, §7): start it, read its logs, notice it is ready, restart it
 * when it crashes, and stop it.
 *
 * - The start line, secrets included, goes on stdin, never in the
 *   environment, and stdin stays open: the runner exits when it closes.
 * - It is set apart from the host (`runtimeSpawnOptions`): a process group
 *   of its own on Linux and macOS, so the whole tree can be killed; a
 *   hidden console of its own on Windows, so a console Ctrl+C does not
 *   reach every plugin at once and read as N crashes, and neither the
 *   plugin nor anything it starts opens a window.
 * - The polite stop goes over the bus, because a Node child on Windows
 *   receives no SIGTERM it can handle. After the grace period the whole
 *   tree is killed: the process group, or `taskkill /T` on Windows.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import type { PluginBroker } from "./broker.js";
import type { BusClient } from "./bus-client.js";
import type { LoadedPlugin } from "./manifest.js";
import type { RestartPolicy } from "./restart-policy.js";
import { venvDir, venvPython } from "./python-env.js";
import type { StartLine } from "./runner.js";
import { newId, topics } from "./wire.js";

export type PluginState = "starting" | "running" | "stopping" | "stopped" | "crashed" | "failed";

export interface PluginLogEntry {
  plugin: string;
  level: string;
  msg: string;
  detail?: unknown;
}

export interface SupervisorDeps {
  broker: PluginBroker;
  hostClient: () => Promise<BusClient>;
  runner: string;
  /** The `process:python` runner, and the world directory its plugins' environments are kept under. */
  pythonRunner: string;
  worldDir: string;
  dataDir: string;
  policy: RestartPolicy;
  log: (e: PluginLogEntry) => void;
  onState: (state: PluginState) => void;
  startTimeoutMs: number;
  stopGraceMs: number;
}

export class PluginProcess {
  state: PluginState = "stopped";
  launch = "";
  private child: ChildProcess | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private exited: Promise<void> = Promise.resolve();

  constructor(
    private readonly p: LoadedPlugin,
    private readonly d: SupervisorDeps,
  ) {}

  private set(state: PluginState): void {
    this.state = state;
    this.d.onState(state);
  }

  start(): void {
    this.launch = newId();
    const cred = this.d.broker.issue(this.p.name);
    mkdirSync(this.d.dataDir, { recursive: true });
    const line: StartLine = { name: this.p.name, entry: this.p.entry, config: this.p.config, bus: { url: this.d.broker.url, ...cred }, launch: this.launch };

    const child = this.spawnRuntime();
    this.child = child;
    this.set("starting");
    this.d.policy.started();

    let exit!: () => void;
    this.exited = new Promise<void>((r) => (exit = r));
    child.once("exit", () => {
      exit();
      this.onExit(child);
    });
    child.once("error", (e) => {
      this.d.log({ plugin: this.p.name, level: "error", msg: `could not start: ${e.message}` });
    });
    this.readLogs(child);
    child.stdin?.on("error", () => {});
    child.stdin?.write(`${JSON.stringify(line)}\n`);

    this.startTimer = setTimeout(() => {
      if (this.state !== "starting" || this.child !== child) return;
      this.d.log({ plugin: this.p.name, level: "error", msg: `not ready within ${this.d.startTimeoutMs} ms` });
      killTree(child);
    }, this.d.startTimeoutMs);
  }

  /** The broker heard this plugin announce it is ready. */
  ready(): void {
    if (this.state !== "starting") return;
    clearTimeout(this.startTimer);
    this.set("running");
  }

  private spawnRuntime(): ChildProcess {
    const opts: SpawnOptions = { cwd: this.d.dataDir, stdio: ["pipe", "pipe", "pipe"], ...runtimeSpawnOptions(process.platform), env: pluginEnvironment(this.p.env) };
    if (this.p.manifest.runtime === "process:node") return spawn(process.execPath, [this.d.runner], opts);
    if (this.p.manifest.runtime === "process:python") {
      // The plugin's own interpreter, by its full path, never one found by name. `-I` leaves out the
      // environment's PYTHON* variables, the user's site directory and the working directory, so the
      // plugin imports from its own environment and nowhere else; `-u` keeps its log lines unbuffered.
      return spawn(venvPython(venvDir(this.d.worldDir, this.p.name)), ["-I", "-u", this.d.pythonRunner], opts);
    }
    // process:binary. A Windows batch file cannot be spawned without a shell,
    // and through cmd.exe it cannot be detached either: measured, a detached
    // cmd.exe exits 1 at once with no output. So a batch plugin runs in the
    // host's console group; `taskkill /T` still ends its whole tree.
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(this.p.entry)) {
      return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${this.p.entry}"`], { ...opts, detached: false, windowsVerbatimArguments: true });
    }
    return spawn(this.p.entry, [], opts);
  }

  private readLogs(child: ChildProcess): void {
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (text) => {
        let e: { level?: unknown; msg?: unknown; detail?: unknown } | undefined;
        try {
          e = JSON.parse(text) as typeof e;
        } catch {
          e = undefined;
        }
        if (e && typeof e === "object" && typeof e.level === "string" && typeof e.msg === "string") {
          this.d.log({ plugin: this.p.name, level: e.level, msg: e.msg, ...(e.detail === undefined ? {} : { detail: e.detail }) });
        } else {
          this.d.log({ plugin: this.p.name, level: "info", msg: text });
        }
      });
    }
    if (child.stderr) {
      createInterface({ input: child.stderr }).on("line", (text) => this.d.log({ plugin: this.p.name, level: "stderr", msg: text }));
    }
  }

  private onExit(child: ChildProcess): void {
    if (this.child !== child) return;
    clearTimeout(this.startTimer);
    this.child = undefined;
    if (this.state === "stopping") {
      this.d.broker.revoke(this.p.name);
      this.set("stopped");
      return;
    }
    this.set("crashed");
    const decision = this.d.policy.crashed();
    if (!decision.restart) {
      this.d.broker.revoke(this.p.name);
      this.set("failed");
      return;
    }
    this.restartTimer = setTimeout(() => {
      if (this.state === "crashed") this.start();
    }, decision.delayMs);
  }

  async stop(): Promise<void> {
    clearTimeout(this.restartTimer);
    const child = this.child;
    if (!child) {
      if (this.state === "crashed") this.set("stopped");
      return;
    }
    this.set("stopping");
    const grace = this.d.stopGraceMs;
    const deadline = Date.now() + grace;
    try {
      const host = await this.d.hostClient();
      await host.request(topics.stop(this.p.name), null, grace);
    } catch {
      // No answer in time: the kill below settles it.
    }
    const left = Math.max(0, deadline - Date.now());
    const exited = await Promise.race([this.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), left))]);
    // Killed whether or not it left politely: anything it started and left
    // behind goes with it.
    killTree(child);
    if (!exited) await this.exited;
    child.stdin?.end();
  }
}

/**
 * What a program needs of the host's environment to run at all: where to find programs and temporary
 * files, the user's home, the locale and the time zone.
 */
const BASE_ENVIRONMENT = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]);

/**
 * The environment a plugin's process starts with: the short list above, and the variables the operator
 * names for that plugin. Not the host's whole environment, which may hold credentials meant for the host
 * alone. This keeps secrets from being handed over by default; it does not confine the plugin, which runs
 * as the host's own user and can read whatever that user can.
 */
export function pluginEnvironment(named: readonly string[], from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const wanted = new Set(named.map((n) => n.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(from)) {
    // Windows names its variables in any case (`Path`), so they are compared in one.
    const upper = name.toUpperCase();
    if (value !== undefined && (BASE_ENVIRONMENT.has(upper) || wanted.has(upper))) out[name] = value;
  }
  return out;
}

/**
 * How a plugin's process is set apart from the host's.
 *
 * Elsewhere than Windows it leads a process group of its own, so its whole tree is ended at once and a
 * Ctrl+C at the host's terminal reaches the host alone.
 *
 * On Windows it is given a hidden console of its own instead. That keeps the host's Ctrl+C from it just the
 * same, and whatever the plugin starts inherits the hidden console. Detached, it would have no console at
 * all, and each console program it started would be given a new, visible window on the operator's screen:
 * the launcher in a Python environment starts the real interpreter that way. The tree is ended by id there.
 */
export function runtimeSpawnOptions(platform: NodeJS.Platform): { windowsHide: true; detached: boolean } {
  return { windowsHide: true, detached: platform !== "win32" };
}

/** Kill a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
