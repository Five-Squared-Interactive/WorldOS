// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A writer vouched for by the host in front of this store (`serveWorlds({ reader })`). That host decides who may
 * edit some worlds: it checks its own pass for one world, then sends the write on with the reader credential it holds
 * and the writer it vouches for in `X-Store-Writer`. The store takes that writer only from a request carrying the
 * credential; from anyone else the header means nothing, and a write still needs a pass the world verifies. The
 * world's grants then decide what the writer may do, as for any writer.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";
import { tableRecord } from "../floor/fixture.js";

const READER = "a-reader-credential-only-the-host-holds";
const OWNER = "https://passes.example#alice";

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function serve(reader: string | null = READER): Promise<WorldsServer> {
  const root = mkdtempSync(join(tmpdir(), "worlds-fronted-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "made", "assets"), { recursive: true });
  writeFileSync(join(root, "made", "assets", "bench.glb"), "glTF");
  writeFileSync(
    join(root, "made", "worldos.config.json"),
    JSON.stringify({ identity: { issuers: [{ issuer: "https://passes.example", clients: ["world-client"] }] }, owner: OWNER }),
  );
  const server = await serveWorlds({ dir: root, store: "json", ...(reader ? { reader } : {}) });
  cleanup.push(() => server.close());
  return server;
}

const put = (server: WorldsServer, headers: Record<string, string>) =>
  fetch(`${server.url}/made/entities/bench-1`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(tableRecord("assets/bench.glb")),
  });

describe("a writer the host in front of the store vouches for", () => {
  it("writes as that writer when the request carries the reader credential", async () => {
    const server = await serve();
    const res = await put(server, { "x-store-reader": READER, "x-store-writer": OWNER });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it("is nobody from a request without the credential, or with a wrong one", async () => {
    const server = await serve();
    expect((await put(server, { "x-store-writer": OWNER })).status).toBe(401);
    expect((await put(server, { "x-store-reader": "guess", "x-store-writer": OWNER })).status).toBe(401);
  });

  it("is held to the world's grants: a vouched writer who is not the owner is refused", async () => {
    const server = await serve();
    expect((await put(server, { "x-store-reader": READER, "x-store-writer": "https://passes.example#bob" })).status).toBe(403);
  });

  it("is nobody when the store has no reader credential configured", async () => {
    const server = await serve(null);
    expect((await put(server, { "x-store-reader": READER, "x-store-writer": OWNER })).status).toBe(401);
  });
});
