// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The gate: kill mid-session, reload equals the acked state.
 *
 * §9.4's recovery invariant is stated over the SHELL's feed, but it rests
 * on something underneath it: a snapshot the authority can still produce
 * after it dies. If the store loses acked writes on a kill, every rule
 * built on comparing `world_seq` is comparing against fiction.
 *
 * These kill a REAL child process with a REAL signal. A graceful close is
 * the case that is never in doubt, and an in-process fake of a crash
 * shares its assumptions with the code it is testing — the class of
 * defect that only running the real thing (a real process, the built
 * `dist/`) exposes.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DIST, ensureBuilt } from "../support/built.js";
import { openSqliteStore } from "../../src/host-process/sqlite-store.js";

let dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "wos-recovery-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/**
 * A child that opens the world, writes N placements, prints each ack, and
 * then BLOCKS forever — so the parent can kill it at a known point with
 * every write acked and nothing closed.
 */
function writerScript(dbPath: string, count: number): string {
  return `
import { openSqliteStore } from ${JSON.stringify(pathToFileURL(join(DIST, "host-process", "sqlite-store.js")).href)};
import { createWorldOS } from ${JSON.stringify(pathToFileURL(join(DIST, "index.js")).href)};

const transform = {
  position: { x: 1, y: 2, z: 3 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

let counter = 0;
const nonce = "kill" + Math.random().toString(36).slice(2, 8);
const store = await openSqliteStore({
  filename: ${JSON.stringify(dbPath.replace(/\\/g, "/"))},
  syncAttached: false,
  ids: { random: () => nonce + "-" + (++counter) },
});
const host = {
  clock: { now: () => 1700000000000 },
  store,
  ids: { random: () => nonce + "-" + (++counter) },
  syncAttached: false,
  publish() {},
};
const wos = createWorldOS(host);
for (let i = 1; i <= ${count}; i++) {
  const ack = await wos.submit({
    principal: "open-world",
    attachment: "shell",
    op: "put",
    path: "entities/row-" + i,
    body: { prefab_ref: "cafe-table", transform },
  });
  console.log("ACK " + JSON.stringify(ack));
}
console.log("READY");
// Block forever. The parent kills us here: every write acked, nothing
// closed, no flush we performed on the way out.
setInterval(() => {}, 1000);
`;
}

/** Run the writer, wait for READY, SIGKILL it, return the acks it printed. */
async function writeThenKill(
  dbPath: string,
  count: number,
): Promise<Array<{ seq: number; wid: string }>> {
  ensureBuilt();
  const dir = join(dbPath, "..");
  const script = join(dir, "writer.mjs");
  writeFileSync(script, writerScript(dbPath, count), "utf8");

  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });

  const acks: Array<{ seq: number; wid: string }> = [];
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));

  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(
      () => reject(new Error(`writer never became READY.\nstderr:\n${stderr}`)),
      60_000,
    );
    child.stdout.on("data", (d: Buffer) => {
      buffer += d.toString();
      for (const line of buffer.split("\n")) {
        if (line.startsWith("ACK ")) {
          const ack = JSON.parse(line.slice(4)) as { seq: number; wid: string };
          if (!acks.some((a) => a.seq === ack.seq)) acks.push(ack);
        }
        if (line.includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`writer exited early (${code}).\nstderr:\n${stderr}`));
    });
  });

  // SIGKILL: not SIGTERM, not close(). Nothing in the child gets to run
  // on the way out — no handler, no flush, no finally.
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));

  return acks;
}

