// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Telling a world's placement writes in its changes room (client-hints
 * profile, **The change notice**): the store joins the room the world's
 * config names and submits one op per write, at the path `placements`,
 * carrying the description's URL and the store's `world_seq` after the
 * write (the URL rides in the message: a path is made of identifiers, and
 * a URL is not one). The room's authority orders it and tells every member,
 * so each shell in the room reads the snapshot again. Only the store writes
 * to this room; a shell joins and listens. A world with a `topic` names it in
 * place of the description's URL, so the room does not say which world it is.
 *
 * A palette write is told at the path `palette`, carrying the description,
 * `kind: "prefab-changed"`, the file's `ref` and the current `world_seq`,
 * and each shell reads the palette again. Its own path, because a palette
 * write advances no `world_seq` (§3.5), so a shell that acts once per newer
 * sequence on `placements` would never act on it.
 *
 * A write made while the room is not joined is held (only the latest
 * sequence matters, and only the latest palette change, since a shell
 * reads the whole palette again either way) and told on joining. A dropped connection is opened
 * again on a ladder of waits, 1 s doubling to 30 s. The socket is the
 * runtime's own WebSocket; a test hands in its own.
 */
import { createClient, encodeFrame, PROTOCOL_VERSION } from "@fivesqd/worldsync";

/** The smallest socket: what the runtime's WebSocket gives, and what a test fakes. */
export interface NoticeSocket {
  send(text: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (e: { data?: unknown }) => void): void;
}

export interface ChangesNotifier {
  /** A write was applied; `worldSeq` is the store's sequence after it. */
  changed(worldSeq: number): void;
  /** A palette file was written or removed; `worldSeq` is the store's sequence, unchanged by it. */
  paletteChanged(ref: string, worldSeq: number): void;
  /**
   * A plugin told visitors something on one of its topics; `n` is the
   * host's number for that telling. Told at the path `plugins`, naming the
   * plugin, the topic and `n` and never the body: a shell reads the body
   * from the store, so a notice a room member made up tells it nothing.
   * Notices for one topic are spaced PLUGIN_NOTICE_SPACING_MS apart, the
   * last one always told.
   */
  pluginTold(plugin: string, topic: string, n: number): void;
  close(): void;
}

/**
 * The least time between two notices for one topic of one plugin: thirty a second, which is as fast as a shell
 * reads a topic for a listener who asks for it.
 */
export const PLUGIN_NOTICE_SPACING_MS = 33;

