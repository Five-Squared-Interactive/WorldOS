// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What a plugin tells visitors: `ctx.visitors.publish` on a topic its
 * manifest declares. The host keeps the latest body of each topic and
 * serves it; the changes room is told only that the topic changed, never
 * the body, so a shell reads what it shows from the host. Against a real
 * `serveFloor`, real plugin processes, and a fake room socket.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, PROTOCOL_VERSION } from "@fivesqd/worldsync";
import { PLUGIN_NOTICE_SPACING_MS, type NoticeSocket } from "../../src/host-process/changes.js";
import { buildFresh } from "../support/built.js";
import { post, serve, type PluginSpec, type Served } from "./served.js";

beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeSocket implements NoticeSocket {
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
  /** The ops told at the path `plugins`. */
  told(): Array<Record<string, unknown>> {
    return this.sent
      .map((t) => decodeFrame(t))
      .flatMap((d) => (d.ok && d.envelope.type === "op/submit" ? [d.envelope.body as { path: string; intent: Record<string, unknown> }] : []))
      .filter((b) => b.path === "plugins")
      .map((b) => b.intent);
  }
}

const TELLER: PluginSpec = {
  topics: ["progress", "result"],
  requests: { tell: { who: "reader" }, flood: { who: "reader" } },
  code: `
export function start(ctx) {
  ctx.requests.handle("tell", async (r) => {
    try {
      return { status: 200, body: await ctx.visitors.publish(r.body.topic, r.body.bytes ? "x".repeat(r.body.bytes) : r.body.body) };
    } catch (e) {
      return { status: 500, body: { code: e.code } };
    }
  });
  ctx.requests.handle("flood", async () => {
    const all = [];
    for (let i = 0; i < 100; i++) {
      all.push(ctx.visitors.publish("progress", { i }));
      await new Promise((ok) => setTimeout(ok, 1));
    }
    await Promise.all(all);
    return { status: 200, body: null };
  });
}`,
};

const DESC = "https://worlds.example/w/garden/placements.json";
const ROOM = { address: "wss://sync.example/", session: "garden-changes" };

async function served(config: object | undefined, sockets: FakeSocket[]): Promise<Served> {
  return serve(cleanup, {
    ...(config ? { config } : {}),
    plugins: { teller: TELLER },
    floor: {
      openSocket: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
    },
  });
}
const tell = async (s: Served, topic: string, body: unknown) => {
  const res = await post(`${s.server.url}/plugins/teller/tell`, { topic, body });
  return { status: res.status, body: (await res.json()) as { n?: number; code?: string } };
};
const read = async (s: Served, topic: string) => {
  const res = await fetch(`${s.server.url}/plugins/teller/topics/${topic}`);
  return { status: res.status, body: (await res.json()) as { n: number; body: unknown }, res };
};

describe("a publish is told in the room and read from the host", () => {
  it("puts one op at the path plugins, naming the description, the plugin, the topic and n, and no body", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served({ description: DESC, changes: ROOM }, sockets);
    sockets[0]!.welcome(ROOM.session);
    const first = await tell(s, "progress", { done: 0.25 });
    expect(first.status).toBe(200);
    expect(sockets[0]!.told()).toEqual([{ description: DESC, plugin: "teller", plugin_topic: "progress", n: first.body.n }]);

    const got = await read(s, "progress");
    expect(got.status).toBe(200);
    expect(got.body).toEqual({ n: first.body.n, body: { done: 0.25 } });
    expect(got.res.headers.get("cache-control")).toBe("no-store");
    expect(got.res.headers.get("x-content-type-options")).toBe("nosniff");

    await pause(150);
    const second = await tell(s, "progress", { done: 0.5 });
    expect(second.body.n!).toBeGreaterThan(first.body.n!);
    expect((await read(s, "progress")).body).toEqual({ n: second.body.n, body: { done: 0.5 } });
    expect(sockets[0]!.told()).toHaveLength(2);
  });

  it("names the world's topic in place of its description, where it has one", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served({ description: DESC, changes: { ...ROOM, topic: "t-5f1c9a" } }, sockets);
    sockets[0]!.welcome(ROOM.session);
    const { body } = await tell(s, "result", 1);
    expect(sockets[0]!.told()).toEqual([{ topic: "t-5f1c9a", plugin: "teller", plugin_topic: "result", n: body.n }]);
  });

  it("answers a topic nothing was told on with n 0 and a null body, and keeps topics apart", async () => {
    const s = await served(undefined, []);
    expect((await read(s, "progress")).body).toEqual({ n: 0, body: null });
    await tell(s, "result", "done");
    expect((await read(s, "progress")).body).toEqual({ n: 0, body: null });
    expect((await read(s, "result")).body.body).toBe("done");
  });

  it("keeps n rising across a restart of the host", async () => {
    const s = await served(undefined, []);
    const before = (await tell(s, "progress", 1)).body.n!;
    await s.server.close();
    const again = await serve(cleanup, { dir: s.dir, plugins: {} });
    const res = await post(`${again.server.url}/plugins/teller/tell`, { topic: "progress", body: 2 });
    expect(((await res.json()) as { n: number }).n).toBeGreaterThan(before);
  });
});