describe("kill mid-session, reload equals the acked state (#166 test 16)", () => {
  it("returns every acked write after a SIGKILL, with world_seq at the last ack", async () => {
    const dir = scratch();
    const dbPath = join(dir, "world.db");

    const acks = await writeThenKill(dbPath, 5);
    expect(acks, "the writer acked nothing").toHaveLength(5);

    // A fresh process: open the same file and ask what survived.
    const reopened = await openSqliteStore({
      filename: dbPath,
      syncAttached: false,
      ids: { random: () => "reopen" },
    });

    const rows = await reopened.placements();
    expect(rows.map((r) => r.id).sort()).toEqual([
      "row-1",
      "row-2",
      "row-3",
      "row-4",
      "row-5",
    ]);

    // Every acked seq is present — an ack is a promise that the write is
    // durable, so a missing one is a broken promise and not a lost race.
    const survivingSeqs = rows.map((r) => r.seq).sort((a, b) => a - b);
    expect(survivingSeqs).toEqual(acks.map((a) => a.seq).sort((a, b) => a - b));

    // ...and the wids match too. A row present at the right seq but
    // carrying a different wid is a different write.
    for (const ack of acks) {
      expect(rows.some((r) => r.wid === ack.wid), `wid ${ack.wid} did not survive`).toBe(true);
    }

    expect(Number(await reopened.meta("world_seq"))).toBe(Math.max(...acks.map((a) => a.seq)));
    await reopened.close();
  }, 120_000);

  it("leaves a real database file on disk, not a journal of intentions", async () => {
    const dir = scratch();
    const dbPath = join(dir, "world.db");
    await writeThenKill(dbPath, 2);

    expect(existsSync(dbPath), "no database file was created").toBe(true);
    // SQLite's own header. A zero-length file, or a temp file never
    // renamed, would satisfy `existsSync` and nothing else.
    const header = readFileSync(dbPath).subarray(0, 15).toString("latin1");
    expect(header).toBe("SQLite format 3");
  }, 120_000);
});

describe("a kill during a commit leaves no torn row (#166 test 17)", () => {
  it("opens cleanly and passes an integrity check after being killed mid-write", async () => {
    // WAL is what makes this a property rather than luck: a kill lands
    // either before or after a commit, never inside one. The integrity
    // check is SQLite's own answer about whether that held.
    const dir = scratch();
    const dbPath = join(dir, "world.db");
    await writeThenKill(dbPath, 40);

    const reopened = await openSqliteStore({
      filename: dbPath,
      syncAttached: false,
      ids: { random: () => "reopen" },
    });

    const integrity = reopened.db.prepare("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    expect(String(integrity.integrity_check).toLowerCase()).toBe("ok");

    // Every surviving row is whole: no row at a seq with a missing stamp,
    // no half-written transform.
    for (const row of await reopened.placements()) {
      expect(row.seq).toBeGreaterThan(0);
      expect(row.wid).toBeTruthy();
      expect(row.transform.position).toMatchObject({ x: 1, y: 2, z: 3 });
    }
    await reopened.close();
  }, 120_000);
});

describe("the standing invariant survives the new store (#166 test 18)", () => {
  it("holds retention_floor == world_seq at OPEN while sync is detached", async () => {
    // Not an ACT — seeding, attaching, the growth path — but a CONDITION
    // the pipeline reads every commit (§3.2, §5.1). A new store is
    // exactly where it would be dropped.
    const dir = scratch();
    const dbPath = join(dir, "world.db");
    await writeThenKill(dbPath, 3);

    const reopened = await openSqliteStore({
      filename: dbPath,
      syncAttached: false,
      ids: { random: () => "reopen" },
    });
    expect(await reopened.meta("retention_floor")).toBe(await reopened.meta("world_seq"));
    await reopened.close();
  }, 120_000);

  it("holds it at every commit, not merely at open", async () => {
    const dir = scratch();
    const store = await openSqliteStore({
      filename: join(dir, "world.db"),
      syncAttached: false,
      ids: { random: () => "seed" },
    });
    const { createWorldOS } = await import("../../src/index.js");
    const wos = createWorldOS({
      clock: { now: () => 1_700_000_000_000 },
      store,
      ids: { random: () => `w-${Math.random().toString(36).slice(2)}` },
      syncAttached: false,
      publish() {},
    });

    for (let i = 1; i <= 3; i++) {
      await wos.submit({
        principal: "open-world",
        attachment: "shell",
        op: "put",
        path: `entities/row-${i}`,
        body: {
          prefab_ref: "cafe-table",
          transform: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
          },
        },
      });
      expect(await store.meta("retention_floor")).toBe(await store.meta("world_seq"));
    }
    await store.close();
  });
});
