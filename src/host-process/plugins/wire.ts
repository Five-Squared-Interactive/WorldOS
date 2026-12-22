// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The plugin bus's wire convention (`worldos-plugin-hosting.md` §6): what a
 * plugin in any language puts on the bus, and what the TypeScript bus does
 * underneath. Shared by the broker, the bus client and the runner, so the
 * three cannot disagree about an envelope.
 *
 * Every payload is UTF-8 JSON, at most MAX_MESSAGE_BYTES long. A byte array
 * rides inside it as `{ "$bytes": "<base64>" }`.
 *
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

/** The largest payload the bus carries, envelope included: room for an 8 MiB file as base64. */
export const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;

export const topics = {
  ready: (name: string) => `${RESERVED}/host/ready/${name}`,
  stop: (name: string) => `${RESERVED}/host/stop/${name}`,
  world: (verb: string) => `${RESERVED}/host/world/${verb}`,
  replies: (username: string) => `${RESERVED}/reply/${clientSegment(username)}/+`,
  reply: (username: string, id: string) => `${RESERVED}/reply/${clientSegment(username)}/${id}`,
  /** A visitor's request to a plugin's verb. Only the host publishes here. */
  pluginRequest: (name: string, verb: string) => `${RESERVED}/plugin/${name}/request/${verb}`,
  /** A plugin tells the world's visitors something. Answered by the host. */
  visitorsPublish: `${RESERVED}/host/visitors/publish`,
  /** A plugin publishes a file for visitors. Answered by the host. */
  filesPut: `${RESERVED}/host/files/put`,
  /** A plugin gives the host bytes to hold for visitors under a name. Answered by the host. */
  dataPut: `${RESERVED}/host/data/put`,
};

/**
 * JSON, with bytes written as `{ "$bytes": "<base64>" }`, refusing what would
 * not survive it: `JSON.stringify` drops a function without a word, and a body
 * that arrives as something other than what was sent is worse than an error.
 * A message past the bus's limit is refused here, at the sender, where the
 * plugin can be told why; the broker refuses it too, by closing the connection.
 */
function toJson(value: unknown): Buffer {
  const text = JSON.stringify(value, function (this: Record<string, unknown>, key: string, v: unknown) {
    // A Buffer has its own toJSON, so by now `v` is that method's output; the holder still has the bytes.
    const raw = this[key];
    if (raw instanceof ArrayBuffer) return { $bytes: Buffer.from(raw).toString("base64") };
    if (ArrayBuffer.isView(raw)) return { $bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("base64") };
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") {
      throw new TypeError(`the plugin bus carries JSON; a ${typeof v} does not survive it`);
    }
    return v;
  });
  const payload = Buffer.from(text);
  if (payload.length > MAX_MESSAGE_BYTES) throw new RangeError(`a message on the plugin bus is at most ${MAX_MESSAGE_BYTES} bytes`);
  return payload;
}

/** Whether `v` is bytes as the wire writes them: an object with the one key `$bytes`, holding a string. */
export function isBytesObject(v: unknown): v is { $bytes: string } {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === "$bytes" && typeof (v as { $bytes: unknown }).$bytes === "string";
}

/** A decoded JSON value with every `{ "$bytes" }` in it turned into a byte array. */
export function withBytes(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (isBytesObject(v)) return Buffer.from(v.$bytes, "base64");
  if (Array.isArray(v)) return v.map(withBytes);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withBytes(x)]));
}

export function encodePublish(body: unknown): Buffer {
  return toJson({ body: body ?? null });
}

export function encodeRequest(id: string, replyTo: string, body: unknown): Buffer {
  return toJson({ id, reply_to: replyTo, body: body ?? null });
}

export function encodeReply(
  id: string,
  result: { ok: true; body: unknown } | { ok: false; error: { code: string; message: string } },
): Buffer {
  return toJson(result.ok ? { id, ok: true, body: result.body ?? null } : { id, ok: false, error: result.error });
}

/** Whether a JSON value holds a `$bytes` key anywhere: how bytes are written on the bus, which a visitor's body may not carry. */
export function carriesBytes(v: unknown): boolean {
  if (v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some(carriesBytes);
  return Object.entries(v).some(([k, x]) => k === "$bytes" || carriesBytes(x));
}

/**
 * Reads an envelope. Throws on anything that is not one. Bytes arrive as
 * byte arrays unless `bytes` is false: the broker reads every envelope to
 * route it, and has no use for a decoded file.
 */
export function decode(payload: Buffer | Uint8Array | string, bytes = true): Envelope {
  const text = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const m = JSON.parse(text, bytes ? (_key, v: unknown) => (isBytesObject(v) ? Buffer.from(v.$bytes, "base64") : v) : undefined) as Record<string, unknown> | null;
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
