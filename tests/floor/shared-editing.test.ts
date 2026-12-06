// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * Shared editing on an owned world. The store writes as the person whose
 * pass it verified, and the grants table decides (§5.2): the owner is
 * seeded with `owner`, `palette` and `placement`, and grants others
 * `placement` or `palette` by `acl/<principal>`, with the name the owner
 * knows them by, or to everyone signed in through the `signed-in`
 * principal. `acl/self` tells a visitor what they hold.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer, type OpenWorldOptions } from "../../src/host-process/http.js";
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

const owned = () => ({
  identity: { issuers: [{ issuer: issuer.url, clients: ["world-client"] }] },
  owner: `${issuer.url}#alice`,
});

async function serve(config: object | null = owned(), opts: OpenWorldOptions = {}, dir = makeWorldDir(["bench.glb"])): Promise<{ server: FloorServer; dir: string }> {
  cleanup.push(() => removeWorldDir(dir));
  if (config) writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(config));
  const server = await serveFloor({ dir, store: "json", ...opts });
  cleanup.push(() => server.close());
  return { server, dir };
}

const as = (sub: string, from: TestIssuer = issuer) => ({ authorization: `Bearer ${from.token(sub)}` });
const name = (sub: string) => `${issuer.url}#${sub}`;

const call = (server: FloorServer, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  fetch(`${server.url}/${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const place = (server: FloorServer, id: string, headers: Record<string, string>) => call(server, "PUT", `entities/${id}`, headers, tableRecord("assets/bench.glb"));
const grant = (server: FloorServer, who: string, scopes: string[], headers = as("alice")) => call(server, "PUT", `acl/${encodeURIComponent(who)}`, headers, { scopes });

describe("the owner of a new world", () => {
  it("holds owner, palette and placement from the start, and the first write is still seq 1", async () => {
    const { server } = await serve();
    const self = await call(server, "GET", "acl/self", as("alice"));
    expect(self.status).toBe(200);
    expect(((await self.json()) as { scopes: string[] }).scopes.sort()).toEqual(["owner", "palette", "placement"]);
    const placed = await place(server, "bench-1", as("alice"));
    expect(placed.status).toBe(200);
    expect(((await placed.json()) as { seq: number }).seq).toBe(1);
  });

  it("holds no open grant: the Floor's open-world principal is not seeded", async () => {
    const { server } = await serve();
    const { grants } = (await (await call(server, "GET", "acl", as("alice"))).json()) as { grants: Array<{ principal: string }> };
    expect(grants.map((g) => g.principal)).toEqual([name("alice")]);
  });
});

describe("a grant by acl/<principal>", () => {
  it("lets the grantee place, move and delete, and nothing more", async () => {
    const { server } = await serve();
    expect((await place(server, "bench-1", as("bob"))).status).toBe(403);
    expect((await grant(server, name("bob"), ["placement"])).status).toBe(200);
    const placed = await place(server, "bench-1", as("bob"));
    expect(placed.status).toBe(200);
    const { seq } = (await placed.json()) as { seq: number };
    expect((await call(server, "PUT", "entities/bench-1", { ...as("bob"), "if-match": `"${seq}"` }, tableRecord("assets/bench.glb"))).status).toBe(200);
    expect((await call(server, "DELETE", "entities/bench-1", { ...as("bob"), "if-match": `"${seq + 1}"` })).status).toBe(200);
    expect((await grant(server, name("carol"), ["placement"], as("bob"))).status).toBe(403);
    expect((await call(server, "GET", "acl", as("bob"))).status).toBe(403);
    expect(((await (await call(server, "GET", "acl/self", as("bob"))).json()) as { scopes: string[] }).scopes).toEqual(["placement"]);
  });

  it("revoked, refuses the grantee's next write", async () => {
    const { server } = await serve();
    await grant(server, name("bob"), ["placement"]);
    expect((await place(server, "bench-1", as("bob"))).status).toBe(200);
    expect((await call(server, "DELETE", `acl/${encodeURIComponent(name("bob"))}`, as("alice"))).status).toBe(200);
    const after = await place(server, "bench-2", as("bob"));
    expect(after.status).toBe(403);
    expect(((await after.json()) as { code: string }).code).toBe("FORBIDDEN");
  });

  it("is listed for the owner, and only for the owner", async () => {
    const { server } = await serve();
    await grant(server, name("bob"), ["placement", "palette"]);
    const res = await call(server, "GET", "acl", as("alice"));
    expect(res.status).toBe(200);
    const { grants } = (await res.json()) as { grants: Array<{ principal: string; scopes: string[] }> };
    expect(grants.find((g) => g.principal === name("bob"))?.scopes.sort()).toEqual(["palette", "placement"]);
  });

  it("takes only placement and palette, never owner, and never the owner's own row", async () => {
    const { server } = await serve();
    const owner = await grant(server, name("bob"), ["owner"]);
    expect(owner.status).toBe(400);
    expect(((await owner.json()) as { code: string }).code).toBe("INVALID_RECORD");
    expect((await grant(server, name("alice"), ["placement"])).status).toBe(403);
    expect((await grant(server, "open-world", ["placement"])).status).toBe(400);
    expect((await call(server, "GET", "acl/self", as("alice"))).status).toBe(200);
    expect(((await (await call(server, "GET", "acl/self", as("alice"))).json()) as { scopes: string[] }).scopes).toContain("owner");
  });
});

describe("a grant's label", () => {
  it("is the name the owner knows the person by, kept with the grant and listed for the owner", async () => {
    const { server } = await serve();
    const res = await call(server, "PUT", `acl/${encodeURIComponent(name("bob"))}`, as("alice"), { scopes: ["placement"], label: "Bob Smith" });
    expect(res.status).toBe(200);
    const { grants } = (await (await call(server, "GET", "acl", as("alice"))).json()) as { grants: Array<{ principal: string; label?: string }> };
    expect(grants.find((g) => g.principal === name("bob"))?.label).toBe("Bob Smith");
  });

  it("is plain text of at most 80 characters, and is not kept for a grant taken away", async () => {
    const { server, dir } = await serve();
    expect((await call(server, "PUT", `acl/${encodeURIComponent(name("bob"))}`, as("alice"), { scopes: ["placement"], label: 7 })).status).toBe(400);
    await call(server, "PUT", `acl/${encodeURIComponent(name("bob"))}`, as("alice"), { scopes: ["placement"], label: "x".repeat(200) });
    const { grants } = (await (await call(server, "GET", "acl", as("alice"))).json()) as { grants: Array<{ principal: string; label?: string }> };
    expect(grants.find((g) => g.principal === name("bob"))?.label).toHaveLength(80);
    await call(server, "DELETE", `acl/${encodeURIComponent(name("bob"))}`, as("alice"));
    expect(readFileSync(join(dir, "people.json"), "utf8")).not.toContain("xxxx");
  });

  it("is written by the owner only", async () => {
    const { server } = await serve();
    await grant(server, name("bob"), ["placement"]);
    expect((await call(server, "PUT", `acl/${encodeURIComponent(name("carol"))}`, as("bob"), { scopes: ["placement"], label: "Carol" })).status).toBe(403);
  });
});

describe("invite links", () => {
  it("are gone: the store routes no acl/invites", async () => {
    const { server } = await serve();
    expect((await call(server, "POST", "acl/invites", as("alice"), { scopes: ["placement"], label: "x" })).status).toBe(404);
  });
});

describe("the signed-in principal", () => {
  it("granted placement, lets anyone with a verified pass write, and still nobody without one", async () => {
    const { server } = await serve();
    expect((await place(server, "bench-1", as("dave"))).status).toBe(403);
    expect((await grant(server, "signed-in", ["placement"])).status).toBe(200);
    expect((await place(server, "bench-1", as("dave"))).status).toBe(200);
    expect((await place(server, "bench-2", {})).status).toBe(401);
    expect((await place(server, "bench-3", as("dave", other))).status).toBe(401);
    expect(((await (await call(server, "GET", "acl/self", as("erin"))).json()) as { scopes: string[] }).scopes).toEqual(["placement"]);
  });
});

describe("acl/self", () => {
  it("is private to the asker and never in the snapshot", async () => {
    const { server } = await serve();
    await grant(server, name("bob"), ["placement"]);
    const res = await call(server, "GET", "acl/self", as("bob"));
    expect(res.headers.get("cache-control")).toMatch(/private/);
    expect(res.headers.get("cache-control")).toMatch(/no-store/);
    expect(JSON.stringify(await (await fetch(`${server.url}/entities`)).json())).not.toContain("bob");
    expect((await call(server, "GET", "acl/self")).status).toBe(401);
  });

  it("on the open Floor, answers placement with no pass", async () => {
    const { server } = await serve(null);
    const res = await call(server, "GET", "acl/self");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { scopes: string[] }).scopes).toEqual(["placement"]);
  });

  it("is open to a page on another origin, as the placement paths are", async () => {
    const { server } = await serve();
    const pre = await fetch(`${server.url}/acl/invites`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-methods")).toMatch(/POST/);
  });
});

describe("a world made before owners were seeded", () => {
  it("gives the owner its grants when it is opened with an owner", async () => {
    const dir = makeWorldDir(["bench.glb"]);
    cleanup.push(() => removeWorldDir(dir));
    const floor = await serveFloor({ dir, store: "json" });
    expect((await place(floor, "bench-1", {})).status).toBe(200);
    await floor.close();
    writeFileSync(join(dir, "worldos.config.json"), JSON.stringify(owned()));
    const reopened = await serveFloor({ dir, store: "json" });
    cleanup.push(() => reopened.close());
    expect(((await (await call(reopened, "GET", "acl/self", as("alice"))).json()) as { scopes: string[] }).scopes.sort()).toEqual(["owner", "palette", "placement"]);
    expect((await place(reopened, "bench-2", as("alice"))).status).toBe(200);
    expect((await place(reopened, "bench-3", as("bob"))).status).toBe(403);
  });
});
