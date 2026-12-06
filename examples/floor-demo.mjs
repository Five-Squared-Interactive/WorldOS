#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The Floor, end to end — the walkthrough you can run.
 *
 *   node examples/floor-demo.mjs [world-dir] [some-model.glb]
 *
 * With no arguments it makes a scratch world in the OS temp directory and
 * drops in a placeholder asset. Point it at a real `.glb` to use your own.
 *
 * Run it twice on the same directory: the second run finds the world
 * where the first one left it, which is the whole claim — persisted
 * truth, no sync required.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createWorldOS } from "../dist/index.js";
import { createProcessHost } from "../dist/host-process/index.js";
// The merge is the SHELL's job (§2.1): the authority serves sparse
// placements and prefab documents, and never merges them.
import { resolveEntities } from "../dist/resolve.js";

const dir = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "floor-")));
const asset = process.argv[3];

mkdirSync(join(dir, "assets"), { recursive: true });
if (asset) {
  copyFileSync(asset, join(dir, "assets", basename(asset)));
} else if (!existsSync(join(dir, "assets", "cafe-table.glb"))) {
  // A placeholder is enough: the Floor's palette reads the FILENAME and
  // never opens the file. Nothing here parses glTF — that is the engine's
  // job, and keeping the boundary honest is why a bare drop works at all.
  writeFileSync(join(dir, "assets", "cafe-table.glb"), "");
}

// The Floor demo keeps the JSON binding (§3.2): a floor with no
// dependencies is the thing this demonstrates. Pass store: "sqlite"
// to see the upgrade.
const host = await createProcessHost({ dir, store: "json" });
const wos = createWorldOS(host);

console.log(`world:   ${dir}`);
console.log(`store:   ${join(dir, "world.json")}\n`);

// Step 4: a bare .glb synthesizes a prefab. No sidecar, no ceremony.
const palette = await wos.palette();
console.log("palette:", palette.prefabs.map((p) => p.label).join(", ") || "(empty)");

// Steps 6-10: two shells place something. Different attachments, and both
// use rid "1" — the ordinary per-session counter — which is exactly the
// collision that must NOT dedupe one visitor into another's ack.
const before = (await wos.snapshot()).world_seq;
for (const [tab, id] of [["tab-a", `chair-${before + 1}`], ["tab-b", `chair-${before + 2}`]]) {
  const ack = await wos.submit({
    principal: "open-world",
    attachment: tab,
    rid: "1",
    op: "put",
    path: `entities/${id}`,
    body: {
      prefab_ref: palette.prefabs[0]?.label ?? "cafe-table",
      transform: {
        position: { x: before + 1, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
      },
      overrides: { placed_by: tab },
    },
  });
  console.log(`${tab} placed ${id} -> seq ${ack.seq}, wid ${ack.wid}, precondition ${ack.precondition}`);
}

// Steps 11-12: read it back and resolve. This is what a shell hands the
// engine — defaults, then overrides, then the placement transform.
const snapshot = await wos.snapshot();
console.log(`\nsnapshot: world_seq ${snapshot.world_seq}, ${snapshot.placements.length} placement(s), ${snapshot.tombstones.length} tombstone(s), floors ${snapshot.tombstone_floor}/${snapshot.retention_floor}`);
const resolved = await resolveEntities(snapshot, { prefabs: async () => (await wos.palette()).prefabs });
for (const entity of resolved) {
  console.log(`  ${entity.id}  ${JSON.stringify(entity.transform)}  ${JSON.stringify(entity.properties)}`);
}

// Step 9, the part that is invisible until it matters: while no sync is
// attached, the retention floor tracks world_seq in the commit's own
// transaction. It is the whole of what a sync-less world owes the
// detectability machinery.
const meta = JSON.parse(readFileSync(join(dir, "world.json"), "utf8")).meta;
console.log(`\nmeta: ${JSON.stringify(meta)}`);
console.log(`\nRun it again on the same directory and the world is still there:`);
console.log(`  node examples/floor-demo.mjs ${dir}`);
