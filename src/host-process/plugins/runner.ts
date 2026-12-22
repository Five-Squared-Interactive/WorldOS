// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The `process:node` runner (`worldos-plugin-hosting.md` §4): the program
 * the host starts for a Node plugin, in the plugin's own process.
 *
 * It reads one start line from stdin, connects to the plugin bus with the
 * launch's credential, builds the §8 `PluginContext`, imports the entry
 * module and calls its `start(ctx)`. When `start` has resolved and every
 * subscription it made is in force, it announces the plugin ready.
 *
 * Stdin stays open after the start line. When it closes, the host is gone,
 * and the runner exits rather than outlive it.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { PluginContext } from "../../plugin-api/index.js";
import { connectBus, type BusClient } from "./bus-client.js";
import type { VisitorContext } from "./visitors.js";
import { MAX_DATA_BYTES } from "./held.js";
import { refuse } from "./visitors.js";
import { topics } from "./wire.js";

export interface StartLine {
  name: string;
  /** Absolute path of the entry module (`process:node`) or executable (`process:binary`). */
  entry: string;
  config: Record<string, unknown>;
  bus: { url: string; username: string; password: string };
  launch: string;
}

/** How long a world request may take before the plugin's call fails. */
const WORLD_TIMEOUT_MS = 30_000;

type Level = "debug" | "info" | "warn" | "error";
const line = (level: Level) => (msg: string, detail?: unknown) =>
  void process.stdout.write(`${JSON.stringify({ level, msg: String(msg), ...(detail === undefined ? {} : { detail }) })}\n`);

function contextFor(start: StartLine, bus: BusClient): PluginContext & VisitorContext & { bus: PluginContext["bus"] & { handle: BusClient["handle"] } } {
  const unsupported = () => Promise.reject(Object.assign(new Error("leases are not offered by this host yet"), { code: "UNSUPPORTED" }));
  return {
    log: { debug: line("debug"), info: line("info"), warn: line("warn"), error: line("error") },
    config: start.config ?? {},
    clock: {
      now: () => Date.now(),
      setTimer: (ms, cb) => {
        const t = setTimeout(cb, ms);
        return () => clearTimeout(t);
      },
    },
    bus: {
      publish: (topic, body) => bus.publish(topic, body),
      subscribe: (topic, cb) => bus.subscribe(topic, cb),
      request: (topic, body, timeoutMs) => bus.request(topic, body, timeoutMs),
      handle: (topic, fn) => bus.handle(topic, fn),
    },
    world: {
      snapshot: () => bus.request(topics.world("snapshot"), {}, WORLD_TIMEOUT_MS) as ReturnType<PluginContext["world"]["snapshot"]>,
      put: (path, record, opts) =>
        bus.request(topics.world("put"), { path, record, precondition: opts?.precondition }, WORLD_TIMEOUT_MS) as ReturnType<PluginContext["world"]["put"]>,
      delete: (path, opts) =>
        bus.request(topics.world("delete"), { path, precondition: opts?.precondition }, WORLD_TIMEOUT_MS) as ReturnType<PluginContext["world"]["delete"]>,
      take: unsupported,
      refresh: unsupported,
      release: unsupported,
    },
    requests: {
      // The host puts a visitor's request on this plugin's own topic, with the principal it worked out.
      handle: (verb, fn) => bus.handle(topics.pluginRequest(start.name, verb), (body) => fn(body as Parameters<typeof fn>[0])),
    },
    visitors: {
      publish: (topic, body) => bus.request(topics.visitorsPublish, { topic, body }, WORLD_TIMEOUT_MS) as Promise<{ n: number }>,
    },
    files: {
      put: (name, bytes, type) => bus.request(topics.filesPut, { name, type, bytes }, WORLD_TIMEOUT_MS) as ReturnType<VisitorContext["files"]["put"]>,
    },
    data: {
      put: async (name, bytes) => {
        if (!(bytes instanceof Uint8Array)) throw new TypeError("data is a byte array");
        // Refused here, with the reason: sent, bytes past the bus's own limit would close this plugin's connection.
        if (bytes.byteLength > MAX_DATA_BYTES) throw refuse("INVALID_RECORD", `data under one name is at most ${MAX_DATA_BYTES} bytes, not ${bytes.byteLength}`);
        return bus.request(topics.dataPut, { name, bytes }, WORLD_TIMEOUT_MS) as ReturnType<VisitorContext["data"]["put"]>;
      },
    },
  };
}

async function run(start: StartLine): Promise<void> {
  const bus = await connectBus(start.bus);
  const mod = (await import(pathToFileURL(start.entry).href)) as {
    start?: (ctx: PluginContext) => unknown;
    stop?: () => unknown;
  };
  if (typeof mod.start !== "function") throw new Error(`${start.entry} exports no start(ctx)`);

  // The polite stop: run the module's stop(), reply, then leave.
  bus.handle(topics.stop(start.name), async () => {
    if (typeof mod.stop === "function") await mod.stop();
    setTimeout(() => void bus.close().finally(() => process.exit(0)), 50);
    return null;
  });

  await mod.start(contextFor(start, bus));
  await bus.settled();
  bus.publish(topics.ready(start.name), null);
}

const input = createInterface({ input: process.stdin });
let begun = false;
input.on("line", (text) => {
  if (begun) return;
  begun = true;
  run(JSON.parse(text) as StartLine).catch((e: unknown) => {
    process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`);
    process.exit(1);
  });
});
// The host closed our stdin: it stopped or died. Do not outlive it.
input.on("close", () => process.exit(0));
