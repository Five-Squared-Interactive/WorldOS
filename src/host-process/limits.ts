// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Per-world limits for a host serving many worlds, so one world cannot harm
 * the rest: how much its store may hold, how fast it may be written, how
 * many plugins it may run. A world's `worldos.config.json` may set its own
 * (`limits`); the operator's are a ceiling a world's own cannot raise.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface WorldLimits {
  /** Bytes the world's store may occupy on disk. */
  storeBytes?: number;
  /** Placement writes (puts and deletes) per minute. */
  writesPerMinute?: number;
  /** Plugins the world may run. */
  plugins?: number;
}

const KEYS = ["storeBytes", "writesPerMinute", "plugins"] as const;

/** The limits a world's config names, ignoring anything that is not a non-negative number. */
export function limitsOf(raw: unknown): WorldLimits {
  if (typeof raw !== "object" || raw === null) return {};
  const out: WorldLimits = {};
  for (const k of KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
}

/** Each limit is the lower of the world's and the operator's; either alone applies as it is. */
export function effectiveLimits(world: WorldLimits, operator: WorldLimits = {}): WorldLimits {
  const out: WorldLimits = {};
  for (const k of KEYS) {
    const a = world[k];
    const b = operator[k];
    if (a !== undefined || b !== undefined) out[k] = Math.min(a ?? Infinity, b ?? Infinity);
  }
  return out;
}

/** Not the store: the palette's files, plugins and their data, and the world's own settings. */
const NOT_STORE = new Set(["assets", "plugins", "plugin-data", "worldos.config.json"]);

/** Bytes the world's store occupies: every file in its directory but the palette, plugins and settings. */
export function storeBytesUsed(dir: string): number {
  let total = 0;
  const walk = (d: string, top: boolean) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (top && NOT_STORE.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, false);
      else if (e.isFile()) total += statSync(p).size;
    }
  };
  walk(dir, true);
  return total;
}

export interface RateLimiter {
  /** Takes one write; `retryAfterS` says when the next would be allowed. */
  take(now?: number): { ok: true } | { ok: false; retryAfterS: number };
}

/**
 * A token bucket refilling evenly at `perMinute` a minute. It holds a minute's worth unless `holds` says
 * otherwise: a smaller bucket lets less through at once.
 */
export function createRateLimiter(perMinute: number, holds: number = perMinute): RateLimiter {
  const rate = perMinute / 60_000;
  let tokens = holds;
  let at = Date.now();
  return {
    take(now = Date.now()) {
      tokens = Math.min(holds, tokens + (now - at) * rate);
      at = now;
      if (tokens >= 1) {
        tokens -= 1;
        return { ok: true };
      }
      const waitMs = rate > 0 ? (1 - tokens) / rate : 60_000;
      return { ok: false, retryAfterS: Math.max(1, Math.ceil(waitMs / 1000)) };
    },
  };
}
