// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin API contract — §8.
 *
 * ⚠ TIER 1. This file and its subject both live under
 * `packages/worldos/src/plugin-api/`, which the CI tier-boundary
 * classifier lists as Tier 1. They are colocated deliberately: a test for
 * this surface under `tests/` would make the PR a Tier 1/Tier 2 "mix" and
 * CI would refuse it.
 *
 * HOW THIS IS TESTED, and why not the obvious way. A contract of pure
 * types has NO RUNTIME SURFACE — the interfaces vanish at compile time,
 * so `expect(module.PluginContext)` is `undefined` for a correct
 * contract and a broken one alike. `expectTypeOf` only runs under
 * `vitest typecheck`, which this package does not enable.
 *
 * So the assertions here are of two kinds, both real:
 *
 *   - COMPILE tests. A fixture that a conforming plugin would write must
 *     compile against the contract, and fixtures that violate §8's rules
 *     must NOT. `tsc` is the oracle, invoked for real.
 *   - SOURCE tests, for the properties §8 states about the contract's
 *     own text — that `Precondition` is imported rather than redeclared,
 *     that no filesystem/env/socket capability appears.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const HERE = import.meta.dirname;
const PKG = join(HERE, "..", "..");
const TSC = join(PKG, "node_modules", "typescript", "bin", "tsc");
// The shared compiler settings: beside the package when it stands alone, two levels up inside the monorepo.
const BASE = existsSync(join(PKG, "tsconfig.base.json")) ? join(PKG, "tsconfig.base.json") : join(PKG, "..", "..", "tsconfig.base.json");
const SOURCE = readFileSync(join(HERE, "index.ts"), "utf8");

/**
 * Compile `body` against the contract. Returns tsc's output, or null when
 * it compiled clean.
 *
 * Each fixture gets its own tsconfig extending the package's, so the
 * check uses the SAME strictness the contract ships under — a laxer
 * config would let a fixture pass that the real build would reject.
 */
