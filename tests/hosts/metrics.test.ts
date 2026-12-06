// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What an operator can see of each world: counts and timings through a
 * meter, a `/metrics` page when asked for, and one JSON line per write.
 *
 * The core takes an optional meter shaped like OpenTelemetry's (a counter
 * that adds, a histogram that records, each with attributes), so an
 * operator's own OpenTelemetry meter can be handed straight in. With none,
 * the core does no metrics work at all. The process host scopes each
 * world's meter with the world's id, so two worlds are never counted
 * together. Nothing about a credential ever reaches a metric or a log.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorldOS, type Meter } from "../../src/index.js";
import { createMemoryHost } from "../../src/host-memory/index.js";
import { serveWorlds, type WorldsServer } from "../../src/host-process/worlds.js";
import { tableRecord } from "../floor/fixture.js";

type Attrs = Record<string, string | number>;
interface Seen {
  name: string;
  value: number;
  attrs: Attrs;
}

/** A meter that remembers every add and record. */
function recorder(): { meter: Meter; adds: Seen[]; records: Seen[] } {
  const adds: Seen[] = [];
  const records: Seen[] = [];
  return {
    adds,
    records,
    meter: {
      createCounter: (name) => ({ add: (value, attrs = {}) => void adds.push({ name, value, attrs }) }),
      createHistogram: (name) => ({ record: (value, attrs = {}) => void records.push({ name, value, attrs }) }),
    },
  };
}

const record = {
  prefab_ref: "cafe-table",
  transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
};
const put = (id: string, body: unknown = record) => ({ principal: "open-world", attachment: "t", op: "put" as const, path: `entities/${id}`, body });

describe("the core counts and times what it does, through the meter its host gives it", () => {
  it("counts an accepted write and a refused one by op, outcome and code", async () => {
    const { meter, adds } = recorder();
    const host = createMemoryHost();
    host.meter = meter;
    const wos = createWorldOS(host);
    await wos.submit(put("a"));
    await expect(wos.submit(put("b", { nonsense: true }))).rejects.toMatchObject({ code: "INVALID_RECORD" });
    const ops = adds.filter((a) => a.name === "worldos.ops");
    expect(ops).toEqual([
      { name: "worldos.ops", value: 1, attrs: { op: "put", outcome: "accepted" } },
      { name: "worldos.ops", value: 1, attrs: { op: "put", outcome: "refused", code: "INVALID_RECORD" } },
    ]);
  });

  it("times authorize and persist for a write it accepts, in milliseconds by the host's clock", async () => {
    const { meter, records } = recorder();
    let t = 1_000;
    const host = createMemoryHost();
    host.clock = { now: () => (t += 5) };
    host.meter = meter;
    await createWorldOS(host).submit(put("a"));
    const names = records.map((r) => r.name);
    expect(names).toContain("worldos.authorize.duration");
    expect(names).toContain("worldos.persist.duration");
    for (const r of records.filter((x) => x.name.endsWith(".duration"))) expect(r.value).toBeGreaterThan(0);
  });

  it("times each snapshot and records how many placements it held", async () => {
    const { meter, records } = recorder();
    const host = createMemoryHost();
    host.meter = meter;
    const wos = createWorldOS(host);
    await wos.submit(put("a"));
    await wos.submit(put("b"));
    await wos.snapshot();
    expect(records.filter((r) => r.name === "worldos.snapshot.placements").map((r) => r.value)).toEqual([2]);
    expect(records.some((r) => r.name === "worldos.snapshot.duration")).toBe(true);
  });

  it("with no meter, creates nothing and writes as before", async () => {
    const wos = createWorldOS(createMemoryHost());
    expect(await wos.submit(put("a"))).toMatchObject({ seq: 1 });
  });
});

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

