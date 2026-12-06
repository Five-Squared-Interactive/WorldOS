// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A world's own picture, at `picture` on its store: the view its owner took
 * from inside it. Anyone reads it; only the owner writes it. A body is a
 * PNG, JPEG or WebP picture by its own bytes, at most 2 MB, and a new one
 * replaces the last. It is served so a card fetches it again on its next
 * load, and a page on any origin may ask for it.
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { makeWorldDir, removeWorldDir } from "./fixture.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

let issuer: TestIssuer;
beforeAll(async () => {
  issuer = await startIssuer();
});

async function serve(owned = true): Promise<{ server: FloorServer; dir: string }> {
  const dir = makeWorldDir([]);
  cleanup.push(() => removeWorldDir(dir));
  const config = {
    description: "https://worlds.example/w/garden/placements.json",
    ...(owned ? { identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] }, owner: `${issuer.url}#alice` } : {}),
  };
  writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const server = await serveFloor({ dir, store: "json" });
  cleanup.push(() => server.close());
  return { server, dir };
}

const pass = (who: string) => ({ authorization: `Bearer ${issuer.token(who)}` });
const PNG = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
const JPG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 2)]);
const put = (s: FloorServer, body: Buffer, who: string | null = "alice") =>
  fetch(`${s.url}/picture`, { method: "PUT", headers: { "content-type": "application/octet-stream", ...(who ? pass(who) : {}) }, body });

describe("a world's own picture", () => {
  it("is none until the owner takes one, then anyone reads it, from any origin, fetched again on each load", async () => {
    const { server, dir } = await serve();
    const before = await fetch(`${server.url}/picture`);
    expect(before.status).toBe(404);
    expect(before.headers.get("access-control-allow-origin")).toBe("*");

    const res = await put(server, PNG());
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ type: "image/png" });

    const got = await fetch(`${server.url}/picture`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("cache-control")).toBe("no-cache");
    expect(got.headers.get("access-control-allow-origin")).toBe("*");
    expect(Buffer.from(await got.arrayBuffer())).toEqual(PNG());
    expect(readdirSync(dir).filter((f) => f.startsWith("picture."))).toEqual(["picture.png"]);
  });

  it("is replaced by a new one, of whatever kind", async () => {
    const { server, dir } = await serve();
    await put(server, PNG());
    expect((await put(server, JPG())).status).toBe(200);
    const got = await fetch(`${server.url}/picture`);
    expect(got.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await got.arrayBuffer())).toEqual(JPG());
    expect(readdirSync(dir).filter((f) => f.startsWith("picture."))).toEqual(["picture.jpg"]);
  });

  it("is written only by the owner: no pass is 401, anyone else is 403, a world with no owner takes none", async () => {
    const { server, dir } = await serve();
    expect((await put(server, PNG(), null)).status).toBe(401);
    // Even with every grantable scope, a guest is not the owner.
    const granted = await fetch(`${server.url}/acl/${encodeURIComponent(`${issuer.url}#bob`)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...pass("alice") },
      body: JSON.stringify({ scopes: ["placement", "palette"] }),
    });
    expect(granted.status).toBe(200);
    const refused = await put(server, PNG(), "bob");
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("FORBIDDEN");
    expect(existsSync(join(dir, "picture.png"))).toBe(false);

    const floor = await serve(false);
    expect((await put(floor.server, PNG(), "anyone")).status).toBe(403);
  });

  it("is a picture by its bytes, and at most 2 MB", async () => {
    const { server } = await serve();
    const notPicture = await put(server, Buffer.from("<svg onload=alert(1)>"));
    expect(notPicture.status).toBe(415);
    expect((await notPicture.json()).code).toBe("INVALID_RECORD");
    const big = Buffer.concat([PNG(), Buffer.alloc(2 * 1024 * 1024)]);
    const tooBig = await put(server, big);
    expect(tooBig.status).toBe(413);
    expect((await fetch(`${server.url}/picture`)).status).toBe(404);
  });

  it("answers a browser's preflight for writing it", async () => {
    const { server } = await serve();
    const res = await fetch(`${server.url}/picture`, { method: "OPTIONS", headers: { origin: "https://www.example", "access-control-request-method": "PUT" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(res.headers.get("access-control-allow-headers")).toContain("authorization");
  });
});
