// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * When a crashed plugin is restarted (`worldos-plugin-hosting.md` §7).
 *
 * Two counters, because they answer two questions. The backoff asks "how
 * long before the next try", and resets once a run has lasted
 * `resetAfterMs`: a plugin that ran for a minute is not in a crash loop.
 * The budget asks "is this hopeless", and counts every crash in the last
 * `windowMs` whatever the backoff did: the `budget`-th crash in the window
 * gives up. The defaults are the orchestrator's for regions
 * (`luanti/orchestrator.md` §2.2.4), so one rule is in force everywhere.
 */

export interface RestartSettings {
  initialMs?: number;
  maxMs?: number;
  resetAfterMs?: number;
  /** The crash count within `windowMs` that gives up. */
  budget?: number;
  windowMs?: number;
}

export class RestartPolicy {
  private readonly s: Required<RestartSettings>;
  private attempt = 0;
  private startedAt: number | undefined;
  private crashes: number[] = [];

  constructor(
    settings: RestartSettings,
    private readonly now: () => number,
  ) {
    this.s = {
      initialMs: settings.initialMs ?? 1000,
      maxMs: settings.maxMs ?? 30_000,
      resetAfterMs: settings.resetAfterMs ?? 60_000,
      budget: settings.budget ?? 5,
      windowMs: settings.windowMs ?? 5 * 60_000,
    };
  }

  /** A launch began. */
  started(): void {
    this.startedAt = this.now();
  }

  /** A launch crashed: restart after `delayMs`, or give up. */
  crashed(): { restart: true; delayMs: number } | { restart: false } {
    const t = this.now();
    if (this.startedAt !== undefined && t - this.startedAt >= this.s.resetAfterMs) this.attempt = 0;
    this.crashes = this.crashes.filter((c) => t - c < this.s.windowMs);
    this.crashes.push(t);
    if (this.crashes.length >= this.s.budget) return { restart: false };
    const delayMs = Math.min(this.s.initialMs * 2 ** this.attempt, this.s.maxMs);
    this.attempt += 1;
    return { restart: true, delayMs };
  }
}
