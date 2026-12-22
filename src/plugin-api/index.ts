// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin API (§8).
 *
 * ⚠ TIER 1 path. The tier marks the review gate, not the author: a PR
 * touching this directory contains only Tier 1 paths and gets human review
 * before merge.
 *
 * **Status: INTERNAL.** §8: "The plugin API remains internal until two
 * real consumers exist and stabilize against it (system PRD rule); this
 * section may change freely until then." The two consumers are the test:
 * `wos-plugin-sdk` (whose base class BECOMES this contract) and
 * `wos-plugin-planet` (the stress case — heavy compute, its own workers,
 * config, request/reply messaging, transferable buffers). Until both have
 * stabilized here, nothing outside the package should import it, and it
 * is deliberately NOT a `package.json` subpath export.
 *
 * WHAT CHANGES FROM THE LEGACY SHAPE. Evidence:
 * `packages/wos-plugin-sdk/src/plugin/plugin.ts` — `WOSPlugin` with an
 * MQTT client, `readFileSync`, `WOS_SERVER_DIR`/`WOS_PLUGIN_DIR` env
 * vars, a Node `EventEmitter`. That context binds a plugin to a PROCESS
 * and a BROKER. This one is capability-injected and host-neutral for
 * TypeScript, which is what lets `runtime: "ts"` mean the same thing in a
 * tab and in a process rather than nearly the same thing.
 */
import type { Ack, Precondition, Transform } from "../types.js";

/**
 * Re-exported, never redeclared — and a test asserts the difference.
 *
 * §8: the precondition union is "the same one §7's ingress envelope
 * carries, spelled the same way, so there is no translation step to get
 * wrong." A second declaration passes every test the day it is written
 * and diverges the first time either side gains a form.
 *
 * Named `precondition` and not `ifMatch`, also from §8: "two of the three
 * forms are the ones §5.3 rules `If-Match` must NEVER carry, so naming
 * the option after that header invites exactly the write the rule
 * forbids."
 */
export type { Ack, Precondition } from "../types.js";

/**
 * `snapshot-payload` — §3.5. Declared HERE, and the core re-exports it.
 *
 * The direction is the point. Were this type re-exported from
 * `../types.ts`, a Tier 2 path, widening what a plugin reads from
 * `world.snapshot()` would need no Tier 1 diff, and the path-based tier gate
 * could not see the surface change. With the declaration in this directory
 * a widening is a Tier 1 change by path, human-reviewed, and the
 * implementation follows in its own Tier 2 PR.
 * Still one declaration: `src/types.ts` re-exports this one, so there is
 * no second copy to drift.
 *
 * Principal-INVARIANT, so it stays cacheable. "A tracked delete is judged
 * by absence PLUS the tombstone list below — never absence alone, which
 * conflates three cases (§5.3)."
 */
export interface SnapshotPayload {
  world_seq: number;
  placements: Array<{
    id: string;
    prefab_ref: string;
    transform: Transform;
    overrides: Record<string, unknown>;
    seq: number;
    wid: string;
  }>;
  /** Bounded recent tombstones (§5.3): deleted-versus-lost, by `wid`/`seq`. */
  tombstones: Array<{ id: string; wid: string; seq: number }>;
  /**
   * The seq below which THIS PAYLOAD cannot answer (§5.3), or `"none"`.
   * The union is in the schema on purpose: typed as a bare number,
   * `tracked <= floor` against the sentinel reads as "answerable", which
   * is the fail-open inversion the sentinel exists to prevent.
   */
  tombstone_floor: number | "none";
  /**
   * The STORE's floor (its `meta` key), the one a client quotes in
   * `?if_absent=<n>`; `"none"` only from a runtime that keeps no
   * tombstones.
   */
  retention_floor: number | "none";
  // §3.5's block has one more field, `committed` — the sync checkpoint
  // window. It is a different concern from the tombstone gap (#199) and
  // lands with its own justification as #227. Until then this contract is
  // knowingly one field short of the block, and the core's design-derived
  // shape test names that one exclusion rather than hiding it.
}

/** Cancels a subscription or a timer. */
export type Cancel = () => void;

export interface Logger {
  debug(msg: string, detail?: unknown): void;
  info(msg: string, detail?: unknown): void;
  warn(msg: string, detail?: unknown): void;
  error(msg: string, detail?: unknown): void;
}

/**
 * §6's `lease-record`, from the ONE lease table: `{ path, holder,
 * expires_at, token }`.
 *
 * `holder` is the **shell session** — the sync design's MEMBER id where a
 * sync session exists — and NOT the principal. §6: "entitlement is
 * per-principal, arbitration per-session, so even one principal's two
 * shell sessions cannot corrupt one object (the second gets `LEASE_HELD`
 * naming its own sibling)." Typing it as a principal would collapse the
 * distinction the lease exists to make, and at the Floor — one
 * `open-world` principal, many visitors — it would collapse every visitor
 * into one holder.
 *
 * Sync-less is not a special case: with no sync session the HOST mints
 * the attachment id per op-ingress connection, and the member id is that
 * same identity in its sync-attached form. The granularity never assumes
 * a sync session.
 *
 * In-memory, never durable (§3.1). An endpoint-tier WorldOS would hold it
 * as StateStore TTL rows; that shape arrives with the deferred binding.
 */
