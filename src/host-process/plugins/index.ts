// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin host (`worldos-plugin-hosting.md`): the process host's
 * `plugin-runtime` and `plugin-bus` modules (detailed design §2.2).
 *
 * `startPluginHost` finds the world's plugins, makes their grants equal
 * their manifests, starts the bus, and starts each plugin in its own
 * process. A plugin's writes reach the core through the same `submit` the
 * HTTP ingress calls, as principal `plugin:<name>` with one attachment per
 * launch: authorized by its grants, persisted and published like any
 * shell's.
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorldOS } from "../../index.js";
import type { AclRow, Meter, Operation, PlacementsStore, Precondition } from "../../types.js";
import { startBroker, type PluginBroker } from "./broker.js";
import { connectBus, type BusClient } from "./bus-client.js";
import { discoverPlugins } from "./manifest.js";
import { RestartPolicy, type RestartSettings } from "./restart-policy.js";
import { PluginProcess, type PluginLogEntry, type PluginState } from "./supervisor.js";

export type { PluginLogEntry, PluginState } from "./supervisor.js";
export type { BusClient } from "./bus-client.js";
export type { PluginBroker } from "./broker.js";

export interface PluginHostOptions {
  /** The world directory: plugins in `plugins/`, their data in `plugin-data/`. */
  dir: string;
  wos: WorldOS;
  store: PlacementsStore;
  /** The `process:node` runner. Default: the built one beside this module. */
  runner?: string;
  log?: (e: PluginLogEntry) => void;
  restart?: RestartSettings;
  startTimeoutMs?: number;
  stopGraceMs?: number;
  /** The bus's port. Default: one the system assigns. */
  port?: number;
  /** Where the bus listens. Default: loopback only. */
  binds?: string[];
  /**
   * The most plugins this world may run. Past it, plugins are refused in
   * name order, so which ones run does not depend on the directory listing.
   * Default: no limit.
   */
  maxPlugins?: number;
  /** Where restarts and bus traffic are counted (`worldos.plugin.restarts`, `worldos.bus.messages`). Absent: they are not. */
  meter?: Meter;
}

export interface PluginHost {
  busUrl: string;
  broker: PluginBroker;
  state(name: string): PluginState | undefined;
  /** The plugins it loaded, whatever their state, in name order. */
  names(): string[];
  refused(): Array<{ name: string; reason: string }>;
  /** Resolves when the plugin next is, or already is, in `state`. */
  waitFor(name: string, state: PluginState, timeoutMs: number): Promise<void>;
  /** The host's own bus client, which the topic rules do not bind. */
  client(): Promise<BusClient>;
  stop(): Promise<void>;
}

const PREFIX = "plugin:";

