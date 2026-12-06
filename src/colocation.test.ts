// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Colocated tests are collected, and never built.
 *
 * This file is the proof of the mechanism, and it is deliberately in
 * `src/` rather than `tests/`: if the vitest `include` ever loses
 * `src/**`, this test stops being COLLECTED — and a test that is not
 * collected cannot fail, so an assertion inside it would prove nothing
 * about its own collection. What catches that is the sibling assertion in
 * `tests/colocated-tests.test.ts`, which lives in `tests/` and checks
 * that this file was picked up.
 *
 * The two halves are load-bearing together:
 *   - this file proves a colocated test RUNS;
 *   - the sibling proves this file is SEEN, and that it stays out of
 *     `dist/`.
 *
 * Why any of this exists: `src/plugin-api/` is a public contract that
 * changes on its own review track, so its tests have to be able to sit
 * beside it rather than in a shared `tests/` tree.
 */
import { describe, expect, it } from "vitest";

/** Exported so the sibling can prove this module was actually loaded. */
export const COLOCATION_PROOF = "src-colocated-test-ran";

describe("a test inside src/ runs (#177 step 1)", () => {
  it("is collected by vitest", () => {
    expect(COLOCATION_PROOF).toBe("src-colocated-test-ran");
  });
});
