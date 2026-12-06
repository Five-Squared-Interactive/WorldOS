// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * One plugin's process, across its launches (`worldos-plugin-hosting.md`
 * §4.1, §5, §7): start it, read its logs, notice it is ready, restart it
 * when it crashes, and stop it.
 *
 * - The start line, secrets included, goes on stdin, never in the
 *   environment, and stdin stays open: the runner exits when it closes.
 * - It is started in a process group of its own (`detached`), so the whole
 *   tree can be killed on Linux and macOS, and so a console Ctrl+C on
 *   Windows does not reach every plugin at once and read as N crashes.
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
    const opts: SpawnOptions = { cwd: this.d.dataDir, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true, env: process.env };
    if (this.p.manifest.runtime === "process:node") return spawn(process.execPath, [this.d.runner], opts);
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
