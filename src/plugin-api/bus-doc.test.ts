// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * `BUS.md` is what a plugin in another language is written from, so what
 * it must say is pinned here, beside it: the topics only the host
 * publishes or answers on, how bytes ride in JSON, each limit, how long
 * work is reported, and what a Python entry exports.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const BUS = readFileSync(join(import.meta.dirname, "BUS.md"), "utf8");
const flat = BUS.replace(/\s+/g, " ");

/** The first table row whose first cell is exactly `cell`. */
function row(cell: string): string | undefined {
  return BUS.split("\n").find((l) => l.startsWith(`| ${cell} |`));
}

describe("BUS.md: the three topics that belong to the host", () => {
  it("lists a plugin's request topic: the host publishes, the plugin subscribes to its own only", () => {
    const r = row("`wos/plugin/<name>/request/<verb>`");
    expect(r, "no topics row for wos/plugin/<name>/request/<verb>").toBeDefined();
    expect(r).toMatch(/\| no \| your own `<name>` only/);
  });

  it("lists the visitors topic and the files topic as requests a plugin makes", () => {
    expect(row("`wos/host/visitors/publish`") ?? "").toMatch(/\| requests \| no \|/);
    expect(row("`wos/host/files/put`") ?? "").toMatch(/\| requests \| no \|/);
  });

  it("gives each one's body and reply", () => {
    expect(flat).toContain('| `wos/plugin/<name>/request/<verb>` (from the host) | `{ "principal", "scopes", "body" }` | `{ "status", "body" }` |');
    expect(flat).toContain('| `wos/host/visitors/publish` | `{ "topic", "body" }` | `{ "n" }` |');
    expect(flat).toContain('| `wos/host/files/put` | `{ "name", "type", "bytes" }` | `{ "ref", "sha256", "size" }` |');
  });

  it("says the principal is the host's, on a topic only the host can publish to", () => {
    expect(flat).toContain("Only the host publishes under `wos/plugin/`");
    expect(flat).toContain("`principal` is the name on a pass the host verified itself, or `null`");
    expect(flat).toContain("A `principal` inside `body` is the visitor's own text and means nothing");
  });
});

describe("BUS.md: bytes", () => {
  it("carries bytes as { $bytes: base64 }, and no longer says they are not carried", () => {
    expect(flat).toContain('`{ "$bytes": "<base64>" }`');
    expect(flat).not.toMatch(/Bytes are not carried yet/);
  });

  it("caps a message", () => {
    expect(flat).toContain("A message is at most 12 MiB");
  });

  it("refuses a visitor's body that carries one", () => {
    expect(flat).toContain("A visitor's body never carries bytes");
  });
});

describe("BUS.md: the limits", () => {
  const limits: Array<[string, string]> = [
    ["a request's body", "| A visitor's request body | 64 KiB |"],
    ["a reply", "| A plugin's answer | 256 KiB |"],
    ["the wait", "| The wait for an answer | 5 s |"],
    ["in flight", "| Requests in flight, per plugin | 8 |"],
    ["verbs", "| Verbs a manifest declares | 64 |"],
    ["topics", "| Topics a manifest declares | 16 |"],
    ["a publish to visitors", "| A body told to visitors | 64 KiB |"],
    ["a file", "| A published file | 8 MiB |"],
    ["a plugin's files", "| A plugin's published files together | 256 MiB"],
    ["the rate", "| Requests a minute, per world and per asker |"],
  ];
  for (const [what, text] of limits) {
    it(`gives the limit on ${what}`, () => {
      expect(flat).toContain(text);
    });
  }

  it("lists the file types, and names what is never one", () => {
    expect(flat).toContain("`json`, `csv`, `txt`, `png`, `jpg`, `webp`, `glb`");
    expect(flat).toContain("never HTML, SVG or script");
  });

  it("gives the statuses the host answers itself, before the bus", () => {
    // This section only: the block-edit tables further down have rows of the same statuses.
    const from = BUS.indexOf("### What the host answers itself");
    expect(from, "no section for the host's own answers").toBeGreaterThan(0);
    const rows = BUS.slice(from, BUS.indexOf("## Telling visitors")).split("\n");
    const answers: Array<[string, string]> = [
      ["400", "INVALID_RECORD"],
      ["401", "UNAUTHENTICATED"],
      ["403", "FORBIDDEN"],
      ["404", "NOT_FOUND"],
      ["404", "UNSUPPORTED_PATH"],
      ["413", "INVALID_RECORD"],
      ["429", "RATE_LIMITED"],
      ["502", "BAD_PLUGIN_ANSWER"],
      ["503", "UNAVAILABLE"],
    ];
    for (const [status, code] of answers) {
      expect(rows.some((l) => l.startsWith(`| ${status} | \`${code}\` |`)), `no row for ${status} ${code}`).toBe(true);
    }
  });
});

