// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Bytes on the plugin bus, and the files a plugin publishes for visitors.
 *
 * The envelope stays JSON: a byte array rides as `{ "$bytes": "<base64>" }`
 * and arrives as bytes. A published file is named by the host, from the
 * hash of its bytes, inside the plugin's own folder under `assets/plugins/`,
 * so nothing a plugin says decides where a file lands, and the palette,
 * which lists only what lies directly in `assets/`, never sees one.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import mqtt from "mqtt";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { startBroker } from "../../src/host-process/plugins/broker.js";
import { connectBus } from "../../src/host-process/plugins/bus-client.js";
import { decode, encodePublish } from "../../src/host-process/plugins/wire.js";
import { placeUnder } from "../../src/host-process/http.js";
import { buildFresh } from "../support/built.js";
import { post, serve, type PluginSpec, type Served } from "./served.js";

beforeAll(() => buildFresh(), 120_000);

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const MIB = 1024 * 1024;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really a picture")]);

describe("bytes cross the bus", () => {
  it("writes a byte array as { $bytes } and reads it back as bytes", () => {
    const wire = encodePublish({ a: new Uint8Array([1, 2, 255]), b: [Buffer.from("hi")], c: new Uint8Array([9, 8, 7, 6]).buffer });
    expect(JSON.parse(wire.toString("utf8"))).toEqual({ body: { a: { $bytes: "AQL/" }, b: [{ $bytes: "aGk=" }], c: { $bytes: "CQgHBg==" } } });
    const back = decode(wire) as { kind: "publish"; body: { a: Uint8Array; b: Uint8Array[]; c: Uint8Array } };
    expect(back.body.a).toBeInstanceOf(Uint8Array);
    expect([...back.body.a]).toEqual([1, 2, 255]);
    expect(Buffer.from(back.body.b[0]!).toString()).toBe("hi");
    expect([...back.body.c]).toEqual([9, 8, 7, 6]);
  });

  it("leaves an object that only resembles bytes alone", () => {
    const back = decode(Buffer.from(JSON.stringify({ body: [{ $bytes: "AAAA", more: 1 }, { $bytes: 7 }] }))) as { body: unknown };
    expect(back.body).toEqual([{ $bytes: "AAAA", more: 1 }, { $bytes: 7 }]);
  });

  it("carries a byte array equal through the broker, at zero bytes and at 1 MiB", async () => {
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const a = await connectBus({ url: broker.url, ...broker.issue("a") });
    const b = await connectBus({ url: broker.url, ...broker.issue("b") });
    cleanup.push(() => a.close(), () => b.close());
    b.handle("b/echo", (body) => body);
    await b.settled();
    const big = Buffer.alloc(MIB);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
    for (const bytes of [new Uint8Array(0), big]) {
      const back = (await a.request("b/echo", { bytes }, 10_000)) as { bytes: Uint8Array };
      expect(back.bytes).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(back.bytes).equals(Buffer.from(bytes)), `${bytes.length} bytes`).toBe(true);
    }
  });

  it("refuses a message over the cap", async () => {
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const a = await connectBus({ url: broker.url, ...broker.issue("a") });
    const b = await connectBus({ url: broker.url, ...broker.issue("b") });
    cleanup.push(() => a.close(), () => b.close());
    let heard = 0;
    b.handle("b/echo", () => void (heard += 1));
    await b.settled();
    // 9 MiB of bytes is 12 MiB of base64: over the cap with its envelope.
    // Refused at the sender, which can say why; the broker's own refusal is the next test.
    await expect(a.request("b/echo", { bytes: new Uint8Array(9 * MIB) }, 2500)).rejects.toThrow(/at most 12582912 bytes/);
    expect(heard).toBe(0);
  });
});

