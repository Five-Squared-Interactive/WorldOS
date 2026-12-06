// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The process host's HTTP op ingress (§2.0, frozen).
 *
 * The point of these is that HTTP is a BINDING and not a second entrance:
 * every request becomes the same §7 envelope, so the pipeline's refusals
 * and stamps survive the trip rather than being re-implemented at the
 * edge. A route that reached the store without passing authorize would
 * satisfy a shallower test and is exactly what this must exclude.
 */
import { afterEach, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";
import { makeWorldDir, removeWorldDir, tableRecord } from "./fixture.js";

let servers: FloorServer[] = [];
let dirs: string[] = [];

async function serve(files: string[] = ["cafe-table.glb"]) {
  const dir = makeWorldDir(files);
  dirs.push(dir);
  // The Floor's binding, by name — §3.2 permits JSON at Floor scale.
  const server = await serveFloor({ dir, store: "json" });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) removeWorldDir(d);
  servers = [];
  dirs = [];
});

const put = (server: FloorServer, id: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.url}/entities/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

describe("the namespace over HTTP", () => {
  it("serves the snapshot and the palette", async () => {
    const server = await serve();
    expect(await (await fetch(`${server.url}/entities`)).json()).toMatchObject({
      world_seq: 0,
      placements: [],
    });
    expect(await (await fetch(`${server.url}/palette`)).json()).toMatchObject({
      prefabs: [{ label: "cafe-table" }],
    });
  });

  it("places through PUT and returns the ack shape unchanged", async () => {
    const server = await serve();
    const ack = await (await put(server, "table-1", tableRecord())).json();
    expect(ack).toEqual({ seq: 1, wid: expect.any(String), precondition: null });
  });

  it("serves a browser HTML and everything else JSON at the same URL", async () => {
    // Content negotiation, not a second surface: the page fetches the
    // very routes it is served from.
    const server = await serve();
    const html = await fetch(`${server.url}/`, { headers: { accept: "text/html" } });
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(await html.text()).toContain("<!doctype html>");

    const json = await fetch(`${server.url}/`, { headers: { accept: "application/json" } });
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(await json.json()).toHaveProperty("routes");
  });
});

describe("refusals survive the binding", () => {
  it("maps a grammar refusal to 400 and keeps the CODE in the body", async () => {
    // The status is a COARSENING — 404 covers both "no such placement"
    // and "no backend behind this prefix" — so the code travels too.
    const server = await serve();
    const response = await put(server, "bad", { prefab_ref: "cafe-table" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "INVALID_RECORD" });
  });

  it("maps an unrouted path to 404 with UNSUPPORTED_PATH", async () => {
    const server = await serve();
    const response = await fetch(`${server.url}/nonsense`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "UNSUPPORTED_PATH" });
  });

  it("writes nothing when a request is refused", async () => {
    const server = await serve();
    await put(server, "bad", { prefab_ref: "cafe-table" });
    expect(await (await fetch(`${server.url}/entities`)).json()).toMatchObject({ world_seq: 0 });
  });

  it("refuses a body that is not JSON, rather than crashing the server", async () => {
    const server = await serve();
    const response = await fetch(`${server.url}/entities/x`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    // Still serving afterwards — a malformed request is not a kill switch.
    expect((await fetch(`${server.url}/entities`)).status).toBe(200);
  });
});

describe("X-Attachment carries the shell session", () => {
  it("keeps two tabs' colliding rids apart", async () => {
    // The same defect the core had, one layer up: if the binding dropped
    // the header, every HTTP caller would share one attachment and their
    // rids would dedupe each other's writes.
    const server = await serve();
    const a = await put(server, "chair-a", tableRecord(), { "x-attachment": "tab-a", "x-rid": "1" });
    const b = await put(server, "chair-b", tableRecord(), { "x-attachment": "tab-b", "x-rid": "1" });
    expect((await a.json()).seq).toBe(1);
    expect((await b.json()).seq).toBe(2);

    const snapshot = await (await fetch(`${server.url}/entities`)).json();
    expect(snapshot.placements.map((p: { id: string }) => p.id).sort()).toEqual(["chair-a", "chair-b"]);
  });

  it("still dedupes a retry from one tab", async () => {
    const server = await serve();
    const headers = { "x-attachment": "tab-a", "x-rid": "1" };
    const first = await (await put(server, "chair-a", tableRecord(), headers)).json();
    const second = await (await put(server, "chair-a", tableRecord(), headers)).json();
    expect(second).toEqual(first);
    const snapshot = await (await fetch(`${server.url}/entities`)).json();
    expect(snapshot.placements).toHaveLength(1);
  });
});

/**
 * DELETE and the precondition headers.
 *
 * Driven against the built server rather than read: if the core has
 * `delete` and the only network surface answers UNSUPPORTED_PATH, the op
 * is unreachable outside a test. A binding
 * that cannot express an op the core has is a binding that quietly
 * narrows the system.
 */
describe("DELETE tombstones over the wire (#166)", () => {
  it("removes it from the snapshot and stamps an ack", async () => {
    const server = await serve();
    const written = await (await put(server, "table-1", tableRecord())).json();

    const res = await fetch(`${server.url}/entities/table-1`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const ack = (await res.json()) as { seq: number; wid: string };
    expect(ack.seq).toBe(written.seq + 1);
    expect(ack.wid).not.toBe(written.wid);

    const snapshot = (await (await fetch(`${server.url}/entities`)).json()) as {
      world_seq: number;
      placements: unknown[];
    };
    expect(snapshot.placements).toEqual([]);
    expect(snapshot.world_seq).toBe(ack.seq);
  });

  it("refuses a delete of nothing with 412, the status CONFLICT maps to", async () => {
    const server = await serve();
    const res = await fetch(`${server.url}/entities/never-written`, { method: "DELETE" });
    expect(res.status).toBe(412);
    expect((await res.json()).code).toBe("CONFLICT");
  });
});

describe("preconditions off the wire (#166)", () => {
  it("If-Match: <seq> commits on a match and 412s on a mismatch", async () => {
    const server = await serve();
    const first = await (await put(server, "table-1", tableRecord())).json();

    const ok = await put(server, "table-1", tableRecord(), { "if-match": String(first.seq) });
    expect(ok.status).toBe(200);

    const stale = await put(server, "table-1", tableRecord(), { "if-match": String(first.seq) });
    expect(stale.status).toBe(412);
    expect((await stale.json()).code).toBe("CONFLICT");
  });

  it("?if_absent=<floor> holds the three-term assertion through the binding", async () => {
    const server = await serve();
    const fresh = await fetch(`${server.url}/entities/brand-new?if_absent=0`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tableRecord()),
    });
    expect(fresh.status).toBe(200);

    // Now a live row exists, so the same assertion must fail.
    const taken = await fetch(`${server.url}/entities/brand-new?if_absent=1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(tableRecord()),
    });
    expect(taken.status).toBe(412);
  });

  it("refuses a malformed precondition rather than dropping it", async () => {
    // §7 is fail-closed: a guard a client asked for and did not get must
    // never look like one that passed. Silently ignoring an unparseable
    // If-Match would turn a conflict-checked write into a blind one.
    const server = await serve();
    const res = await put(server, "table-1", tableRecord(), { "if-match": "not-a-number" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_RECORD");
  });

  it("refuses two preconditions at once", async () => {
    const server = await serve();
    const res = await fetch(`${server.url}/entities/x?if_absent=0`, {
      method: "PUT",
      headers: { "content-type": "application/json", "if-match": "1" },
      body: JSON.stringify(tableRecord()),
    });
    expect(res.status).toBe(400);
  });
});
