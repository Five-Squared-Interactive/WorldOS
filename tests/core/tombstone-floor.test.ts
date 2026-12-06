// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The payload floor's rule, all four branches (§5.3).
 *
 * §5.3 spends two paragraphs on why `tombstone_floor` describes THIS
 * PAYLOAD and not the store, and then on the case a maximum cannot
 * express: no tombstones shipped. The
 * rule is small enough to hold as a pure function and large enough to
 * get wrong in the fail-open direction, so every branch is pinned here
 * — including the sentinel branch, which the pipeline cannot reach while
 * the payload budget is a positive constant.
 */
import { describe, expect, it } from "vitest";
import { tombstoneFloor } from "../../src/core/floors.js";

describe("tombstone_floor (§5.3)", () => {
  it("is the retention floor when the shipped list is complete", () => {
    expect(tombstoneFloor({ retentionFloor: 7, oldestShipped: 12, retained: 3, shipped: 3 })).toBe(7);
  });

  it("is the oldest shipped seq when the list was truncated and that is higher", () => {
    // "the store's retention floor when the list is complete, and the
    // oldest shipped tombstone's seq when it was truncated, whichever is
    // higher"
    expect(tombstoneFloor({ retentionFloor: 7, oldestShipped: 4200, retained: 5000, shipped: 1024 })).toBe(4200);
  });

  it("stays at the retention floor when truncated but the floor is already higher", () => {
    // The detached case: §5.1 pins the store floor to world_seq, above
    // every tombstone. "Whichever is higher" keeps the honest answer.
    expect(tombstoneFloor({ retentionFloor: 9000, oldestShipped: 4200, retained: 5000, shipped: 1024 })).toBe(9000);
  });

  it("is the retention floor when none shipped because none exist", () => {
    // "None shipped because none exist, no delete having ever happened,
    // is the store's retention floor, and absence really is answerable
    // everywhere below it."
    expect(tombstoneFloor({ retentionFloor: 7, oldestShipped: undefined, retained: 0, shipped: 0 })).toBe(7);
  });

  it('is "none" when none shipped although the store holds some', () => {
    // "None shipped although the store holds some is the sentinel
    // `"none"`, because THAT PAYLOAD can answer about nothing whatever
    // the store knows." The literal maximum would say 7 here — the
    // FALSE LOST direction §5.3 names.
    expect(tombstoneFloor({ retentionFloor: 7, oldestShipped: undefined, retained: 40, shipped: 0 })).toBe("none");
  });
});
