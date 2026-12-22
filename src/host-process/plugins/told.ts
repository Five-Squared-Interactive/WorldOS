// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/** The largest body a plugin tells visitors: what one frame of a changes room holds. */
export const MAX_TOLD_BYTES = 64 * 1024;

/**
 * The latest thing told on each topic of each plugin.
 *
 * `n` orders the tellings of one topic and never repeats, across restarts
 * of the host too, so a shell that has acted on one `n` can ignore any
 * that is not above it: each is the later of the last `n` plus one and
 * the clock, which keeps it rising without anything written to disk.
 */
export class ToldTopics {
  private readonly latest = new Map<string, { n: number; body: unknown }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Keeps `body` as the topic's latest and answers its `n`. */
  tell(plugin: string, topic: string, body: unknown): number {
    const key = `${plugin}/${topic}`;
    const n = Math.max((this.latest.get(key)?.n ?? 0) + 1, this.now());
    this.latest.set(key, { n, body });
    return n;
  }

  read(plugin: string, topic: string): { n: number; body: unknown } {
    return this.latest.get(`${plugin}/${topic}`) ?? { n: 0, body: null };
  }
}
