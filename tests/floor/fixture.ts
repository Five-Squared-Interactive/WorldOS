// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The Floor probe's test fixture.
 *
 * Everything here is written against the CONTRACT the detailed design
 * states — `createWorldOS(host)` with injected capabilities (§7), the
 * ingress envelope, the ack shape — and never against an implementation.
 * Where the design leaves a choice (SQLite or a JSON file behind the same
 * `PlacementsStore` contract at Floor scale), the tests assert the
 * contract's observable state and not the engine, because the design's
 * own rule is that the split is by capability and never by what a store
 * is built from.
 *
 * The Floor takes the JSON binding BY NAME. §3.2: "The Floor MAY
 * substitute a JSON file behind the same `PlacementsStore` contract;
 * SQLite is the upgrade, not the floor." The process host defaults to
 * SQLite, so asking for JSON explicitly is what keeps the Floor the
 * dependency-free thing it is meant to demonstrate — rather than whatever
 * the default happens to be. The SQLite binding is covered by
 * the core suite (it is a host factory) and by its own schema and
 * recovery gates.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorldOS, type WorldOS } from "../../src/index.js";
import { createProcessHost, type ProcessHost } from "../../src/host-process/index.js";

/** A world directory with the given bare assets dropped into `assets/`. */
export function makeWorldDir(files: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "floor-probe-"));
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const f of files) writeFileSync(join(dir, "assets", f), "");
  return dir;
}

export function removeWorldDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * A booted Floor: process host over a real directory, sync NOT attached.
 *
 * `syncAttached` is false for every Floor case, which is what puts the
 * store under §5.1's standing invariant — `retention_floor == world_seq`
 * while no sync is attached. Tests that care assert it directly rather
 * than trusting the boot.
 */
export async function bootFloor(dir: string): Promise<{ wos: WorldOS; host: ProcessHost }> {
  const host = await createProcessHost({ dir, syncAttached: false, store: "json" });
  return { wos: createWorldOS(host), host };
}

/**
 * The same world with sync ATTACHED — the one setup that can create a gap
 * between `world_seq` and `retention_floor`, since §5.1's invariant is
 * scoped to `syncAttached === false`. Used only to build the state the
 * Floor's open-time enforcement has to repair; the Floor itself never
 * runs attached.
 */
export async function bootAuthority(dir: string): Promise<{ wos: WorldOS; host: ProcessHost }> {
  const host = await createProcessHost({ dir, syncAttached: true, store: "json" });
  return { wos: createWorldOS(host), host };
}

/** The Floor's open-world principal — §5.1 seeds its grants at creation. */
export const OPEN_WORLD = { principal: "open-world" } as const;

/** A principal holding no grants, for the refusal cases. */
export const STRANGER = { principal: "stranger" } as const;

/** The ingress envelope of §7, with the Floor's usual defaults. */
export function place(
  id: string,
  body: unknown,
  opts: { principal?: string; rid?: string } = {},
) {
  return {
    principal: opts.principal ?? OPEN_WORLD.principal,
    attachment: "test-attachment",
    rid: opts.rid,
    op: "put" as const,
    path: `entities/${id}`,
    body,
  };
}

/** A minimal valid placement-wire record. */
export function tableRecord(prefabRef = "cafe-table") {
  return {
    prefab_ref: prefabRef,
    transform: {
      // `veml-parse`'s Vec3/Quat — one numeric vocabulary across VEML,
      // the store and the wire (§3.3). Objects, never arrays: boundary
      // validation refuses arrays, and a fixture that used them would
      // quietly disagree with the design.
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
    },
  };
}
