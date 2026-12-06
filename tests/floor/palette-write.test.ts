// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Writing a world's palette over HTTP: `PUT` and `DELETE` of
 * `assets/<name>` for a model (`.glb`), its sidecar (`.glb.veml`) and its
 * picture (`.png`, `.jpg`, `.webp`). A write needs the `palette` scope:
 * no pass is 401, a pass without the scope is 403. A body is recognised
 * by its own bytes, not by its name (415 otherwise) and is held to a size
 * per kind (413). A name that is not a plain file name of those kinds is
 * no route at all (404). Each write that lands tells the world's changes
 * room once, at the path `palette`, and publishes `prefab-changed`; it
 * does not advance `world_seq`, since it writes no row.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, PROTOCOL_VERSION } from "@fivesqd/worldsync";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import type { NoticeSocket } from "../../src/host-process/changes.js";
import type { MutationEvent } from "../../src/types.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { makeWorldDir, removeWorldDir } from "./fixture.js";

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
  submits() {
    return this.sent
      .map((t) => decodeFrame(t))
      .flatMap((d) => (d.ok ? [d.envelope] : []))
      .filter((f) => f.type === "op/submit")
      .map((f) => {
        const b = f.body as { path: string; intent: unknown };
        return { path: b.path, intent: b.intent };
      });
  }
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

let issuer: TestIssuer;
beforeAll(async () => {
  issuer = await startIssuer();
});

const DESC = "https://worlds.example/w/garden/placements.json";

interface World {
  server: FloorServer;
  dir: string;
  sockets: FakeSocket[];
  events: MutationEvent[];
}

async function serve(opts: { owned?: boolean; files?: string[] } = {}): Promise<World> {
  const dir = makeWorldDir(opts.files ?? []);
  cleanup.push(() => removeWorldDir(dir));
  const owned = opts.owned ?? true;
  const config = {
    description: DESC,
    changes: { address: "wss://sync.example/", session: "garden-changes" },
    ...(owned ? { identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] }, owner: `${issuer.url}#alice` } : {}),
  };
  writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const sockets: FakeSocket[] = [];
  const server = await serveFloor({ dir, store: "json", openSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; } });
  cleanup.push(() => server.close());
  const events: MutationEvent[] = [];
  server.host.onPublish((e) => void events.push(e));
  return { server, dir, sockets, events };
}

const pass = (who: string) => ({ authorization: `Bearer ${issuer.token(who)}` });

/** Gives `who` the scopes as the owner, through `acl/`. */
async function grant(w: World, who: string, scopes: string[]) {
  const res = await fetch(`${w.server.url}/acl/${encodeURIComponent(`${issuer.url}#${who}`)}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...pass("alice") },
    body: JSON.stringify({ scopes }),
  });
  expect(res.status).toBe(200);
}