describe("the cap is the broker's, not the sender's good manners", () => {
  it("closes the connection of a client that publishes over it, and delivers nothing", async () => {
    const broker = await startBroker({ onWorld: async () => null });
    cleanup.push(() => broker.close());
    const b = await connectBus({ url: broker.url, ...broker.issue("b") });
    cleanup.push(() => b.close());
    let heard = 0;
    b.subscribe("open/topic", () => void (heard += 1));
    await b.settled();
    const cred = broker.issue("a");
    const raw = mqtt.connect(broker.url, { clientId: cred.username, username: cred.username, password: cred.password, reconnectPeriod: 0 });
    cleanup.push(() => void raw.end(true));
    await new Promise<void>((ok) => raw.once("connect", () => ok()));
    const closed = new Promise<boolean>((ok) => raw.once("close", () => ok(true)));
    raw.publish("open/topic", Buffer.from(JSON.stringify({ body: "x".repeat(12 * MIB) })));
    expect(await Promise.race([closed, new Promise<boolean>((ok) => setTimeout(() => ok(false), 8000))])).toBe(true);
    expect(heard).toBe(0);
    // One just under it is carried.
    const again = broker.issue("a");
    const ok = mqtt.connect(broker.url, { clientId: again.username, username: again.username, password: again.password, reconnectPeriod: 0 });
    cleanup.push(() => void ok.end(true));
    await new Promise<void>((done) => ok.once("connect", () => done()));
    ok.publish("open/topic", Buffer.from(JSON.stringify({ body: "x".repeat(11 * MIB) })));
    for (let i = 0; i < 80 && heard === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(heard).toBe(1);
  });
});

/** Publishes what it is asked to, and reports the host's answer or its refusal. */
const PUB: PluginSpec = {
  requests: { put: { who: "reader" } },
  code: `
export function start(ctx) {
  ctx.requests.handle("put", async (r) => {
    const b = r.body;
    const bytes = b.zeros !== undefined ? new Uint8Array(b.zeros) : Buffer.from(b.base64, "base64");
    try {
      return { status: 200, body: await ctx.files.put(b.name ?? "file", bytes, b.type) };
    } catch (e) {
      return { status: 500, body: { code: e.code, message: e.message } };
    }
  });
}`,
};

const put = async (s: Served, type: unknown, bytes: Uint8Array | { zeros: number }, name?: string) => {
  const body = "zeros" in bytes ? { type, name, zeros: bytes.zeros } : { type, name, base64: Buffer.from(bytes).toString("base64") };
  const res = await post(`${s.server.url}/plugins/pub/put`, body);
  return { status: res.status, body: (await res.json()) as { ref?: string; sha256?: string; size?: number; code?: string } };
};
const published = (s: Served): string[] => {
  const folder = join(s.dir, "assets", "plugins", "pub");
  return existsSync(folder) ? readdirSync(folder).sort() : [];
};

describe("a file is published", () => {
  it("lands at assets/plugins/<name>/<sha256>.<ext>, and is read back with its type, immutable and nosniff", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const bytes = Buffer.from(JSON.stringify({ fleet: [1, 2, 3] }));
    const got = await put(s, "json", bytes, "fleet.json");
    expect(got).toEqual({ status: 200, body: { ref: `assets/plugins/pub/${sha(bytes)}.json`, sha256: sha(bytes), size: bytes.length } });
    expect(readFileSync(join(s.dir, got.body.ref!)).equals(bytes)).toBe(true);
    expect(published(s)).toEqual([`${sha(bytes)}.json`]);

    const res = await fetch(`${s.server.url}/${got.body.ref}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves each kind with its own type", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const kinds: Array<[string, Buffer, string]> = [
      ["csv", Buffer.from("a,b\n1,2\n"), "text/csv; charset=utf-8"],
      ["txt", Buffer.from("plain"), "text/plain; charset=utf-8"],
      ["png", PNG, "image/png"],
      ["jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), "image/jpeg"],
      ["webp", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]), "image/webp"],
      ["glb", Buffer.concat([Buffer.from("glTF"), Buffer.alloc(8)]), "model/gltf-binary"],
    ];
    for (const [type, bytes, served] of kinds) {
      const got = await put(s, type, bytes);
      expect(got.body.ref, type).toBe(`assets/plugins/pub/${sha(bytes)}.${type}`);
      expect((await fetch(`${s.server.url}/${got.body.ref}`)).headers.get("content-type"), type).toBe(served);
    }
  });

  it("keeps the same bytes published twice as one file and one ref", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const bytes = Buffer.from("same");
    const first = await put(s, "txt", bytes, "one.txt");
    const second = await put(s, "txt", bytes, "two.txt");
    expect(second.body).toEqual(first.body);
    expect(published(s)).toHaveLength(1);
  });

  it("leaves the palette as it was", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const palette = async () => ((await (await fetch(`${s.server.url}/palette`)).json()) as { prefabs: unknown[] }).prefabs;
    const before = await palette();
    const got = await put(s, "glb", Buffer.concat([Buffer.from("glTF"), Buffer.alloc(8)]), "model.glb");
    expect(got.status).toBe(200);
    expect(await palette()).toEqual(before);
    // The listing does see a model written straight into assets/: it is the folder that keeps a published one out.
    writeFileSync(join(s.dir, "assets", "direct.glb"), Buffer.concat([Buffer.from("glTF"), Buffer.alloc(8)]));
    expect((await palette()).length).toBe(before.length + 1);
  });
});

describe("a file is refused", () => {
  it("of a type outside the list", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    for (const type of ["html", "svg", "js", "mjs", "text/html", "json/../x", "", 7, null]) {
      const got = await put(s, type, Buffer.from("<script>alert(1)</script>"));
      expect(got.body.code, String(type)).toBe("INVALID_RECORD");
    }
    expect(published(s)).toEqual([]);
  });

  it("when its bytes are not its type", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    expect((await put(s, "png", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).body.code).toBe("INVALID_RECORD");
    expect((await put(s, "jpg", PNG)).body.code).toBe("INVALID_RECORD");
    expect((await put(s, "webp", PNG)).body.code).toBe("INVALID_RECORD");
    expect((await put(s, "glb", PNG)).body.code).toBe("INVALID_RECORD");
    expect((await put(s, "json", Buffer.from("{not json"))).body.code).toBe("INVALID_RECORD");
    expect((await put(s, "txt", Buffer.from([0xff, 0xfe, 0x00]))).body.code).toBe("INVALID_RECORD");
    expect(published(s)).toEqual([]);
  });

  it("over 8 MiB, and taken at 8 MiB", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    expect((await put(s, "txt", { zeros: 8 * MIB })).status).toBe(200);
    expect((await put(s, "txt", { zeros: 8 * MIB + 1 })).body.code).toBe("INVALID_RECORD");
    expect(published(s)).toHaveLength(1);
  });

  it("when the plugin's files are full, and nothing is removed to make room", async () => {
    const s = await serve(cleanup, { config: { plugins: { fileBytes: 100 } }, plugins: { pub: PUB } });
    const first = await put(s, "txt", Buffer.alloc(60, 0x61));
    expect(first.status).toBe(200);
    const second = await put(s, "txt", Buffer.alloc(60, 0x62));
    expect(second.body.code).toBe("QUOTA_EXCEEDED");
    expect(published(s)).toEqual([`${first.body.sha256}.txt`]);
    // What is already there is still answered, as the same file.
    expect((await put(s, "txt", Buffer.alloc(60, 0x61))).body.ref).toBe(first.body.ref);
    expect((await put(s, "txt", Buffer.alloc(40, 0x63))).status).toBe(200);
  });

  it("never by its name: a name with ../ changes nothing about where the file lands", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const bytes = Buffer.from("named");
    for (const name of ["../../worldos.config.json", "..\\..\\x.txt", "/etc/passwd", "a/b/c.html", "x".repeat(5000)]) {
      const got = await put(s, "txt", bytes, name);
      expect(got.body.ref, name).toBe(`assets/plugins/pub/${sha(bytes)}.txt`);
    }
    expect(published(s)).toEqual([`${sha(bytes)}.txt`]);
    expect(existsSync(join(s.dir, "worldos.config.json"))).toBe(false);
    expect(readdirSync(join(s.dir, "assets")).sort()).toEqual(["plugins"]);
  });

  it("from a visitor: a PUT to a published file's address stays 404", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB } });
    const got = await put(s, "png", PNG);
    for (const path of [got.body.ref!, "assets/plugins/pub/y.png", "assets/plugins/x/y.png"]) {
      const res = await fetch(`${s.server.url}/${path}`, { method: "PUT", body: PNG });
      expect(res.status, path).toBe(404);
      expect((await fetch(`${s.server.url}/${path}`, { method: "DELETE" })).status, path).toBe(404);
    }
    expect(published(s)).toHaveLength(1);
  });

  it("from a plugin that is not on the bus as itself: the folder is the credential's", async () => {
    const s = await serve(cleanup, { plugins: { pub: PUB, other: { ...PUB } } });
    const res = await post(`${s.server.url}/plugins/other/put`, { type: "txt", base64: Buffer.from("mine").toString("base64"), name: "../pub/x.txt" });
    expect(((await res.json()) as { ref: string }).ref).toMatch(/^assets\/plugins\/other\//);
    expect(published(s)).toEqual([]);
  });
});

// Where a file really is, told as the folders from the assets folder down to it, or not at all. A link out of the
// world can lead to another drive, where "the way from here to there" is a whole address and not a way at all.
describe("a file is placed under the assets folder, or nowhere", () => {
  it("names the folders down to a file that is under it", () => {
    expect(placeUnder("C:\\world\\assets", "C:\\world\\assets\\plugins\\desk\\a.bin", win32)).toEqual(["plugins", "desk", "a.bin"]);
    expect(placeUnder("C:\\world\\assets", "C:\\world\\assets\\tree.glb", win32)).toEqual(["tree.glb"]);
    expect(placeUnder("/world/assets", "/world/assets/plugins/desk/a.bin", posix)).toEqual(["plugins", "desk", "a.bin"]);
  });

  it("places nothing that is on another drive or share, though it has a folder called plugins", () => {
    expect(placeUnder("C:\\world\\assets", "D:\\elsewhere\\plugins\\desk\\a.bin", win32)).toBeNull();
    expect(placeUnder("C:\\world\\assets", "D:\\plugins\\desk\\" + "a".repeat(64) + ".bin", win32)).toBeNull();
    expect(placeUnder("C:\\world\\assets", "\\\\server\\share\\plugins\\desk\\a.bin", win32)).toBeNull();
  });

  it("places nothing above or beside it, and not the folder itself", () => {
    expect(placeUnder("C:\\world\\assets", "C:\\world\\secret.txt", win32)).toBeNull();
    expect(placeUnder("C:\\world\\assets", "C:\\world\\assets-old\\tree.glb", win32)).toBeNull();
    expect(placeUnder("/world/assets", "/etc/passwd", posix)).toBeNull();
    expect(placeUnder("/world/assets", "/world/assets", posix)).toBeNull();
    // A file whose own name begins with two dots is under it all the same.
    expect(placeUnder("/world/assets", "/world/assets/..notes.txt", posix)).toEqual(["..notes.txt"]);
  });
});
