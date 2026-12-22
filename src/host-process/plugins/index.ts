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
import { refuse, type VisitorOffer, type VisitorRequest } from "./visitors.js";
import { MAX_TOLD_BYTES, ToldTopics } from "./told.js";
import { publishFile } from "./files.js";
import { HeldData, MAX_DATA_BYTES } from "./held.js";
import { topics } from "./wire.js";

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
  /** The `process:python` runner. Default: the one in the package's `python/` folder. */
  pythonRunner?: string;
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
  /** Bytes one plugin's published files may take together. Default: files.ts's. */
  fileBytes?: number;
  /** Bytes one plugin's data may take together. Default: held.ts's. */
  dataBytes?: number;
  /** Told each time a plugin tells visitors something, with the number the host gave that telling. */
  onTold?: (plugin: string, topic: string, n: number) => void;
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
  /** What a loaded plugin's manifest offers visitors; undefined for a plugin that is not loaded. */
  offer(name: string): VisitorOffer | undefined;
  /**
   * Puts a visitor's request to a plugin's verb, on the topic only the host
   * publishes to, and resolves with the plugin's answer. The caller has
   * already decided who is asking and that they may.
   */
  ask(name: string, verb: string, request: VisitorRequest, waitMs: number): Promise<unknown>;
  /** The latest thing a plugin told visitors on a topic, `{ n: 0, body: null }` before the first; undefined for a topic its manifest does not declare. */
  told(name: string, topic: string): { n: number; body: unknown } | undefined;
  /** The newest bytes a plugin holds under a name of data its manifest declares; undefined before the first, and for a name it does not declare. */
  held(name: string, data: string): Buffer | undefined;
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
  const offers = new Map(found.plugins.map((p) => [p.name, p.manifest]));
  const told = new ToldTopics();
  const held = new HeldData(o.dataBytes);
  const listeners = new Set<(name: string, state: PluginState) => void>();

  const restarts = o.meter?.createCounter("worldos.plugin.restarts", { description: "a plugin started again after it crashed" });
  const messages = o.meter?.createCounter("worldos.bus.messages", { description: "messages the plugin bus carried, by topic class" });
  const broker = await startBroker({
    binds: o.binds,
    port: o.port,
    ...(messages ? { onMessage: (topicClass: string) => messages.add(1, { topic_class: topicClass }) } : {}),
    onWorld: (principal, verb, body) => answerWorld(o.wos, principal, processes.get(principal.slice(PREFIX.length))?.launch ?? "", verb, body),
    onService: async (principal, service, verb, body) => {
      // Who asks is the credential it is on the bus with, never anything in the message.
      const manifest = principal.startsWith(PREFIX) ? offers.get(principal.slice(PREFIX.length)) : undefined;
      if (!manifest) throw refuse("FORBIDDEN", "only a loaded plugin asks this of the host");
      if (service === "visitors" && verb === "publish") {
        const b = (body ?? {}) as { topic?: unknown; body?: unknown };
        if (typeof b.topic !== "string" || !manifest.topics?.includes(b.topic)) throw refuse("FORBIDDEN", "a plugin tells visitors only on a topic its manifest declares");
        if (Buffer.byteLength(JSON.stringify(b.body ?? null)) > MAX_TOLD_BYTES) throw refuse("INVALID_RECORD", `what a plugin tells visitors is at most ${MAX_TOLD_BYTES} bytes`);
        const n = told.tell(manifest.name, b.topic, b.body ?? null);
        o.onTold?.(manifest.name, b.topic, n);
        return { n };
      }
      // The folder is the caller's own, from its credential; nothing in the message names a path.
      if (service === "files" && verb === "put") return publishFile(o.dir, manifest.name, body, o.fileBytes);
      if (service === "data" && verb === "put") {
        const b = (body ?? {}) as { name?: unknown; bytes?: unknown };
        if (typeof b.name !== "string" || !Object.hasOwn(manifest.data ?? {}, b.name)) throw refuse("FORBIDDEN", "a plugin holds data only under a name its manifest declares");
        if (!(b.bytes instanceof Uint8Array)) throw refuse("INVALID_RECORD", "data is a byte array");
        if (b.bytes.length > MAX_DATA_BYTES) throw refuse("INVALID_RECORD", `data under one name is at most ${MAX_DATA_BYTES} bytes`);
        // Kept as the host's own copy, in memory: nothing of it is written into the world's files.
        return { size: held.put(manifest.name, b.name, Buffer.from(b.bytes)) };
      }
      throw refuse("UNSUPPORTED", `${service}/${verb} is not offered by this host`);
    },
  });
  broker.onReady((name) => processes.get(name)?.ready());

  let host: Promise<BusClient> | undefined;
  const hostClient = () => (host ??= connectBus({ url: broker.url, ...broker.issueHost() }));

  const runner = o.runner ?? fileURLToPath(new URL("./runner.js", import.meta.url));
  // Three folders up from this module, built or not: the package's own `python/`.
  const pythonRunner = o.pythonRunner ?? fileURLToPath(new URL("../../../python/runner.py", import.meta.url));
  for (const p of found.plugins) {
    let crashed = false;
    const proc = new PluginProcess(p, {
      broker,
      hostClient,
      runner,
      pythonRunner,
      worldDir: o.dir,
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
    offer: (name) => {
      const m = offers.get(name);
      return m && { ...(m.requests ? { requests: m.requests } : {}), ...(m.topics ? { topics: m.topics } : {}), ...(m.data ? { data: m.data } : {}) };
    },
    held: (name, data) => (Object.hasOwn(offers.get(name)?.data ?? {}, data) ? held.read(name, data) : undefined),
    told: (name, topic) => (offers.get(name)?.topics?.includes(topic) ? told.read(name, topic) : undefined),
    ask: async (name, verb, request, waitMs) => (await hostClient()).request(topics.pluginRequest(name, verb), request, waitMs),
    stop() {
      stopping ??= (async () => {
        await Promise.all([...processes.values()].map((p) => p.stop()));
        if (host) await (await host).close();
        await broker.close();
        held.clear();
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