const GLB = () => Buffer.concat([Buffer.from("glTF"), Buffer.from([2, 0, 0, 0, 20, 0, 0, 0]), Buffer.alloc(8)]);
const PNG = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const JPG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const WEBP = () => Buffer.concat([Buffer.from("RIFF"), Buffer.from([20, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(8)]);
const NS = "http://www.fivesqd.com/schemas/veml/4.0";
const SIDECAR = `<veml xmlns="${NS}" version="4.0"><metadata><title>Door</title><preview src="door.png"/><profile>worldos-sidecar</profile></metadata><environment><entity tag="door"><binding on="click" animate="toggle" clip="Open" loop="false"/></entity></environment></veml>`;

const put = (w: World, name: string, body: Buffer | string, headers: Record<string, string> = pass("alice")) =>
  fetch(`${w.server.url}/assets/${name}`, { method: "PUT", headers: { "content-type": "application/octet-stream", ...headers }, body });
const del = (w: World, name: string, headers: Record<string, string> = pass("alice")) =>
  fetch(`${w.server.url}/assets/${name}`, { method: "DELETE", headers });
const palette = async (w: World) => (await (await fetch(`${w.server.url}/palette`)).json()) as { prefabs: Array<Record<string, unknown>> };

describe("who may write the palette", () => {
  it("the owner, who holds palette, writes a glb, its sidecar and its picture: 200 naming the ref", async () => {
    const w = await serve();
    for (const [name, body] of [["door.glb", GLB()], ["door.glb.veml", SIDECAR], ["door.png", PNG()], ["door.jpg", JPG()], ["door.webp", WEBP()]] as const) {
      const res = await put(w, name, body);
      expect(res.status, name).toBe(200);
      expect(await res.json()).toEqual({ ref: `assets/${name}` });
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
    expect(readFileSync(join(w.dir, "assets", "door.glb")).equals(GLB())).toBe(true);
    expect(readFileSync(join(w.dir, "assets", "door.glb.veml"), "utf8")).toBe(SIDECAR);
  });

  it("someone granted palette writes; someone granted only placement is 403 and nothing is written", async () => {
    const w = await serve();
    await grant(w, "carol", ["palette"]);
    await grant(w, "bob", ["placement"]);
    expect((await put(w, "door.glb", GLB(), pass("carol"))).status).toBe(200);
    for (const [name, body] of [["bench.glb", GLB()], ["bench.glb.veml", SIDECAR], ["bench.png", PNG()]] as const) {
      const res = await put(w, name, body, pass("bob"));
      expect(res.status, name).toBe(403);
      expect((await res.json()).code).toBe("FORBIDDEN");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
    expect((await del(w, "door.glb", pass("bob"))).status).toBe(403);
    expect(readdirSync(join(w.dir, "assets")).sort()).toEqual(["door.glb"]);
  });

  it("no pass is 401, for a put and a delete", async () => {
    const w = await serve({ files: ["door.glb"] });
    const res = await put(w, "door.glb", GLB(), {});
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("UNAUTHENTICATED");
    expect((await del(w, "door.glb", {})).status).toBe(401);
    expect(existsSync(join(w.dir, "assets", "door.glb"))).toBe(true);
  });

  it("the open Floor's principal holds no palette scope, so a write there is 403", async () => {
    const w = await serve({ owned: false });
    expect((await put(w, "door.glb", GLB(), {})).status).toBe(403);
  });

  it("answers a browser's preflight for PUT and DELETE with Authorization", async () => {
    const w = await serve();
    const res = await fetch(`${w.server.url}/assets/door.glb`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toMatch(/PUT/);
    expect(res.headers.get("access-control-allow-methods")).toMatch(/DELETE/);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/authorization/);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/content-type/);
  });
});

describe("what a palette write takes", () => {
  it("a .glb that is not glTF binary is 415, whatever its name says", async () => {
    const w = await serve();
    const res = await put(w, "door.glb", Buffer.from("{\"asset\":{\"version\":\"2.0\"}}"));
    expect(res.status).toBe(415);
    expect((await res.json()).code).toBe("INVALID_RECORD");
    expect((await put(w, "door.glb", PNG())).status).toBe(415);
    expect(existsSync(join(w.dir, "assets", "door.glb"))).toBe(false);
  });

  it("a picture that is not PNG, JPEG or WebP is 415", async () => {
    const w = await serve();
    expect((await put(w, "door.png", GLB())).status).toBe(415);
    expect((await put(w, "door.jpg", Buffer.from("not a picture"))).status).toBe(415);
    expect((await put(w, "door.webp", Buffer.from("RIFF0000WAVEfmt "))).status).toBe(415);
  });

  it("a sidecar that is not readable VEML is 415", async () => {
    const w = await serve();
    expect((await put(w, "door.glb.veml", "<veml><metadata>")).status).toBe(415);
    expect((await put(w, "door.glb.veml", GLB())).status).toBe(415);
  });

  it("a glb over 25 MB is 413", async () => {
    const w = await serve();
    const big = Buffer.concat([GLB(), Buffer.alloc(25 * 1024 * 1024)]);
    const res = await put(w, "door.glb", big);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("INVALID_RECORD");
    expect(existsSync(join(w.dir, "assets", "door.glb"))).toBe(false);
  });

  it("a glb of exactly 25 MB is taken", async () => {
    const w = await serve();
    const exact = Buffer.concat([GLB(), Buffer.alloc(25 * 1024 * 1024 - GLB().length)]);
    expect((await put(w, "door.glb", exact)).status).toBe(200);
  });

  it("a picture over 2 MB is 413, and a sidecar over 64 KB is 413", async () => {
    const w = await serve();
    expect((await put(w, "door.png", Buffer.concat([PNG(), Buffer.alloc(2 * 1024 * 1024)]))).status).toBe(413);
    const long = SIDECAR.replace("<title>Door</title>", `<title>Door</title><description>${"x".repeat(64 * 1024)}</description>`);
    expect((await put(w, "door.glb.veml", long)).status).toBe(413);
  });

  it.each([
    ["..%2Fx.glb", "a parent step"],
    ["a%2Fb.glb", "an encoded slash"],
    ["a/b.glb", "a folder"],
    ["x.exe", "another kind of file"],
    ["x.gltf", "glTF as JSON"],
    [".hidden.glb", "a dot first"],
    ["door.glb.veml.png", "a doubled extension"],
    [`${"a".repeat(65)}.glb`, "a name over 64 characters"],
  ])("%s (%s) is no palette file: 404 NOT_FOUND, even with the owner's pass", async (name) => {
    const w = await serve();
    const res = await put(w, name, GLB());
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("NOT_FOUND");
    const gone = await del(w, name);
    expect(gone.status).toBe(404);
    expect((await gone.json()).code).toBe("NOT_FOUND");
    expect(readdirSync(join(w.dir, "assets"))).toEqual([]);
  });

  it("a write replaces the file whole and leaves no temporary file behind", async () => {
    const w = await serve();
    expect((await put(w, "door.glb", GLB())).status).toBe(200);
    const second = Buffer.concat([GLB(), Buffer.from("second")]);
    expect((await put(w, "door.glb", second)).status).toBe(200);
    expect(readFileSync(join(w.dir, "assets", "door.glb")).equals(second)).toBe(true);
    expect(readdirSync(join(w.dir, "assets"))).toEqual(["door.glb"]);
  });
});

describe("the palette after writes", () => {
  it("GET /palette shows the sidecar's label, thumbnail and bindings, and a bare glb as before", async () => {
    const w = await serve({ files: ["bench.glb"] });
    await put(w, "door.glb", GLB());
    await put(w, "door.png", PNG());
    await put(w, "door.glb.veml", SIDECAR);
    const { prefabs } = await palette(w);
    expect(prefabs.map((p) => p.ref)).toEqual(["assets/bench.glb", "assets/door.glb"]);
    expect(prefabs[1]).toMatchObject({
      ref: "assets/door.glb",
      label: "Door",
      thumbnail: "assets/door.png",
      bindings: [{ on: "click", animate: "toggle", clip: "Open", loop: false }],
    });
    // A bare entry carries no bindings at all on the wire, and no picture.
    expect(prefabs[0]).toMatchObject({ ref: "assets/bench.glb", label: "bench" });
    expect("bindings" in prefabs[0]!).toBe(false);
    expect("thumbnail" in prefabs[0]!).toBe(false);
    // The picture is served from the store, as the thumbnail names it.
    const pic = await fetch(`${w.server.url}/assets/door.png`);
    expect(pic.status).toBe(200);
    expect(pic.headers.get("content-type")).toBe("image/png");
  });

  it("DELETE removes the entry; a second DELETE is 404", async () => {
    const w = await serve();
    await put(w, "door.glb", GLB());
    await put(w, "door.glb.veml", SIDECAR);
    const res = await del(w, "door.glb");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ref: "assets/door.glb" });
    expect((await palette(w)).prefabs).toEqual([]);
    const again = await del(w, "door.glb");
    expect(again.status).toBe(404);
    expect((await again.json()).code).toBe("NOT_FOUND");
    // The sidecar left behind enriches nothing until a glb returns.
    expect((await del(w, "door.glb.veml")).status).toBe(200);
    expect((await del(w, "door.png")).status).toBe(404);
  });
});

describe("a palette write is told", () => {
  it("each write that lands posts one notice at `palette` naming the ref, and world_seq does not advance", async () => {
    const w = await serve();
    const s = w.sockets[0]!;
    s.welcome("garden-changes");
    const before = ((await (await fetch(`${w.server.url}/entities`)).json()) as { world_seq: number }).world_seq;
    await put(w, "door.glb", GLB());
    await put(w, "door.glb.veml", SIDECAR);
    await del(w, "door.glb");
    expect(s.submits()).toEqual([
      { path: "palette", intent: { description: DESC, kind: "prefab-changed", ref: "assets/door.glb", world_seq: before } },
      { path: "palette", intent: { description: DESC, kind: "prefab-changed", ref: "assets/door.glb.veml", world_seq: before } },
      { path: "palette", intent: { description: DESC, kind: "prefab-changed", ref: "assets/door.glb", world_seq: before } },
    ]);
    expect(w.events).toEqual([
      { kind: "prefab-changed", world_seq: before, ref: "assets/door.glb" },
      { kind: "prefab-changed", world_seq: before, ref: "assets/door.glb.veml" },
      { kind: "prefab-changed", world_seq: before, ref: "assets/door.glb" },
    ]);
    const after = ((await (await fetch(`${w.server.url}/entities`)).json()) as { world_seq: number }).world_seq;
    expect(after).toBe(before);
  });

  it("a refused write tells nothing", async () => {
    const w = await serve();
    const s = w.sockets[0]!;
    s.welcome("garden-changes");
    await put(w, "door.glb", PNG());
    await put(w, "door.glb", GLB(), {});
    await put(w, "x.exe", GLB());
    await del(w, "missing.glb");
    expect(s.submits()).toEqual([]);
    expect(w.events).toEqual([]);
  });

  it("a write made before the room welcomed the store is told on joining", async () => {
    const w = await serve();
    await put(w, "door.glb", GLB());
    const s = w.sockets[0]!;
    expect(s.submits()).toEqual([]);
    s.welcome("garden-changes");
    expect(s.submits()).toEqual([{ path: "palette", intent: { description: DESC, kind: "prefab-changed", ref: "assets/door.glb", world_seq: 0 } }]);
  });
});