export interface Lease {
  path: string;
  holder: string;
  expires_at: string;
  token: string;
}

/**
 * Everything a plugin is given, and nothing it is not.
 *
 * NO `fs`, NO env, NO sockets — §8 states this as a property of the
 * contract rather than a gap in it: "A plugin that needs bytes gets them
 * through `bus`/`world` or its own runtime's sandbox." A plugin that
 * could open a file would behave differently depending on which host it
 * landed in, and `runtime: "ts"` promises the opposite.
 */
export interface PluginContext {
  log: Logger;
  config: Record<string, unknown>;
  /**
   * Injected, like everything else in this package: a plugin reading the
   * wall clock directly could not be tested deterministically, and the
   * core already refuses to do it (§7).
   */
  clock: { now(): number; setTimer(ms: number, cb: () => void): Cancel };

  /**
   * Plugin IPC ONLY (§5a). It never carries WorldSync traffic and never
   * shares the sync transport's instance. The topology is settled: in the
   * process host, an in-process MQTT 3.1.1 broker (`aedes`, which retired
   * the legacy's bundled Mosquitto); in the worker host, `MessageChannel`.
   * The wire convention a plugin in any language follows is `BUS.md`,
   * beside this file.
   */
  bus: {
    /** Tell every subscriber of `topic`. Nobody answers a publish. */
    publish(topic: string, body: unknown, transfer?: Transferable[]): void;
    /** Listen to publishes on `topic` (an MQTT filter). A subscriber never answers a request. */
    subscribe(topic: string, cb: (body: unknown) => void): Cancel;
    /** Ask whoever handles `topic`; resolves with the first reply, or rejects on timeout. */
    request(topic: string, body: unknown, timeoutMs?: number): Promise<unknown>;
    /**
     * Answer requests on `topic`: the value `fn` returns, awaited, is the
     * reply. A thrown error is an error reply, keeping the error's string
     * `code` when it has one. One handler per topic per plugin.
     *
     * Separate from `subscribe` on purpose. Were a subscriber's return
     * value the reply, every passive subscriber (a logger, a mirror of
     * state) would answer by accident, usually first and with nothing.
     */
    handle(topic: string, fn: (body: unknown) => unknown): Cancel;
  };

  /**
   * The plugin is a PRINCIPAL (§5.1), so it goes through the front door:
   * authorized, persisted, published like any shell's write. No
   * privileged path exists to give one, and the manifest's scopes become
   * ordinary `acl-row`s at load.
   */
  world: {
    /** Reads authorized like any shell's. */
    snapshot(): Promise<SnapshotPayload>;

    /**
     * `Ack` is `{ seq, wid, precondition }` — the echo included, so a
     * plugin told `null` after sending one learns it at the seam rather
     * than assuming a guard it never got (§7's fail-closed rule).
     *
     * A precondition is REQUIRED when re-submitting after an authority
     * change: a plugin is bound by the same no-blind-write rule as any
     * shell, so it must be able to state the LOSS branch too. That is why
     * the option takes the union and not a bare number — a number cannot
     * express the absence assertion, and `0` is exactly the unfenced form
     * §5.3 rejects.
     */
    put(path: string, record: unknown, opts?: { precondition?: Precondition }): Promise<Ack>;

    /**
     * §5.2 grants `placement` the delete verb. Without this a plugin
     * holding the scope could not delete — which would also leave the
     * `{ tombstone }` precondition unusable from here, since the only
     * thing to do with a tombstone is write over it or leave it. Same
     * pipeline, same ack, same exemptions as `put`.
     */
    delete(path: string, opts?: { precondition?: Precondition }): Promise<Ack>;

    /** The same one lease table as everyone else (§6). */
    take(path: string): Promise<Lease>;
    /** A renewed `expires_at`, or it throws — a lapsed token does not renew. */
    refresh(lease: Lease): Promise<Lease>;
    release(lease: Lease): Promise<void>;
  };
}

/**
 * What a host that serves a world to visitors hands a plugin beside its
 * `PluginContext`: the same object carries both, and such a plugin's
 * `start` takes `PluginContext & PluginVisitorContext`.
 *
 * It is its own interface, not three more members of `PluginContext`,
 * because not every host has visitors to serve. The Node host does. A
 * host with none hands a plugin a `PluginContext` and nothing here, and a
 * plugin that needs visitors says so in the type it asks for, so it cannot
 * be handed the lesser context by mistake.
 */
