// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The closed error set (§5.4). Each code carries a defined shell
 * behaviour, so two failures that need different responses must never
 * share a code — a refusal a shell cannot tell apart is a defect even
 * when nothing is corrupted.
 */
export type ErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "LEASE_HELD"
  | "CONFLICT"
  | "NOT_FOUND"
  | "INVALID_RECORD"
  | "UNSUPPORTED_PATH"
  | "STORE_FAILED"
  // The host's own refusals, before or around the core: a host serving many
  // worlds keeps one from harming the rest. Each needs its own shell
  // behaviour, so none shares a code.
  | "RATE_LIMITED"
  | "QUOTA_EXCEEDED"
  | "UNAVAILABLE";

export class WorldOSError extends Error {
  readonly code: ErrorCode;
  readonly detail?: unknown;

  constructor(code: ErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "WorldOSError";
    this.code = code;
    this.detail = detail;
  }
}

/** Grammar, shape or size violation — fix client-side, never a crash. */
export const invalidRecord = (detail: string) =>
  new WorldOSError("INVALID_RECORD", `invalid record: ${detail}`, { detail });

/** Principal lacks the scope — surface, never retry silently. */
export const forbidden = (principal: string, scope: string) =>
  new WorldOSError("FORBIDDEN", `principal "${principal}" lacks the ${scope} scope`);

/** No backend behind the prefix — a shell bug, surfaced loudly. */
export const unsupportedPath = (path: string) =>
  new WorldOSError("UNSUPPORTED_PATH", `no backend routes "${path}"`);

/**
 * A precondition did not hold, or a delete named nothing (§5.3).
 *
 * One code for both, because the shell's response is the same one: re-read
 * and decide. The message carries which term failed, since a client that
 * asserted three things at once (`{ absent }`) otherwise cannot tell
 * which of them moved — and §5.3's whole argument for that form is that
 * the three fail for different reasons.
 */
export const conflict = (detail: string) =>
  new WorldOSError("CONFLICT", `precondition failed: ${detail}`, { detail });