function root(worlds: string[]): string {
  const r = mkdtempSync(join(tmpdir(), "worlds-metrics-"));
  cleanup.push(() => rmSync(r, { recursive: true, force: true }));
  for (const id of worlds) {
    mkdirSync(join(r, id, "assets"), { recursive: true });
    writeFileSync(join(r, id, "assets", "bench.glb"), "");
  }
  return r;
}

async function serve(worlds: string[], extra: Record<string, unknown> = {}): Promise<WorldsServer> {
  const server = await serveWorlds({ dir: root(worlds), store: "json", ...extra });
  cleanup.push(() => server.close());
  return server;
}

const write = (server: WorldsServer, world: string, id: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.url}/${world}/entities/${id}`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("the process host keeps each world's counts apart", () => {
  it("scopes every count with the world it belongs to", async () => {
    const { meter, adds } = recorder();
    const server = await serve(["garden", "loft"], { meter });
    expect((await write(server, "garden", "b1", tableRecord("assets/bench.glb"))).status).toBe(200);
    expect((await write(server, "garden", "b2", tableRecord("assets/bench.glb"))).status).toBe(200);
    expect((await write(server, "loft", "b1", { nonsense: true })).status).toBe(400);
    const ops = adds.filter((a) => a.name === "worldos.ops");
    expect(ops.filter((a) => a.attrs["world"] === "garden" && a.attrs["outcome"] === "accepted")).toHaveLength(2);
    expect(ops.filter((a) => a.attrs["world"] === "loft")).toEqual([
      { name: "worldos.ops", value: 1, attrs: { world: "loft", op: "put", outcome: "refused", code: "INVALID_RECORD" } },
    ]);
  });

  it("records a world's store size after each accepted write", async () => {
    const { meter, records } = recorder();
    const server = await serve(["garden"], { meter });
    await write(server, "garden", "b1", tableRecord("assets/bench.glb"));
    const sizes = records.filter((r) => r.name === "worldos.store.bytes");
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.at(-1)!.attrs).toEqual({ world: "garden" });
    expect(sizes.at(-1)!.value).toBeGreaterThan(0);
  });
});

describe("/metrics, when the operator asks for it", () => {
  it("answers every world's counts in the Prometheus text format", async () => {
    const server = await serve(["garden", "loft"], { metrics: true });
    await write(server, "garden", "b1", tableRecord("assets/bench.glb"));
    await write(server, "loft", "b1", { nonsense: true });
    const res = await fetch(`${server.url}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    const text = await res.text();
    expect(text).toContain('worldos_ops_total{op="put",outcome="accepted",world="garden"} 1');
    expect(text).toContain('worldos_ops_total{code="INVALID_RECORD",op="put",outcome="refused",world="loft"} 1');
    expect(text).toMatch(/worldos_persist_duration_count\{world="garden"\} 1/);
  });

  it("is not there unless asked for: /metrics is then a world that is not here", async () => {
    const server = await serve(["garden"]);
    expect((await fetch(`${server.url}/metrics`)).status).toBe(404);
  });
});

describe("one JSON line per write, when the operator asks for them", () => {
  it("names the world, the principal, the op, the path and the outcome, and never the credential", async () => {
    const lines: string[] = [];
    const server = await serve(["garden"], { log: (line: string) => lines.push(line) });
    const TOKEN = "eyJhbGciOiJSUzI1NiJ9.secret-token-body.signature";
    await write(server, "garden", "b1", tableRecord("assets/bench.glb"));
    await write(server, "garden", "b2", { nonsense: true }, { authorization: `Bearer ${TOKEN}` });
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const writes = parsed.filter((p) => p["event"] === "write");
    expect(writes[0]).toMatchObject({ level: "info", world: "garden", principal: "open-world", op: "put", path: "entities/b1", outcome: "accepted", seq: 1 });
    expect(writes.some((w) => w["outcome"] === "refused" && w["level"] === "warn" && typeof w["code"] === "string")).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain("secret-token-body");
      expect(l).not.toContain(TOKEN);
    }
    for (const p of parsed) expect(typeof p["time"]).toBe("string");
  });
});