export interface PluginVisitorContext {
  /**
   * Requests from the world's visitors, one handler per verb the manifest
   * declares under `requests`. The host takes the request, decides who is
   * asking and whether they may, and only then calls the handler: a
   * request for a verb the manifest does not declare never arrives.
   */
  requests: {
    handle(verb: string, fn: (request: VisitorRequest) => RequestAnswer | Promise<RequestAnswer>): Cancel;
  };

  /**
   * Telling the world's visitors something, on a topic the manifest
   * declares under `topics`. The host keeps the latest body of each topic
   * and serves it to anyone who can read the world, so a body is as public
   * as the world is. Resolves with the number the host gave this publish;
   * a later publish on the topic has a higher one.
   */
  visitors: {
    publish(topic: string, body: unknown): Promise<{ n: number }>;
  };

  /**
   * Publishing a file for visitors to load. The host names it by the hash
   * of its bytes, so a published file never changes and the same bytes
   * published twice are one file; `name` is a label for the host's log and
   * decides nothing. Bytes go through the host, never through a path: the
   * contract still gives a plugin no filesystem.
   */
  files: {
    put(name: string, bytes: Uint8Array, type: PublishedFileType): Promise<PublishedFile>;
  };

  /**
   * Holding bytes for visitors under a name the manifest declares under
   * `data`: what the plugin has just worked out, too large or too plain for
   * a topic's JSON. The host keeps the newest bytes under each name, in
   * place of the last, and serves them to whoever the manifest says may
   * read that name. Resolves with the size it now holds.
   *
   * Data is live, and is not a file: it is kept in memory, never written
   * into the world's files, has no address of its own bytes, and is gone
   * when the host stops. `files.put` is for what should stay.
   */
  data: {
    put(name: string, bytes: Uint8Array): Promise<{ size: number }>;
  };
}

/**
 * Who may make a request: `reader` is anyone who can read the world, with
 * or without a pass; the others are the scope the asker must hold in it.
 */
export type RequestWho = "reader" | "placement" | "palette" | "owner";

/** One visitor's request, as the host hands it to the verb's handler. */
export interface VisitorRequest {
  /**
   * The name on a pass the host verified itself, or `null` for a visitor
   * who showed none. Set by the host and by nothing else: whatever the
   * visitor wrote, a `principal` included, is inside `body`.
   */
  principal: string | null;
  /** The scopes the asker holds in this world, as the host read them. */
  scopes: string[];
  /** The visitor's own JSON, unchecked. */
  body: unknown;
}

/**
 * What the visitor is answered: an HTTP status from 200 to 599 and a JSON
 * body. Work that outlasts the host's wait answers 202 with `{ job }` at
 * once and reports through `visitors.publish`.
 */
export interface RequestAnswer {
  status: number;
  body?: unknown;
}

/** The kinds of file a plugin may publish. Pictures and models are checked by their bytes. */
export type PublishedFileType = "json" | "csv" | "txt" | "png" | "jpg" | "webp" | "glb";

export interface PublishedFile {
  /** Where the file is read, relative to the world's own address: `assets/plugins/<name>/<sha256>.<ext>`. */
  ref: string;
  sha256: string;
  size: number;
}

export interface PluginManifest {
  name: string;
  version: string;
  entry: string;
  /**
   * `"ts"` runs identically in both hosts — a Worker in the tab, a worker
   * thread in the process host. The `process:*` runtimes are
   * process-host-only: full isolation, polyglot, and §8 calls that "a
   * documented feature, not a gap."
   */
  runtime: "ts" | "process:node" | "process:python" | "process:binary";
  /**
   * Granted as `acl-row`s at load, so the set is closed to match §3.2's
   * `acl.scope` CHECK. An open string here would let a manifest declare a
   * scope the database refuses at insert — a failure at load time for a
   * mistake visible at authoring time.
   */
  scopes: Array<"placement" | "palette">;
  /**
   * The verbs visitors may ask of this plugin, and who may ask each. A
   * verb is lower-case letters, digits and `-`, 1 to 32 characters; a
   * manifest declares at most 64. Absent, visitors can ask nothing.
   *
   * `send: true` says the verb also takes sends: requests a visitor wants
   * no answer to, many times a second. The host answers a send itself, as
   * soon as it has read it, and calls the verb's handler as for any
   * request; what the handler returns is dropped. Sends have their own,
   * higher, rate, so a verb takes them only when it says so.
   */
  requests?: Record<string, { who: RequestWho; send?: boolean }>;
  /**
   * The topics this plugin may tell visitors on, each named as a verb is;
   * at most 16. Absent, it tells them nothing.
   */
  topics?: string[];
  /**
   * The names this plugin holds data under for visitors, each named as a
   * verb is, and who may read each, in a verb's own words; at most 32.
   * Absent, it holds none.
   */
  data?: Record<string, { who: RequestWho }>;
}
