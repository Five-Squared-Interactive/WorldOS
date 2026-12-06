// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin bus's wire convention (`worldos-plugin-hosting.md` §6): what a
 * plugin in any language puts on the bus, and what the TypeScript bus does
 * underneath. Shared by the broker, the bus client and the runner, so the
 * three cannot disagree about an envelope.
 *
 * Every payload is UTF-8 JSON:
 *   a publish   { body }
 *   a request   { id, reply_to, body }
 *   a reply     { id, ok: true, body } | { id, ok: false, error: { code, message } }
 */
import { randomBytes } from "node:crypto";

/** Everything under this first segment belongs to the host. */
export const RESERVED = "wos";

export type Envelope =
  | { kind: "publish"; body: unknown }
  | { kind: "request"; id: string; reply_to: string; body: unknown }
  | { kind: "reply"; id: string; ok: true; body: unknown }
  | { kind: "reply"; id: string; ok: false; error: { code: string; message: string } };

/** 128 random bits in `[a-z0-9]`: unguessable, and safe as a topic segment. */
export function newId(): string {
  return BigInt(`0x${randomBytes(16).toString("hex")}`).toString(36).padStart(25, "0");
}

/** A username as a topic segment: `plugin:echo` is `plugin-echo`. */
export function clientSegment(username: string): string {
  return username.replace(/:/g, "-");
}

export const topics = {
  ready: (name: string) => `${RESERVED}/host/ready/${name}`,
  stop: (name: string) => `${RESERVED}/host/stop/${name}`,
  world: (verb: string) => `${RESERVED}/host/world/${verb}`,
  replies: (username: string) => `${RESERVED}/reply/${clientSegment(username)}/+`,
  reply: (username: string, id: string) => `${RESERVED}/reply/${clientSegment(username)}/${id}`,
};

/**
 * JSON, refusing what would not survive it. `JSON.stringify` turns an
 * `ArrayBuffer` into `{}` and drops a function without a word, and a body
 * that arrives as something other than what was sent is worse than an error.
 */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      throw new TypeError("the plugin bus carries JSON; bytes are not supported yet");
    }
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
      throw new TypeError(`the plugin bus carries JSON; a ${typeof v} does not survive it`);
    }
    return v;
  });
}

export function encodePublish(body: unknown): Buffer {
  return Buffer.from(toJson({ body: body ?? null }));
}

export function encodeRequest(id: string, replyTo: string, body: unknown): Buffer {
  return Buffer.from(toJson({ id, reply_to: replyTo, body: body ?? null }));
}

export function encodeReply(
  id: string,
  result: { ok: true; body: unknown } | { ok: false; error: { code: string; message: string } },
): Buffer {
  return Buffer.from(toJson(result.ok ? { id, ok: true, body: result.body ?? null } : { id, ok: false, error: result.error }));
}

/** Reads an envelope. Throws on anything that is not one. */
export function decode(payload: Buffer | Uint8Array | string): Envelope {
  const text = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const m = JSON.parse(text) as Record<string, unknown> | null;
  if (m === null || typeof m !== "object" || Array.isArray(m)) throw new TypeError("an envelope is a JSON object");
  if (typeof m.ok === "boolean" && typeof m.id === "string") {
    if (m.ok) return { kind: "reply", id: m.id, ok: true, body: m.body };
    const e = m.error as { code?: unknown; message?: unknown } | undefined;
    return { kind: "reply", id: m.id, ok: false, error: { code: String(e?.code ?? "PLUGIN_ERROR"), message: String(e?.message ?? "") } };
  }
  if (typeof m.id === "string" && typeof m.reply_to === "string") {
    return { kind: "request", id: m.id, reply_to: m.reply_to, body: m.body };
  }
  if ("body" in m) return { kind: "publish", body: m.body };
  throw new TypeError("not a plugin-bus envelope");
}

/** MQTT topic-filter matching: `+` is one segment, a final `#` is the rest. */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/");
  const t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return i === f.length - 1;
    if (i >= t.length) return false;
    if (f[i] !== "+" && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}