describe("BUS.md: what a plugin is trusted with, and what the operator sets", () => {
  it("says a process plugin is trusted code, and claims no isolation the host does not give", () => {
    expect(flat).toContain("A process plugin is trusted code");
    expect(flat).toContain("It runs as the host's own user and can read whatever that user can");
    expect(flat).toContain("The fences on the bus are about what a plugin can say there, not what its process can do");
    expect(flat).toContain("starts with a short list of the host's environment");
  });

  it("says which documents may use a world's plugins, and where that is set", () => {
    expect(flat).toContain("`plugins.address`");
    expect(flat).toContain("`plugins.documents`");
    expect(flat).toContain("when absent, the world's own `documents`, the ones its placements may be edited from");
    expect(flat).toContain("An entry is kept only as a browser writes an address, as for `documents`");
    expect(flat).toContain("With no address the host vouches for no plugins, and with no documents for no document");
  });

  it("gives the body's deadline, and how visitors without a pass are told apart", () => {
    expect(flat).toContain("| The wait for a request's body | 10 s |");
    const from = BUS.indexOf("### What the host answers itself");
    expect(BUS.slice(from, BUS.indexOf("## Telling visitors")).split("\n").some((l) => l.startsWith("| 408 | `UNAVAILABLE` |"))).toBe(true);
    expect(flat).toContain("`plugins.trustedProxies`");
    expect(flat).toContain("behind a proxy it does not name, they share one rate");
    // How an entry is matched, and what that means where the proxy is not one fixed address.
    expect(flat).toContain("Each entry is one address, compared as an exact string");
    expect(flat).toContain("A range, a prefix or a host name matches nothing");
    expect(flat).toContain("A CDN reaches the store from many addresses, which change");
    expect(flat).toContain("Never list an address that parties other than the operator can send from");
  });
});

describe("BUS.md: long work, and Python", () => {
  it("has the 202-with-job convention", () => {
    expect(flat).toContain('answers `202` with `{ "job": "<id>" }` at once');
    expect(flat).toContain("reports through a topic");
  });

  it("says what a Python entry exports and how its handlers run", () => {
    expect(flat).toContain("A `process:python` plugin's entry module defines `start(ctx)`, and may define `stop()`");
    expect(flat).toContain("each call runs on a thread of its own");
    expect(flat).toContain("`worldos plugins setup`");
  });

  it("lists the data topic as a request a plugin makes, with its body and reply", () => {
    expect(row("`wos/host/data/put`") ?? "").toMatch(/\| requests \| no \|/);
    expect(flat).toContain('| `wos/host/data/put` | `{ "name", "bytes" }` | `{ "size" }` |');
  });

  it("gives the manifest's data, with who may read each", () => {
    expect(flat).toContain('`data`: `{ "<name>": { "who": "reader" | "placement" | "palette" | "owner" } }`');
    expect(flat).toContain("A verb, a topic or a name of data is lower-case letters, digits and `-`, 1 to 32 characters");
  });

  it("says how data is held, replaced and read, and that nothing may keep a copy of it", () => {
    const section = flat.slice(flat.indexOf("## Holding data for visitors"), flat.indexOf("## Publishing files"));
    expect(section.length).toBeGreaterThan(200);
    expect(section).toContain("`ctx.data.put`");
    expect(section).toContain("The host keeps the newest bytes under each name, in place of the last");
    expect(section).toContain("`GET <the world's address>/plugins/<name>/data/<data>`");
    expect(section).toContain("`Content-Type: application/octet-stream`");
    expect(section).toContain("`Cache-Control: no-store`");
    expect(section).toContain("`404` before the first");
    expect(section).toContain("decided as a request is");
    expect(section).toContain("Only then is it said whether anything is held");
    expect(section).toContain("counted apart from requests");
  });

  it("says data is live and not an asset: in memory, never in the world's files, gone when the host stops", () => {
    const section = flat.slice(flat.indexOf("## Holding data for visitors"), flat.indexOf("## Publishing files"));
    expect(section).toContain("Data is live, like the latest thing told on a topic, and is not an asset");
    expect(section).toContain("kept in memory and never written into the world's files");
    expect(section).toContain("It has no address of its own bytes");
    expect(section).toContain("It is gone when the host stops");
    expect(section).toContain("A world's models and pictures do not travel this way");
  });

  it("gives data's limits, and says what does not fit", () => {
    for (const text of ["| Names of data a manifest declares | 32 |", "| Data under one name | 8 MiB |", "| A plugin's data together | 64 MiB by default; the world's settings may change it |", "| Reads of data a minute, per world and per reader | 2400 and 240 |"]) {
      expect(flat, text).toContain(text);
    }
    expect(flat).toContain("refused `INVALID_RECORD` before they are sent");
    expect(flat).toContain("`QUOTA_EXCEEDED`");
    expect(flat).toContain("Writing a name again counts the new bytes in place of the old");
  });

  it("names data among what a plugin's context has, in both languages", () => {
    expect(flat).toContain("(`ctx.requests`, `ctx.visitors`, `ctx.files`, `ctx.data`)");
    expect(flat).toContain("`log`, `config`, `bus`, `world`, `requests`, `visitors`, `files` and `data`");
    expect(flat).toContain('`ctx.data.put("<name>", <bytes>)`');
  });

  it("gives the manifest's two new fields", () => {
    expect(flat).toContain('`requests`: `{ "<verb>": { "who": "reader" | "placement" | "palette" | "owner" } }`');
    expect(flat).toContain('`topics`: `["<topic>", …]`');
  });
});