function compile(body: string): string | null {
  // INSIDE the package, not the system temp dir. A fixture in `%TEMP%`
  // cannot resolve the workspace's `node_modules`, so tsc failed on every
  // fixture with "Cannot find type definition file for 'node'" — which
  // makes every must-NOT-compile test pass for the wrong reason and every
  // must-compile test fail. The suite looked like a red TDD state and was
  // really a broken harness; the tell was one negative test passing
  // against a contract that plainly had the member it claimed to refuse.
  //
  // The directory sits at the package root, outside tsconfig's `include`
  // ("src") and vitest's collection globs, and is removed in `finally`.
  const dir = mkdtempSync(join(PKG, ".contract-fixture-"));
  try {
    writeFileSync(join(dir, "fixture.ts"), body, "utf8");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: BASE.split("\\").join("/"),
        // No `types`: the fixtures use the contract and nothing else, and
        // naming a type package here is what broke resolution before.
        compilerOptions: { noEmit: true },
        files: ["fixture.ts"],
      }),
      "utf8",
    );
    try {
      execFileSync(process.execPath, [TSC, "-p", join(dir, "tsconfig.json")], {
        encoding: "utf8",
        stdio: "pipe",
        windowsHide: true,
      });
      return null;
    } catch (err) {
      return String((err as { stdout?: string }).stdout ?? err);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Import path from a scratch fixture back to the contract. */
const API = join(HERE, "index.js").replace(/\\/g, "/");

describe("the compile harness itself works (#177, calibration)", () => {
  // FIRST, and it is not ceremony. Every "must not compile" assertion
  // below passes when the harness is broken, because a harness that
  // cannot compile anything reports failure for good input too. This
  // suite already shipped once in that state — the fixtures lived in the
  // system temp directory, could not resolve the workspace's
  // `node_modules`, and every single compile failed with "Cannot find
  // type definition file for 'node'".
  it("compiles a trivial fixture clean", () => {
    expect(compile("export const x: number = 1;\n")).toBeNull();
  });

  it("reports a deliberate type error", () => {
    const out = compile("export const x: number = 'not a number';\n");
    expect(out, "the harness accepted a type error — it is not compiling").not.toBeNull();
    expect(out).toMatch(/TS2322|not assignable/);
  });

  it("can see the contract module at all", () => {
    // Distinguishes "the contract refuses this" from "the import path is
    // wrong", which look identical in every other test here.
    expect(
      compile(`import type { PluginContext } from ${JSON.stringify(API)};
        export type T = PluginContext;\n`),
    ).toBeNull();
  });
});

describe("a conforming plugin compiles against the contract (#177 test 1)", () => {
  it("accepts a plugin that uses log, config, clock, bus and world", () => {
    // The positive control. Without it every negative test below could
    // pass because the contract does not compile at all.
    const out = compile(`
      import type { PluginContext, PluginManifest } from ${JSON.stringify(API)};

      export const manifest: PluginManifest = {
        name: "demo", version: "0.1.0", entry: "./main.js",
        runtime: "ts", scopes: ["placement"],
      };

      export async function start(ctx: PluginContext): Promise<void> {
        ctx.log.info("up");
        const n = ctx.clock.now();
        const cancel = ctx.clock.setTimer(1000, () => ctx.log.debug("tick " + n));
        ctx.bus.publish("topic", { hello: true });
        const un = ctx.bus.subscribe("topic", (b) => ctx.log.debug(String(b)));
        await ctx.bus.request("ask", {}, 500);
        const snap = await ctx.world.snapshot();
        const ack = await ctx.world.put("entities/x", { prefab_ref: "p" });
        void snap.world_seq; void ack.seq; void ack.wid; void ack.precondition;
        cancel(); un();
      }
    `);
    expect(out, `a conforming plugin did not compile:\n${out}`).toBeNull();
  });
});

describe("answering a request is explicit: bus.handle (#516)", () => {
  it("lets a plugin answer requests on a topic, sync or async, and cancel it", () => {
    const out = compile(`
      import type { PluginContext, Cancel } from ${JSON.stringify(API)};
      export function start(ctx: PluginContext): void {
        const a: Cancel = ctx.bus.handle("ask/sync", (body) => ({ echoed: body }));
        const b: Cancel = ctx.bus.handle("ask/async", async () => 42);
        a(); b();
      }
    `);
    expect(out, `bus.handle did not compile:
${out}`).toBeNull();
  });

  it("keeps subscribe a listener: its callback is still typed to return nothing", () => {
    // A subscriber never answers (the wire convention, BUS.md). The type
    // says so; the convention, not the type, is what enforces it.
    const out = compile(`
      import type { PluginContext } from ${JSON.stringify(API)};
      type Cb = Parameters<PluginContext["bus"]["subscribe"]>[1];
      export const r: ReturnType<Cb> = undefined;
    `);
    expect(out).toBeNull();
  });
});

describe("the context exposes no filesystem, env or sockets (#177 test 2)", () => {
  it("refuses ctx.fs, ctx.env and ctx.net at compile time", () => {
    // §8: "No `fs`, no env, no sockets in the contract. A plugin that
    // needs bytes gets them through `bus`/`world` or its own runtime's
    // sandbox." A plugin that could open a file would behave differently
    // per host, and `runtime: "ts"` promises the opposite.
    for (const member of ["fs", "env", "net", "process", "require"]) {
      const out = compile(`
        import type { PluginContext } from ${JSON.stringify(API)};
        export const f = (ctx: PluginContext) => ctx.${member};
      `);
      expect(out, `ctx.${member} compiled — the contract exposes it`).not.toBeNull();
    }
  });

  it("names no such capability in its own source", () => {
    // The compile test above proves the members are absent; this catches
    // one arriving under a different name.
    const offenders = SOURCE.split("\n").filter((l) =>
      /^\s*(readFile|writeFile|fs|env|socket|net|process)\s*[?:(]/.test(l),
    );
    expect(offenders, "a platform capability appeared in the contract").toEqual([]);
  });
});

describe("Precondition is the CORE's, not a copy (#177 test 3)", () => {
  it("is re-exported from ../types.js rather than redeclared", () => {
    // §8: the union is "the same one §7's ingress envelope carries,
    // spelled the same way, so there is no translation step to get
    // wrong." A second declaration passes every test the day it is
    // written and diverges the first time either side gains a form.
    expect(SOURCE).toMatch(/from\s+["']\.\.\/types\.js["']/);
    expect(
      /^\s*(export\s+)?type\s+Precondition\s*=/m.test(SOURCE),
      "Precondition is redeclared here instead of imported",
    ).toBe(false);
  });

  it("accepts all three forms, and rejects a fourth", () => {
    const ok = compile(`
      import type { PluginContext } from ${JSON.stringify(API)};
      export const f = async (ctx: PluginContext) => {
        await ctx.world.put("entities/x", {}, { precondition: { match: 3 } });
        await ctx.world.put("entities/x", {}, { precondition: { absent: 7 } });
        await ctx.world.put("entities/x", {}, { precondition: { absent: "none" } });
        await ctx.world.delete("entities/x", { precondition: { tombstone: 9 } });
      };
    `);
    expect(ok, `a documented precondition form was rejected:\n${ok}`).toBeNull();

    const bad = compile(`
      import type { PluginContext } from ${JSON.stringify(API)};
      export const f = async (ctx: PluginContext) =>
        ctx.world.put("entities/x", {}, { precondition: { ifMatch: 3 } });
    `);
    expect(bad, "an undocumented precondition form compiled").not.toBeNull();
  });
});

describe("the snapshot a plugin reads is §3.5's, declared HERE (#199, #213)", () => {
  // `SnapshotPayload` was re-exported from `../types.ts` — a Tier 2 path —
  // so widening the plugin-facing snapshot needed no Tier 1 diff and the
  // path-based tier gate could not see it. The declaration lives in this
  // directory: widening it is a Tier 1 change by path, and the core must
  // produce what this file declares.
  //
  // The field list is a LITERAL, deliberately, in a Tier 1 file: it is the
  // reviewed ceiling. The design-derived check — that this list is §3.5's
  // — is the core's wire-shape test, which reads the document.
  // Five of §3.5's six: `committed` (the sync checkpoint window) is a
  // separate concern, not yet carried. When it lands it is added HERE
  // first — that is the point of the pin.
  const FIELDS = ["world_seq", "placements", "tombstones", "tombstone_floor", "retention_floor"];
  const pin = (keys: string[]) => `
    import type { SnapshotPayload } from ${JSON.stringify(API)};
    export const k: Record<keyof SnapshotPayload, true> = { ${keys.map((k) => `${k}: true`).join(", ")} };
  `;

  it("declares exactly the five top-level fields #199 takes from §3.5's snapshot-payload block", () => {
    const out = compile(pin(FIELDS));
    expect(out, `the plugin-facing snapshot is not §3.5's:\n${out}`).toBeNull();
  });

  it("refuses a seventh field, so the pin is a pin (calibration)", () => {
    // Without this, a `Record<keyof T, true>` against a T that had grown a
    // key would still fail — but one that had LOST a key would pass the
    // test above only if the literal lost it too. This proves the literal
    // is compared in both directions: an extra key here is an excess
    // property, and a missing one is a missing property.
    expect(compile(pin([...FIELDS, "bogus"])), "an undeclared key compiled").not.toBeNull();
    expect(compile(pin(FIELDS.slice(0, -1))), "a dropped key compiled").not.toBeNull();
  });

  it("types the two floors as `number | \"none\"`, never a bare number", () => {
    // §3.5: typed as a bare seq, `tracked <= floor` evaluates FALSE
    // against the sentinel and reads as "absence is answerable" — the
    // fail-open inversion the sentinel exists to prevent. So the union
    // must be in the contract a plugin author compiles against.
    const ok = compile(`
      import type { SnapshotPayload } from ${JSON.stringify(API)};
      export const f = (s: SnapshotPayload): Array<number | "none"> => [s.tombstone_floor, s.retention_floor];
      export const t = (s: SnapshotPayload): { id: string; wid: string; seq: number } => s.tombstones[0]!;
    `);
    expect(ok, `the floors or the tombstone entry are not §3.5's:\n${ok}`).toBeNull();
    const bare = compile(`
      import type { SnapshotPayload } from ${JSON.stringify(API)};
      export const f = (s: SnapshotPayload): number => s.tombstone_floor;
    `);
    expect(bare, "a floor typed as a bare number compiled — the sentinel is not in the contract").not.toBeNull();
  });

  it("is declared in this file, not re-exported from ../types.js", () => {
    // The point of the move. The core re-exports THIS one (a Tier 2 change
    // that follows in its own PR); the direction is what makes a widening
    // a Tier 1 diff.
    expect(/^\s*export\s+interface\s+SnapshotPayload\b/m.test(SOURCE), "SnapshotPayload is not declared here").toBe(true);
    expect(/export\s+type\s*\{[^}]*\bSnapshotPayload\b[^}]*\}\s*from\s+["']\.\.\/types\.js["']/.test(SOURCE), "SnapshotPayload is still re-exported from ../types.js").toBe(false);
  });
});

describe("a plugin can delete, and leases round-trip (#177 test 4)", () => {
  it("exposes world.delete — §5.2 grants `placement` the delete verb", () => {
    // Without it a plugin holding the scope could not delete, and the
    // `{ tombstone }` precondition would be unusable from here: the only
    // thing to do with a tombstone is write over it or leave it.
    const out = compile(`
      import type { PluginContext } from ${JSON.stringify(API)};
      export const f = (ctx: PluginContext) => ctx.world.delete("entities/x");
    `);
    expect(out, `world.delete is missing:\n${out}`).toBeNull();
  });

  it("take/refresh/release pass the same Lease shape around", () => {
    const out = compile(`
      import type { PluginContext, Lease } from ${JSON.stringify(API)};
      export const f = async (ctx: PluginContext) => {
        const l: Lease = await ctx.world.take("entities/x");
        const r: Lease = await ctx.world.refresh(l);
        void l.path; void l.holder; void l.expires_at; void l.token;
        await ctx.world.release(r);
      };
    `);
    expect(out, `the lease round-trip does not typecheck:\n${out}`).toBeNull();
  });
});

describe("the manifest's runtimes and scopes are closed sets (#177 test 5)", () => {
  it("accepts the four runtimes §8 names and refuses another", () => {
    const ok = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      const base = { name: "d", version: "1", entry: "./m.js", scopes: [] as Array<"placement"|"palette"> };
      export const a: PluginManifest = { ...base, runtime: "ts" };
      export const b: PluginManifest = { ...base, runtime: "process:node" };
      export const c: PluginManifest = { ...base, runtime: "process:python" };
      export const d: PluginManifest = { ...base, runtime: "process:binary" };
    `);
    expect(ok, `a documented runtime was rejected:\n${ok}`).toBeNull();

    const bad = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const x: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "wasm", scopes: [],
      };
    `);
    expect(bad, "an undocumented runtime compiled").not.toBeNull();
  });

  it("refuses a scope outside placement/palette", () => {
    // Manifest scopes become ordinary acl-rows at load (§8), and §3.2's
    // acl table CHECKs the scope column. An open string here would let a
    // manifest declare a scope the database refuses at insert.
    const bad = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const x: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "ts", scopes: ["owner"],
      };
    `);
    expect(bad, "an undocumented scope compiled").not.toBeNull();
  });
});

describe("the contract stays INTERNAL (#177 test 6)", () => {
  it("is not a published entry point", () => {
    // §8: "Status: INTERNAL. The plugin API remains internal until two
    // real consumers exist and stabilize against it (system PRD rule)."
    // A subpath export would make it public by accident, and the rule is
    // that two consumers stabilize against it FIRST.
    const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
      exports?: Record<string, unknown>;
    };
    expect(Object.keys(pkg.exports ?? {})).not.toContain("./plugin-api");
  });

  it("says so in its own header, so a reader of the file learns it too", () => {
    expect(SOURCE).toMatch(/INTERNAL/);
  });
});

describe("a plugin answers visitors, tells them things and publishes files", () => {
  it("compiles a plugin that uses requests, visitors and files, with a Python manifest", () => {
    const out = compile(`
      import type { PluginContext, PluginManifest, PluginVisitorContext } from ${JSON.stringify(API)};

      export const manifest: PluginManifest = {
        name: "runs", version: "0.1.0", entry: "./main.py",
        runtime: "process:python", scopes: [],
        requests: { start: { who: "placement" }, status: { who: "reader" }, reset: { who: "owner" }, restock: { who: "palette" } },
        topics: ["progress"],
      };

      export function start(ctx: PluginContext & PluginVisitorContext): void {
        void ctx.world; void ctx.bus;
        const cancel = ctx.requests.handle("start", async (request) => {
          const who: string | null = request.principal;
          const scopes: string[] = request.scopes;
          void who; void scopes; void request.body;
          const told = await ctx.visitors.publish("progress", { done: 0 });
          const file = await ctx.files.put("result.json", new Uint8Array([123, 125]), "json");
          const n: number = told.n;
          const ref: string = file.ref;
          void n; void file.sha256; void file.size;
          return { status: 202, body: { job: "j1", ref } };
        });
        ctx.requests.handle("status", () => ({ status: 200 }));
        cancel();
      }
    `);
    expect(out, `the fixture did not compile:\n${out}`).toBeNull();
  });

  it("keeps a manifest without requests or topics valid", () => {
    const out = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const m: PluginManifest = { name: "d", version: "1", entry: "./m.js", runtime: "process:node", scopes: [] };
    `);
    expect(out).toBeNull();
  });

  it("lets a verb say it takes sends, with a boolean and nothing else", () => {
    const manifest = (send: string) => `
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const m: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "process:node", scopes: [],
        requests: { fly: { who: "placement", send: ${send} }, ask: { who: "reader" } },
      };
    `;
    expect(compile(manifest("true"))).toBeNull();
    expect(compile(manifest("false"))).toBeNull();
    expect(compile(manifest('"yes"')), 'send: "yes" compiled').not.toBeNull();
  });

  it("lets a manifest name the data a plugin holds, each with who may read it, in the words a verb uses", () => {
    const manifest = (data: string) => `
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const m: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "process:node", scopes: [],
        data: ${data},
      };
    `;
    expect(compile(manifest('{ "near-positions": { who: "reader" }, shade: { who: "placement" }, p: { who: "palette" }, o: { who: "owner" } }'))).toBeNull();
    expect(compile(manifest('{ near: { who: "everyone" } }')), 'who: "everyone" compiled').not.toBeNull();
    expect(compile(manifest('{ near: {} }')), "data with no who compiled").not.toBeNull();
    expect(compile(manifest('["near"]')), "a list of names compiled").not.toBeNull();
  });

  it("gives a plugin data.put: a name and bytes in, the size held out, and nothing but bytes", () => {
    const plugin = (call: string) => `
      import type { PluginContext, PluginVisitorContext } from ${JSON.stringify(API)};
      export async function start(ctx: PluginContext & PluginVisitorContext): Promise<number> {
        const held = await ${call};
        return held.size;
      }
    `;
    expect(compile(plugin('ctx.data.put("near-positions", new Uint8Array(12))'))).toBeNull();
    expect(compile(plugin('ctx.data.put("near-positions", new Uint8Array(new Float32Array(3).buffer))'))).toBeNull();
    expect(compile(plugin('ctx.data.put("near-positions", "text")')), "text compiled").not.toBeNull();
    expect(compile(plugin('ctx.data.put("near-positions", [1, 2, 3])')), "a list compiled").not.toBeNull();
    expect(compile(plugin('ctx.data.put("near-positions")')), "no bytes compiled").not.toBeNull();
  });

  it("refuses a `who` outside reader, placement, palette and owner", () => {
    const out = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const m: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "process:node", scopes: [],
        requests: { start: { who: "everyone" } },
      };
    `);
    expect(out, "who: everyone compiled").not.toBeNull();
    expect(out).toMatch(/"everyone"/);
  });

  it("refuses a topic that is not a string", () => {
    const out = compile(`
      import type { PluginManifest } from ${JSON.stringify(API)};
      export const m: PluginManifest = {
        name: "d", version: "1", entry: "./m.js", runtime: "process:node", scopes: [],
        topics: [7],
      };
    `);
    expect(out, "a numeric topic compiled").not.toBeNull();
    expect(out).toMatch(/'number' is not assignable to type 'string'/);
  });

  it("refuses files.put given a string for its bytes", () => {
    const out = compile(`
      import type { PluginVisitorContext } from ${JSON.stringify(API)};
      export const f = (ctx: PluginVisitorContext) => ctx.files.put("a.json", "{}", "json");
    `);
    expect(out, "files.put took a string for bytes").not.toBeNull();
    expect(out).toMatch(/'string' is not assignable to parameter of type 'Uint8Array/);
  });

  it("refuses a file type outside the list, and an answer with no status", () => {
    const html = compile(`
      import type { PluginVisitorContext } from ${JSON.stringify(API)};
      export const f = (ctx: PluginVisitorContext) => ctx.files.put("a.html", new Uint8Array(0), "html");
    `);
    expect(html, "an html file type compiled").not.toBeNull();
    expect(html).toMatch(/"html"/);
    const bare = compile(`
      import type { PluginVisitorContext } from ${JSON.stringify(API)};
      export const f = (ctx: PluginVisitorContext) => ctx.requests.handle("x", () => ({ body: 1 }));
    `);
    expect(bare, "an answer with no status compiled").not.toBeNull();
    expect(bare).toMatch(/status/);
  });

  // A host with no visitors to serve hands a plugin a PluginContext alone. What is for visitors is asked for by
  // name, so a plugin that needs it cannot be started on the lesser context without the compiler saying so.
  it("keeps what is for visitors off the context every host gives", () => {
    for (const member of ["requests", "visitors", "files"]) {
      const out = compile(`
        import type { PluginContext } from ${JSON.stringify(API)};
        export const f = (ctx: PluginContext) => ctx.${member};
      `);
      expect(out, `ctx.${member} compiled on a plain PluginContext`).not.toBeNull();
      expect(out).toMatch(new RegExp(`Property '${member}' does not exist on type 'PluginContext'`));
    }
  });

  it("refuses to hand a plugin that needs visitors a context without them", () => {
    const out = compile(`
      import type { PluginContext, PluginVisitorContext } from ${JSON.stringify(API)};
      declare const plain: PluginContext;
      const start = (ctx: PluginContext & PluginVisitorContext): void => void ctx;
      start(plain);
    `);
    expect(out, "a plain context was taken for one with visitors").not.toBeNull();
    expect(out).toMatch(/PluginVisitorContext/);
  });

  it("takes a host's own object for the visitor context when its three members have these shapes", () => {
    const out = compile(`
      import type { PluginVisitorContext, PublishedFile, RequestAnswer, VisitorRequest } from ${JSON.stringify(API)};
      const host = {
        requests: { handle: (verb: string, fn: (request: VisitorRequest) => RequestAnswer | Promise<RequestAnswer>): (() => void) => { void verb; void fn; return () => {}; } },
        visitors: { publish: async (topic: string, body: unknown): Promise<{ n: number }> => { void topic; void body; return { n: 1 }; } },
        files: { put: async (name: string, bytes: Uint8Array, type: "json" | "csv" | "txt" | "png" | "jpg" | "webp" | "glb"): Promise<PublishedFile> => { void name; void bytes; void type; return { ref: "assets/plugins/p/h.json", sha256: "h", size: 0 }; } },
        data: { put: async (name: string, bytes: Uint8Array): Promise<{ size: number }> => { void name; return { size: bytes.byteLength }; } },
      };
      export const ctx: PluginVisitorContext = host;
    `);
    expect(out, `a host's object did not satisfy the contract:\n${out}`).toBeNull();
  });
});
