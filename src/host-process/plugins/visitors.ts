// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What a plugin offers a world's visitors: the verbs they may ask it
 * (`requests`), the topics it tells them on (`topics`) and the data it
 * holds for them (`data`), as its manifest declares them.
 *
 * The shapes here are the plugin contract's (`plugin-api`), spelled out so
 * the host checks a manifest against them at load and a plugin's context
 * is built to them.
 */

/** Who may make a request: anyone who can read the world, or a holder of the scope. */
export type RequestWho = "reader" | "placement" | "palette" | "owner";

/** The part of a manifest that is about visitors. `send` on a verb says it also takes one-way sends. */
export interface VisitorOffer {
  requests?: Record<string, { who: RequestWho; send?: boolean }>;
  topics?: string[];
  /** The names it holds bytes under for visitors, and who may read each. */
  data?: Record<string, { who: RequestWho }>;
}

/** One visitor's request, as the host hands it to the plugin. */
export interface VisitorRequest {
  principal: string | null;
  scopes: string[];
  body: unknown;
}

export interface RequestAnswer {
  status: number;
  body?: unknown;
}

export type PublishedFileType = "json" | "csv" | "txt" | "png" | "jpg" | "webp" | "glb";

export interface PublishedFile {
  ref: string;
  sha256: string;
  size: number;
}

/** What a plugin's context has for visitors, beside the bus and the world. */
export interface VisitorContext {
  requests: { handle(verb: string, fn: (request: VisitorRequest) => RequestAnswer | Promise<RequestAnswer>): () => void };
  visitors: { publish(topic: string, body: unknown): Promise<{ n: number }> };
  files: { put(name: string, bytes: Uint8Array, type: PublishedFileType): Promise<PublishedFile> };
  data: { put(name: string, bytes: Uint8Array): Promise<{ size: number }> };
}

/** A plugin, a verb or a topic, as a path segment and a topic segment alike. */
export const VISITOR_NAME = /^[a-z0-9-]{1,32}$/;
const WHO = new Set<string>(["reader", "placement", "palette", "owner"]);
/**
 * The most verbs one manifest declares. A verb costs the host its line of
 * the manifest, held in memory and read on each request, and costs the
 * plugin one subscription on the bus: 64 of the longest are about 6 KiB of
 * manifest. The bound is there so that a manifest stays a list a person can
 * read to see what visitors may ask.
 */
export const MAX_VERBS = 64;
/**
 * The most topics one manifest declares. The host keeps the latest body
 * told on each, up to 64 KiB, for as long as it runs: 16 topics hold a
 * plugin to 1 MiB of that.
 */
export const MAX_TOPICS = 16;
/** The most names of data one manifest declares. The host keeps the newest bytes under each (held.ts). */
export const MAX_DATA_NAMES = 32;

/** Throws, with the reason, unless a manifest's `requests`, `topics` and `data` are well formed. */
export function checkVisitorOffer(m: { requests?: unknown; topics?: unknown; data?: unknown }): void {
  if (m.data !== undefined) {
    if (m.data === null || typeof m.data !== "object" || Array.isArray(m.data)) throw new Error("the manifest's data is not an object of names");
    const names = Object.entries(m.data as Record<string, unknown>);
    if (names.length > MAX_DATA_NAMES) throw new Error(`a manifest declares at most ${MAX_DATA_NAMES} names of data, not ${names.length}`);
    for (const [name, rule] of names) {
      if (!VISITOR_NAME.test(name)) throw new Error(`the data name ${JSON.stringify(name.slice(0, 40))} is not [a-z0-9-]{1,32}`);
      const who = (rule as { who?: unknown } | null)?.who;
      if (typeof who !== "string" || !WHO.has(who)) throw new Error(`the data ${name}'s who ${JSON.stringify(who)} is not one of reader, placement, palette, owner`);
    }
  }
  if (m.requests !== undefined) {
    if (m.requests === null || typeof m.requests !== "object" || Array.isArray(m.requests)) throw new Error("the manifest's requests is not an object of verbs");
    const verbs = Object.entries(m.requests as Record<string, unknown>);
    if (verbs.length > MAX_VERBS) throw new Error(`a manifest declares at most ${MAX_VERBS} verbs, not ${verbs.length}`);
    for (const [verb, rule] of verbs) {
      if (!VISITOR_NAME.test(verb)) throw new Error(`the verb ${JSON.stringify(verb.slice(0, 40))} is not [a-z0-9-]{1,32}`);
      const who = (rule as { who?: unknown } | null)?.who;
      if (typeof who !== "string" || !WHO.has(who)) throw new Error(`the verb ${verb}'s who ${JSON.stringify(who)} is not one of reader, placement, palette, owner`);
      const send = (rule as { send?: unknown }).send;
      if (send !== undefined && typeof send !== "boolean") throw new Error(`the verb ${verb}'s send ${JSON.stringify(send)} is neither true nor false`);
    }
  }
  if (m.topics !== undefined) {
    if (!Array.isArray(m.topics)) throw new Error("the manifest's topics is not a list");
    if (m.topics.length > MAX_TOPICS) throw new Error(`a manifest declares at most ${MAX_TOPICS} topics, not ${m.topics.length}`);
    for (const topic of m.topics) {
      if (typeof topic !== "string" || !VISITOR_NAME.test(topic)) throw new Error(`the topic ${JSON.stringify(String(topic).slice(0, 40))} is not [a-z0-9-]{1,32}`);
    }
  }
}

/** A refusal a plugin is told as an error reply, with the core's code. */
export const refuse = (code: string, message: string): Error => Object.assign(new Error(message), { code });
