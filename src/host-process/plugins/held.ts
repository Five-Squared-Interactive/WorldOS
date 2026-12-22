// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The data a plugin holds for a world's visitors: named bytes, the newest
 * under each name in place of the last.
 *
 * Data is live. It is what a plugin has just worked out, like the latest
 * thing told on a topic, in bytes because it is too large or too plain for
 * JSON. It is not an asset and not a published file: it has no address of
 * its own bytes, it changes under the same name, it is kept in memory and
 * nowhere in the world's files, and it is gone when the host stops. A
 * world's models and pictures do not travel this way.
 *
 * What a plugin may hold is bounded three ways: the names its manifest
 * declares, the size of the bytes under one name, and the bytes under all
 * its names together. Writing a name again counts the new bytes in place of
 * the old ones.
 */
import { MAX_DATA_NAMES, refuse } from "./visitors.js";

export { MAX_DATA_NAMES };
/**
 * The most bytes held under one name. A message on the plugin bus is at most 12 MiB and carries bytes as base64,
 * a third larger than they are, so this is the most that crosses in one message with room for the rest of it.
 */
export const MAX_DATA_BYTES = 8 * 1024 * 1024;
/** What one plugin's data may take together, unless the world's settings say otherwise. */
export const DEFAULT_PLUGIN_DATA_BYTES = 64 * 1024 * 1024;

export class HeldData {
  private readonly held = new Map<string, Map<string, Buffer>>();

  constructor(private readonly maxTotalBytes: number = DEFAULT_PLUGIN_DATA_BYTES) {}

  /** The bytes all of `plugin`'s names hold together. */
  total(plugin: string): number {
    let total = 0;
    for (const bytes of this.held.get(plugin)?.values() ?? []) total += bytes.length;
    return total;
  }

  /**
   * Keeps `bytes` as the newest under `name` and answers their length. Throws `QUOTA_EXCEEDED`, with what was
   * held left as it was, when they would take the plugin's data past its total.
   */
  put(plugin: string, name: string, bytes: Buffer): number {
    const mine = this.held.get(plugin) ?? new Map<string, Buffer>();
    const after = this.total(plugin) - (mine.get(name)?.length ?? 0) + bytes.length;
    if (after > this.maxTotalBytes) throw refuse("QUOTA_EXCEEDED", `a plugin's data is at most ${this.maxTotalBytes} bytes together, and this would make it ${after}`);
    mine.set(name, bytes);
    this.held.set(plugin, mine);
    return bytes.length;
  }

  /** The newest bytes under `name`; undefined before the first. */
  read(plugin: string, name: string): Buffer | undefined {
    return this.held.get(plugin)?.get(name);
  }

  /** Lets go of everything, as the world closes. */
  clear(): void {
    this.held.clear();
  }
}