export function createChangesNotifier(o: {
  address: string;
  session: string;
  /** The description's absolute URL: what the notices name, unless there is a topic. */
  description: string;
  /**
   * The topic the notices name in place of the description (client-hints, **The change notice**), so a room every
   * world shares does not say which world was written. A function is asked at each notice: a world's topic comes
   * and goes as it is restricted and made public again.
   */
  topic?: string | (() => string | undefined);
  credential?: string;
  openSocket?: (url: string) => NoticeSocket;
  log: (line: string) => void;
}): ChangesNotifier {
  const open = o.openSocket ?? ((url: string) => new (globalThis as { WebSocket: new (u: string) => NoticeSocket }).WebSocket(url));
  const client = createClient({ credential: o.credential ?? "public", tag: "placement changes" });
  const path = "placements";
  let held: number | null = null;
  let heldPalette: { ref: string; worldSeq: number } | null = null;
  let socket: NoticeSocket | undefined;
  let attached = false;
  let closed = false;
  let wait = 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rids = 0;
  const prefix = Math.random().toString(36).slice(2, 8);

  /** What a notice names its world by: the topic when there is one, else the description. */
  const named = (): { topic: string } | { description: string } => {
    const topic = typeof o.topic === "function" ? o.topic() : o.topic;
    return topic ? { topic } : { description: o.description };
  };
  const submit = (worldSeq: number): void => {
    socket!.send(encodeFrame({ v: PROTOCOL_VERSION, type: "op/submit", body: { rid: `p${prefix}-${++rids}`, path, intent: { ...named(), world_seq: worldSeq } } }));
  };
  const submitPalette = (ref: string, worldSeq: number): void => {
    socket!.send(
      encodeFrame({
        v: PROTOCOL_VERSION,
        type: "op/submit",
        body: { rid: `p${prefix}-${++rids}`, path: "palette", intent: { ...named(), kind: "prefab-changed", ref, world_seq: worldSeq } },
      }),
    );
  };
  // What plugins told, by plugin and topic: the latest `n` not yet told in the room, when it was last told, and
  // the timer that tells it once the spacing has passed.
  const told = new Map<string, { plugin: string; topic: string; waiting: number | null; last: number; timer?: ReturnType<typeof setTimeout> }>();
  const submitPlugin = (plugin: string, topic: string, n: number): void => {
    socket!.send(
      encodeFrame({
        v: PROTOCOL_VERSION,
        type: "op/submit",
        body: { rid: `p${prefix}-${++rids}`, path: "plugins", intent: { ...named(), plugin, plugin_topic: topic, n } },
      }),
    );
  };
  /** Tells a topic's waiting `n` if the room is joined and the spacing has passed, or sets the timer that will. */
  const flushPlugin = (key: string): void => {
    const t = told.get(key);
    if (!t || t.waiting === null || closed || !attached || !socket || t.timer) return;
    const wait = t.last + PLUGIN_NOTICE_SPACING_MS - Date.now();
    if (wait > 0) {
      t.timer = setTimeout(() => {
        t.timer = undefined;
        flushPlugin(key);
      }, wait);
      return;
    }
    const n = t.waiting;
    t.waiting = null;
    t.last = Date.now();
    submitPlugin(t.plugin, t.topic, n);
  };
  const retry = (): void => {
    if (closed) return;
    timer = setTimeout(connect, wait);
    wait = Math.min(wait * 2, 30_000);
  };
  const connect = (): void => {
    if (closed) return;
    let s: NoticeSocket;
    try {
      s = open(o.address);
    } catch (e) {
      o.log(`changes room ${o.address}: cannot open: ${(e as Error).message}`);
      return retry();
    }
    socket = s;
    s.addEventListener("open", () => {
      if (socket === s) s.send(client.hello());
    });
    s.addEventListener("message", (e) => {
      if (socket !== s) return;
      for (const ev of client.receive(String(e.data))) {
        if (ev.kind === "welcomed") {
          attached = true;
          wait = 1_000;
          if (held !== null) {
            submit(held);
            held = null;
          }
          if (heldPalette !== null) {
            submitPalette(heldPalette.ref, heldPalette.worldSeq);
            heldPalette = null;
          }
          for (const key of told.keys()) flushPlugin(key);
        }
      }
    });
    const dropped = (): void => {
      if (socket !== s) return;
      socket = undefined;
      attached = false;
      retry();
    };
    s.addEventListener("close", dropped);
    s.addEventListener("error", dropped);
  };
  connect();

  return {
    changed(worldSeq) {
      if (closed) return;
      if (attached && socket) submit(worldSeq);
      else held = held === null ? worldSeq : Math.max(held, worldSeq);
    },
    paletteChanged(ref, worldSeq) {
      if (closed) return;
      if (attached && socket) submitPalette(ref, worldSeq);
      else heldPalette = { ref, worldSeq };
    },
    pluginTold(plugin, topic, n) {
      if (closed) return;
      const key = `${plugin}/${topic}`;
      const t = told.get(key) ?? { plugin, topic, waiting: null, last: 0 };
      told.set(key, t);
      // Only the latest matters: a shell reads the topic's latest body whichever notice it acts on.
      t.waiting = Math.max(t.waiting ?? 0, n);
      flushPlugin(key);
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const t of told.values()) if (t.timer) clearTimeout(t.timer);
      socket?.close();
      socket = undefined;
    },
  };
}
