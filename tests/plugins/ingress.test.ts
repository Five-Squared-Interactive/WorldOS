// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The `plugin:` prefix is the plugin host's (`worldos-plugin-hosting.md`
 * §2.1). A shell that could present a plugin's attachment
 * would collide with its `rid` acks and, once leases exist, release them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveFloor, type FloorServer } from "../../src/host-process/http.js";

let server: FloorServer | undefined;
let dir: string | undefined;
afterEach(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  server = undefined;
  dir = undefined;
});

const record = { prefab_ref: "cube", transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } } };

describe("the HTTP ingress and the plugin: prefix", () => {
  it("refuses an attachment that claims to be a plugin's", async () => {
    dir = mkdtempSync(join(tmpdir(), "wos-ingress-"));
    server = await serveFloor({ dir, store: "json" });
    const res = await fetch(`${server.url}/entities/a`, { method: "PUT", headers: { "content-type": "application/json", "x-attachment": "plugin:w:abc" }, body: JSON.stringify(record) });
    expect(res.status).toBe(403);
    const ok = await fetch(`${server.url}/entities/a`, { method: "PUT", headers: { "content-type": "application/json", "x-attachment": "shell-1" }, body: JSON.stringify(record) });
    expect(ok.status).toBe(200);
  });
});
