// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The restart budget (`worldos-plugin-hosting.md` §7), on a
 * fake clock: 1 s doubling to 30 s, the backoff reset after 60 s running,
 * and `failed` on the 5th crash within 5 minutes.
 */
import { describe, expect, it } from "vitest";
import { RestartPolicy } from "../../src/host-process/plugins/restart-policy.js";

function clock() {
  let t = 1_000_000;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("restart policy", () => {
  it("backs off from 1 s, doubling to at most 30 s", () => {
    const c = clock();
    const p = new RestartPolicy({ budget: 100 }, c.now);
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      p.started();
      c.advance(10);
      const d = p.crashed();
      if (!d.restart) throw new Error("gave up early");
      delays.push(d.delayMs);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it("gives up on the 5th crash within 5 minutes", () => {
    const c = clock();
    const p = new RestartPolicy({}, c.now);
    const outcomes: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      p.started();
      c.advance(1000);
      outcomes.push(p.crashed().restart);
    }
    expect(outcomes).toEqual([true, true, true, true, false]);
  });

  it("does not count crashes older than 5 minutes", () => {
    const c = clock();
    const p = new RestartPolicy({}, c.now);
    for (let i = 0; i < 4; i++) {
      p.started();
      c.advance(1000);
      expect(p.crashed().restart).toBe(true);
    }
    c.advance(5 * 60_000);
    p.started();
    c.advance(1000);
    expect(p.crashed().restart).toBe(true);
  });

  it("resets the backoff after 60 s of running", () => {
    const c = clock();
    const p = new RestartPolicy({ budget: 100 }, c.now);
    for (let i = 0; i < 3; i++) {
      p.started();
      c.advance(10);
      p.crashed();
    }
    p.started();
    c.advance(60_000);
    expect(p.crashed()).toEqual({ restart: true, delayMs: 1000 });
  });
});
