#!/usr/bin/env node
// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Serve one world over the namespace, then open the URL it prints.
 *
 *   node examples/floor-serve.mjs [world-dir] [port]
 *
 * Ctrl-C and start it again: the world is where you left it.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { serveFloor } from "../dist/host-process/http.js";

const dir = resolve(process.argv[2] ?? mkdtempSync(join(tmpdir(), "floor-")));
const wanted = Number(process.argv[3] ?? 8787);

mkdirSync(join(dir, "assets"), { recursive: true });
if (!existsSync(join(dir, "assets", "cafe-table.glb"))) {
  // The palette reads the FILENAME and never opens the file, so a
  // placeholder is enough to see the whole loop.
  writeFileSync(join(dir, "assets", "cafe-table.glb"), "");
}

/**
 * A busy port must not be a stack trace. Leaving a server running from an
 * earlier session is the single most likely way this goes wrong, and the
 * raw EADDRINUSE dump tells someone trying the Floor for the first time
 * nothing about what to do. Fall back to a free port and say so.
 */
let server;
try {
  server = await serveFloor({ dir, port: wanted, store: "json" });
} catch (error) {
  if (error?.code !== "EADDRINUSE") throw error;
  server = await serveFloor({ dir, port: 0, store: "json" });
  console.log(`\n  note:   port ${wanted} was busy — probably a server you left running.`);
  console.log(`          Using a free port instead; pass one explicitly to choose.`);
}

console.log(`\n  world:  ${dir}`);
console.log(`  store:  ${join(dir, "world.json")}`);
console.log(`\n  open:   ${server.url}\n`);

process.on("SIGINT", async () => {
  await server.close();
  process.exit(0);
});
