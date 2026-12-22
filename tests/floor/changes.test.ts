// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * The change notice: a world whose config names a changes room and
 * its own description tells each placement write there — one op naming
 * `placements/<description>` with the store's sequence after the write.
 * A write before the room welcomed the store is held and told on joining;
 * a world naming no room tells nothing.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame, PROTOCOL_VERSION } from "@fivesqd/worldsync";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { createChangesNotifier, type NoticeSocket } from "../../src/host-process/changes.js";
import { makeWorldDir, removeWorldDir, tableRecord } from "./fixture.js";

class FakeSocket implements NoticeSocket {
  url = "";
  sent: string[] = [];
  listeners: Record<string, ((e: { data?: unknown }) => void)[]> = {};
  send(t: string) {
    this.sent.push(t);
  }
  close() {}
  addEventListener(type: "open" | "message" | "close" | "error", fn: (e: { data?: unknown }) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  fire(type: string, e: { data?: unknown } = {}) {
    for (const fn of this.listeners[type] ?? []) fn(e);
  }
  welcome(session: string) {
    this.fire("open");
    this.fire("message", { data: encodeFrame({ v: PROTOCOL_VERSION, type: "session/welcome", body: { session, member: 1, epoch: 1, world_seq: 0, snapshot_from: "x", roster: [] } }) });
  }
  frames() {
    return this.sent.map((t) => decodeFrame(t)).flatMap((d) => (d.ok ? [d.envelope] : []));
  }
  submits() {
    return this.frames().filter((f) => f.type === "op/submit").map((f) => { const b = f.body as { path: string; intent: { description: string; world_seq: number } }; return { path: b.path, intent: b.intent }; });
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const DESC = "https://worlds.example/w/garden/placements.json";

async function serve(config: object | null, sockets: FakeSocket[], changes?: { address?: string; credential?: string }): Promise<FloorServer> {
  const dir = makeWorldDir(["bench.glb"]);
  cleanup.push(() => removeWorldDir(dir));
  if (config) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const server = await serveFloor({ dir, store: "json", openSocket: (url) => { const s = new FakeSocket(); s.url = url; sockets.push(s); return s; }, ...(changes ? { changes } : {}) });
  cleanup.push(() => server.close());
  return server;
}
const put = (server: FloorServer, id: string) => fetch(`${server.url}/entities/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(tableRecord("assets/bench.glb")) });

describe("the change notice", () => {
  it("tells each write in the room, naming the description and the sequence after the write", async () => {
    const sockets: FakeSocket[] = [];
    const server = await serve({ description: DESC, changes: { address: "wss://sync.example/", session: "garden-changes" } }, sockets);
    expect(sockets).toHaveLength(1);
    const s = sockets[0]!;
    s.welcome("garden-changes");
    expect(s.frames()[0]?.type).toBe("session/hello");
    expect((await put(server, "bench-1")).status).toBe(200);
    expect((await put(server, "bench-2")).status).toBe(200);
    expect(s.submits()).toEqual([
      { path: "placements", intent: { description: DESC, world_seq: 1 } },
      { path: "placements", intent: { description: DESC, world_seq: 2 } },
    ]);
    const del = await fetch(`${server.url}/entities/bench-1`, { method: "DELETE", headers: { "if-match": '"1"' } });
    expect(del.status).toBe(200);
    expect(s.submits().at(-1)).toEqual({ path: "placements", intent: { description: DESC, world_seq: 3 } });
  });

  it("holds a write made before the room welcomed the store, and tells the latest on joining", async () => {
    const sockets: FakeSocket[] = [];
    const server = await serve({ description: DESC, changes: { address: "wss://sync.example/", session: "garden-changes" } }, sockets);
    await put(server, "bench-1");
    await put(server, "bench-2");
    const s = sockets[0]!;
    expect(s.submits()).toEqual([]);
    s.welcome("garden-changes");
    expect(s.submits()).toEqual([{ path: "placements", intent: { description: DESC, world_seq: 2 } }]);
  });

  it("the operator's address and credential override the world's, for the store's own connection", async () => {
    const sockets: FakeSocket[] = [];
    const server = await serve({ description: DESC, changes: { address: "wss://changes.example/", session: "myworlds-changes" } }, sockets, { address: "ws://changes:8790/", credential: "writer-secret" });
    expect(sockets[0]!.url).toBe("ws://changes:8790/");
    sockets[0]!.welcome("myworlds-changes");
    const hello = sockets[0]!.frames()[0] as { type: string; body: { credential: string } };
    expect(hello.type).toBe("session/hello");
    expect(hello.body.credential).toBe("writer-secret");
    await put(server, "bench-1");
    expect(sockets[0]!.submits()).toHaveLength(1);
  });

  // A restricted world's notices must not name it in a room everyone shares.
  it("a world whose room names a topic tells the topic in place of its description, at both paths", async () => {
    const sockets: FakeSocket[] = [];
    const TOPIC = "a3f9c1d27b8e4f6091a2b3c4d5e6f708";
    const server = await serve({ description: DESC, changes: { address: "wss://sync.example/", session: "garden-changes", topic: TOPIC } }, sockets);
    const s = sockets[0]!;
    s.welcome("garden-changes");
    await put(server, "bench-1");
    expect(s.submits()).toEqual([{ path: "placements", intent: { topic: TOPIC, world_seq: 1 } }]);
    expect(JSON.stringify(s.sent)).not.toContain(DESC);

    const own: FakeSocket[] = [];
    const notifier = createChangesNotifier({
      address: "wss://sync.example/",
      session: "garden-changes",
      description: DESC,
      topic: TOPIC,
      openSocket: () => { const n = new FakeSocket(); own.push(n); return n; },
      log: () => {},
    });
    cleanup.push(() => notifier.close());
    own[0]!.welcome("garden-changes");
    notifier.paletteChanged("assets/extra.glb", 4);
    expect(own[0]!.submits()).toEqual([{ path: "palette", intent: { topic: TOPIC, kind: "prefab-changed", ref: "assets/extra.glb", world_seq: 4 } }]);
    expect(JSON.stringify(own[0]!.sent)).not.toContain(DESC);
  });

  it("a topic given or taken away while the store runs is what the next notice names", async () => {
    const sockets: FakeSocket[] = [];
    const dir = makeWorldDir(["bench.glb"]);
    cleanup.push(() => removeWorldDir(dir));
    const config = (topic?: string) =>
      writeFileSync(join(dir, "worldos.config.json"), JSON.stringify({ description: DESC, changes: { address: "wss://sync.example/", session: "garden-changes", ...(topic ? { topic } : {}) } }));
    config();
    const server = await serveFloor({ dir, store: "json", openSocket: (url) => { const s = new FakeSocket(); s.url = url; sockets.push(s); return s; } });
    cleanup.push(() => server.close());
    sockets[0]!.welcome("garden-changes");
    await put(server, "bench-1");
    config("5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e");
    await put(server, "bench-2");
    config();
    await put(server, "bench-3");
    expect(sockets[0]!.submits().map((s) => s.intent)).toEqual([
      { description: DESC, world_seq: 1 },
      { topic: "5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e", world_seq: 2 },
      { description: DESC, world_seq: 3 },
    ]);
  });

  it("a world naming no room, or no description, tells nothing and opens no socket", async () => {
    const sockets: FakeSocket[] = [];
    const a = await serve(null, sockets);
    await put(a, "bench-1");
    const b = await serve({ changes: { address: "wss://sync.example/", session: "x" } }, sockets);
    await put(b, "bench-1");
    expect(sockets).toHaveLength(0);
  });
});

describe("what a plugin tells, told in the room", () => {
  it("is told up to thirty times a second for one topic, never more, and always ends on the last", () => {
    const socket = new FakeSocket();
    const notifier = createChangesNotifier({ address: "wss://sync.example/", session: "garden-changes", description: DESC, openSocket: () => socket, log: () => {} });
    cleanup.push(() => notifier.close());
    socket.welcome("garden-changes");
    // The clock is the test's, so the count is the spacing's and not the machine's.
    vi.useFakeTimers();
    try {
      let n = 0;
      // A plugin telling far faster than the room is told, for a second.
      for (let ms = 0; ms < 1000; ms += 2) {
        notifier.pluginTold("sim", "state", ++n);
        vi.advanceTimersByTime(2);
      }
      vi.advanceTimersByTime(100);
      const told = socket.submits().filter((s) => s.path === "plugins").map((s) => (s.intent as unknown as { n: number }).n);
      expect(told.length).toBeGreaterThanOrEqual(28);
      expect(told.length).toBeLessThanOrEqual(32);
      expect(told.at(-1)).toBe(n);
      expect(told).toEqual([...told].sort((a, b) => a - b));
    } finally {
      vi.useRealTimers();
    }
  });
});
