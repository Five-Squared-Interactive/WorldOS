// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A served world with real plugins, for the tests of what visitors reach:
 * a world directory in the system's temporary folder, plugins written into
 * it, and `serveFloor` over it with the built runner. Each plugin is a real
 * child process.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveFloor, type FloorOptions, type FloorServer } from "../../src/host-process/http.js";
import type { PluginLogEntry } from "../../src/host-process/plugins/index.js";
import { DIST } from "../support/built.js";

export const RUNNER = join(DIST, "host-process", "plugins", "runner.js");

export interface PluginSpec {
  code: string;
  requests?: Record<string, { who: string; send?: boolean }>;
  topics?: unknown;
  data?: unknown;
  scopes?: string[];
}

/** Writes a `process:node` plugin into a world directory. */
export function writePlugin(dir: string, name: string, p: PluginSpec): void {
  const folder = join(dir, "plugins", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "main.mjs"), p.code);
  writeFileSync(
    join(folder, "plugin.json"),
    JSON.stringify({
      name,
      version: "0.1.0",
      entry: "./main.mjs",
      runtime: "process:node",
      scopes: p.scopes ?? [],
      ...(p.requests ? { requests: p.requests } : {}),
      ...(p.topics !== undefined ? { topics: p.topics } : {}),
      ...(p.data !== undefined ? { data: p.data } : {}),
    }),
  );
}

export function worldDir(cleanup: Array<() => Promise<void> | void>): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-visitors-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface Served {
  server: FloorServer;
  dir: string;
  logs: PluginLogEntry[];
  /** How many messages the bus has carried. */
  busMessages(): number;
}

export async function serve(
  cleanup: Array<() => Promise<void> | void>,
  o: { config?: object; plugins: Record<string, PluginSpec>; floor?: Partial<FloorOptions>; dir?: string },
): Promise<Served> {
  const dir = o.dir ?? worldDir(cleanup);
  if (o.config) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(o.config));
  for (const [name, p] of Object.entries(o.plugins)) writePlugin(dir, name, p);
  const logs: PluginLogEntry[] = [];
  let messages = 0;
  const server = await serveFloor({
    dir,
    store: "json",
    pluginRunner: RUNNER,
    pluginLog: (e) => void logs.push(e),
    meter: {
      createCounter: (name) => ({ add: (n) => void (name === "worldos.bus.messages" ? (messages += n) : 0) }),
      createHistogram: () => ({ record: () => {} }),
    },
    ...o.floor,
  });
  cleanup.push(() => server.close());
  for (const name of server.plugins?.names() ?? []) await server.plugins!.waitFor(name, "running", 20_000);
  return { server, dir, logs, busMessages: () => messages };
}

export const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/**
 * A request with headers `fetch` will not let a caller set (`Host`, `Origin`),
 * as a browser on another page, or a name pointed at this machine, sends them.
 */
export function rawRequest(
  url: string,
  o: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method: o.method ?? "GET", headers: o.headers ?? {}, setHost: !(o.headers && "host" in o.headers) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

/**
 * Sends a request head and part of a body over a bare socket and never the
 * rest, then reports the status line that comes back, or "none" when
 * nothing does within `waitMs`.
 */
export function partialPost(url: string, head: string[], part: string, waitMs: number): Promise<string> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const socket = connect(Number(u.port), u.hostname);
    let got = "";
    const done = (v: string) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done("none"), waitMs);
    socket.on("connect", () => socket.write(`POST ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\n${head.join("\r\n")}\r\n\r\n${part}`));
    socket.on("data", (d: Buffer) => {
      got += d.toString("latin1");
      const line = /^HTTP\/1\.1 (\d{3})/.exec(got);
      if (line) done(line[1]!);
    });
    socket.on("error", () => done("none"));
    socket.on("close", () => done(got ? (/^HTTP\/1\.1 (\d{3})/.exec(got)?.[1] ?? "none") : "none"));
  });
}