export async function startPluginHost(o: PluginHostOptions): Promise<PluginHost> {
  const log =
    o.log ?? ((e) => console.log(`[${e.plugin}] ${e.level}: ${e.msg}${e.detail === undefined ? "" : ` ${JSON.stringify(e.detail)}`}`));
  const found = discoverPlugins(o.dir);
  if (o.maxPlugins !== undefined && found.plugins.length > o.maxPlugins) {
    const byName = [...found.plugins].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    found.plugins = byName.slice(0, o.maxPlugins);
    for (const p of byName.slice(o.maxPlugins)) found.refused.push({ name: p.name, reason: `over the world's plugin limit of ${o.maxPlugins}` });
  }
  for (const r of found.refused) log({ plugin: r.name, level: "error", msg: `not started: ${r.reason}` });

  // Grants equal the manifests: every loaded plugin's scopes, and nothing
  // for a principal whose folder is gone or whose manifest was refused, so
  // a later plugin of the same name never inherits an old one's grants.
  const loaded = new Set(found.plugins.map((p) => `${PREFIX}${p.name}`));
  for (const p of found.plugins) await o.wos.setGrants(`${PREFIX}${p.name}`, p.manifest.scopes as AclRow["scope"][]);
  const stale = new Set((await o.store.grants()).map((g) => g.principal).filter((pr) => pr.startsWith(PREFIX) && !loaded.has(pr)));
  for (const pr of stale) await o.wos.setGrants(pr, []);

  const processes = new Map<string, PluginProcess>();
  const listeners = new Set<(name: string, state: PluginState) => void>();

  const restarts = o.meter?.createCounter("worldos.plugin.restarts", { description: "a plugin started again after it crashed" });
  const messages = o.meter?.createCounter("worldos.bus.messages", { description: "messages the plugin bus carried, by topic class" });
  const broker = await startBroker({
    binds: o.binds,
    port: o.port,
    ...(messages ? { onMessage: (topicClass: string) => messages.add(1, { topic_class: topicClass }) } : {}),
    onWorld: (principal, verb, body) => answerWorld(o.wos, principal, processes.get(principal.slice(PREFIX.length))?.launch ?? "", verb, body),
  });
  broker.onReady((name) => processes.get(name)?.ready());

  let host: Promise<BusClient> | undefined;
  const hostClient = () => (host ??= connectBus({ url: broker.url, ...broker.issueHost() }));

  const runner = o.runner ?? fileURLToPath(new URL("./runner.js", import.meta.url));
  for (const p of found.plugins) {
    let crashed = false;
    const proc = new PluginProcess(p, {
      broker,
      hostClient,
      runner,
      dataDir: join(o.dir, "plugin-data", p.name),
      policy: new RestartPolicy(o.restart ?? {}, () => Date.now()),
      log,
      onState: (state) => {
        // A start that follows a crash is a restart.
        if (state === "starting" && crashed) restarts?.add(1, { plugin: p.name });
        crashed = state === "crashed";
        for (const l of listeners) l(p.name, state);
      },
      startTimeoutMs: p.startTimeoutMs ?? o.startTimeoutMs ?? 30_000,
      stopGraceMs: p.stopGraceMs ?? o.stopGraceMs ?? 5_000,
    });
    processes.set(p.name, proc);
  }
  // Plugins start in no fixed order; a plugin that needs a peer waits for
  // its `wos/host/ready/<name>` rather than holding its own start open.
  for (const proc of processes.values()) proc.start();

  let stopping: Promise<void> | undefined;
  return {
    busUrl: broker.url,
    broker,
    state: (name) => processes.get(name)?.state,
    names: () => [...processes.keys()].sort(),
    refused: () => found.refused.slice(),
    waitFor(name, state, timeoutMs) {
      if (processes.get(name)?.state === state) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(l);
          reject(new Error(`${name} did not reach ${state} within ${timeoutMs} ms (it is ${processes.get(name)?.state})`));
        }, timeoutMs);
        const l = (n: string, s: PluginState) => {
          if (n !== name || s !== state) return;
          clearTimeout(timer);
          listeners.delete(l);
          resolve();
        };
        listeners.add(l);
      });
    },
    client: hostClient,
    stop() {
      stopping ??= (async () => {
        await Promise.all([...processes.values()].map((p) => p.stop()));
        if (host) await (await host).close();
        await broker.close();
      })();
      return stopping;
    },
  };
}

/** A plugin's `world` call, answered through the front door (§4.3). */
async function answerWorld(wos: WorldOS, principal: string, launch: string, verb: string, body: unknown): Promise<unknown> {
  if (!principal.startsWith(PREFIX)) throw Object.assign(new Error("only a plugin writes to the world over the bus"), { code: "FORBIDDEN" });
  const b = (body ?? {}) as { path?: unknown; record?: unknown; precondition?: Precondition };
  const attachment = `${principal}:${launch}`;
  switch (verb) {
    case "snapshot":
      return wos.snapshot();
    case "put":
    case "delete": {
      if (typeof b.path !== "string") throw Object.assign(new Error("a world write needs a path"), { code: "INVALID_RECORD" });
      const op: Operation = { principal, attachment, op: verb, path: b.path, ...(verb === "put" ? { body: b.record } : {}) };
      if (b.precondition !== undefined) op.precondition = b.precondition;
      return wos.submit(op);
    }
    default:
      throw Object.assign(new Error(`${verb} is not offered by this host yet`), { code: "UNSUPPORTED" });
  }
}