describe("a publish is refused", () => {
  it("on a topic the manifest does not declare, with FORBIDDEN, and nothing is told", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served({ description: DESC, changes: ROOM }, sockets);
    sockets[0]!.welcome(ROOM.session);
    expect(await tell(s, "secrets", 1)).toEqual({ status: 500, body: { code: "FORBIDDEN" } });
    expect(await tell(s, "../progress", 1)).toEqual({ status: 500, body: { code: "FORBIDDEN" } });
    await pause(150);
    expect(sockets[0]!.told()).toEqual([]);
    expect((await read(s, "secrets")).status).toBe(404);
    expect((await fetch(`${s.server.url}/plugins/nobody/topics/progress`)).status).toBe(404);
  });

  it("with a body over 64 KiB", async () => {
    const s = await served(undefined, []);
    const at = await post(`${s.server.url}/plugins/teller/tell`, { topic: "progress", bytes: 64 * 1024 - 2 });
    expect(at.status).toBe(200);
    const over = await post(`${s.server.url}/plugins/teller/tell`, { topic: "progress", bytes: 64 * 1024 - 1 });
    expect(await over.json()).toEqual({ code: "INVALID_RECORD" });
    expect(((await read(s, "progress")).body.body as string).length).toBe(64 * 1024 - 2);
  });

  it("is read with GET only", async () => {
    const s = await served(undefined, []);
    expect((await post(`${s.server.url}/plugins/teller/topics/progress`, 1)).status).toBe(404);
  });
});

describe("notices are spaced, and the last is always told", () => {
  it("tells a bounded number for a hundred publishes, and GET returns the last", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served({ description: DESC, changes: ROOM }, sockets);
    sockets[0]!.welcome(ROOM.session);
    const started = Date.now();
    expect((await post(`${s.server.url}/plugins/teller/flood`, null)).status).toBe(200);
    await pause(300);
    const told = sockets[0]!.told();
    expect(told.length).toBeGreaterThanOrEqual(1);
    // A hundred publishes, and no more notices than the spacing allows in the time they took.
    expect(told.length).toBeLessThanOrEqual(Math.ceil((Date.now() - started) / PLUGIN_NOTICE_SPACING_MS) + 1);
    expect(told.length).toBeLessThan(100);
    const latest = await read(s, "progress");
    expect(latest.body.body).toEqual({ i: 99 });
    expect(told.at(-1)!.n).toBe(latest.body.n);
    const ns = told.map((t) => t.n as number);
    expect(ns).toEqual([...ns].sort((a, b) => a - b));
  });
});

describe("without the room", () => {
  it("holds the latest of each topic while the room is not joined, and tells it on joining", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served({ description: DESC, changes: ROOM }, sockets);
    await tell(s, "progress", 1);
    const last = await tell(s, "progress", 2);
    const other = await tell(s, "result", 3);
    expect(sockets[0]!.told()).toEqual([]);
    sockets[0]!.welcome(ROOM.session);
    const told = sockets[0]!.told();
    expect(told).toHaveLength(2);
    expect(told).toContainEqual({ description: DESC, plugin: "teller", plugin_topic: "progress", n: last.body.n });
    expect(told).toContainEqual({ description: DESC, plugin: "teller", plugin_topic: "result", n: other.body.n });
  });

  it("still serves the topic when the world names no room", async () => {
    const sockets: FakeSocket[] = [];
    const s = await served(undefined, sockets);
    expect(sockets).toEqual([]);
    const told = await tell(s, "progress", "here");
    expect((await read(s, "progress")).body).toEqual({ n: told.body.n, body: "here" });
  });
});
