// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * Owner-only placement writes. A world whose `worldos.config.json`
 * names an `owner` takes a placement write only with a pass that
 * verifies against one of its trusted issuers AND whose identity is that
 * owner: no pass is 401, a pass from another issuer is 401, a verified
 * pass for someone else is 403, the owner's writes. Reading stays
 * sessionless. A world that names no owner is the Floor as it was: the
 * open world, written without a pass.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { startIssuer, type TestIssuer } from "../support/issuer.js";
import { makeWorldDir, removeWorldDir, tableRecord } from "./fixture.js";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

let issuer: TestIssuer;
let other: TestIssuer;
beforeAll(async () => {
  issuer = await startIssuer();
  other = await startIssuer();
});

async function serve(config?: object): Promise<FloorServer> {
  const dir = makeWorldDir(["bench.glb"]);
  cleanup.push(() => removeWorldDir(dir));
  if (config) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const server = await serveFloor({ dir, store: "json" });
  cleanup.push(() => server.close());
  return server;
}

const owned = () => ({
  identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] },
  owner: `${issuer.url}#alice`,
});

const write = (server: FloorServer, method: "PUT" | "DELETE", id: string, headers: Record<string, string> = {}, body?: unknown) =>
  fetch(`${server.url}/entities/${id}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe("an owned world's placements", () => {
  it("are read by anyone, with no pass", async () => {
    const server = await serve(owned());
    expect((await fetch(`${server.url}/entities`)).status).toBe(200);
    expect((await fetch(`${server.url}/palette`)).status).toBe(200);
  });

  it("refuse a write with no pass, or a pass that does not verify, as 401", async () => {
    const server = await serve(owned());
    const none = await write(server, "PUT", "bench-1", {}, tableRecord("assets/bench.glb"));
    expect(none.status).toBe(401);
    expect((await none.json()).code).toBe("UNAUTHENTICATED");
    const forged = await write(server, "PUT", "bench-1", { authorization: `Bearer ${issuer.token("alice").slice(0, -4)}AAAA` }, tableRecord("assets/bench.glb"));
    expect(forged.status).toBe(401);
  });

  it("refuse a pass from an issuer the world does not trust as 401", async () => {
    const server = await serve(owned());
    const res = await write(server, "PUT", "bench-1", { authorization: `Bearer ${other.token("alice")}` }, tableRecord("assets/bench.glb"));
    expect(res.status).toBe(401);
  });

  it("refuse a verified pass for someone who is not the owner as 403, and nothing is written", async () => {
    const server = await serve(owned());
    const res = await write(server, "PUT", "bench-1", { authorization: `Bearer ${issuer.token("bob")}` }, tableRecord("assets/bench.glb"));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FORBIDDEN");
    expect(await (await fetch(`${server.url}/entities`)).json()).toMatchObject({ world_seq: 0, placements: [] });
  });

  it("take the owner's place, move and delete, each fenced as any placement write is", async () => {
    const server = await serve(owned());
    const auth = { authorization: `Bearer ${issuer.token("alice")}` };
    const placed = await write(server, "PUT", "bench-1", auth, tableRecord("assets/bench.glb"));
    expect(placed.status).toBe(200);
    const { seq } = (await placed.json()) as { seq: number };
    expect(seq).toBe(1);
    const stale = await write(server, "PUT", "bench-1", { ...auth, "if-match": '"7"' }, tableRecord("assets/bench.glb"));
    expect(stale.status).toBe(412);
    const moved = await write(server, "PUT", "bench-1", { ...auth, "if-match": `"${seq}"` }, tableRecord("assets/bench.glb"));
    expect(moved.status).toBe(200);
    const gone = await write(server, "DELETE", "bench-1", { ...auth, "if-match": '"2"' });
    expect(gone.status).toBe(200);
    expect(await (await fetch(`${server.url}/entities`)).json()).toMatchObject({ world_seq: 3, placements: [] });
  });

  it("a world that names an owner but trusts no issuer refuses every write, as 401", async () => {
    const server = await serve({ owner: `${issuer.url}#alice` });
    const res = await write(server, "PUT", "bench-1", { authorization: `Bearer ${issuer.token("alice")}` }, tableRecord("assets/bench.glb"));
    expect(res.status).toBe(401);
  });
});

describe("a world with no owner", () => {
  it("is the open world it was: a write with no pass is taken", async () => {
    const server = await serve();
    const res = await write(server, "PUT", "bench-1", {}, tableRecord("assets/bench.glb"));
    expect(res.status).toBe(200);
  });
});
