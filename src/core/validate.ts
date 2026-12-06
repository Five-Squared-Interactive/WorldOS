// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The grammar and shape checks the pipeline runs before it authorizes
 * (§5.3, step 7 of the walkthrough).
 *
 * These raise INVALID_RECORD, which is a different code from FORBIDDEN on
 * purpose: their shell behaviours are opposite — fix client-side, versus
 * surface and never retry silently — so a shell handed one code for both
 * would have to guess.
 */
import { invalidRecord } from "../errors.js";
import type { PlacementRow } from "../types.js";

/**
 * The placement id grammar (§3.2): 1–128 characters of `[A-Za-z0-9._:-]`,
 * adopted from the protocol document's §3.5 "so one id discipline spans
 * store and wire". The DDL's `CHECK (length(id) BETWEEN 1 AND 128)` is
 * the backstop; this is the front door.
 */
const ID_GRAMMAR = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Refused case-insensitively, per §3.2. Not decoration: on a store that
 * keys a plain object, `PUT entities/__proto__` is ACKED and then
 * silently lost — the write sets the object's prototype instead of adding
 * a key, so it is in no snapshot and on no disk while `placement()`
 * still finds it through the prototype chain. The store guards against
 * this too; this is the layer the design names.
 */
const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);

export function checkId(id: string): void {
  if (!ID_GRAMMAR.test(id)) {
    throw invalidRecord(
      `id ${JSON.stringify(id)} is not 1..128 characters of [A-Za-z0-9._:-] (§3.2)`,
    );
  }
  if (RESERVED_IDS.has(id.toLowerCase())) {
    throw invalidRecord(`id ${JSON.stringify(id)} is a reserved name (§3.2)`);
  }
}

/** The parsed, validated write body. `transform` may be absent: §3.3 lets
 *  a prefab's `defaults.transform` seed a NEW placement, so the pipeline
 *  decides whether one was available, not this function. */
export interface CheckedRecord {
  prefab_ref: string;
  transform?: unknown;
  overrides: Record<string, unknown>;
}

/** `placement-wire` (§3.3). */
export function checkRecord(body: unknown): CheckedRecord {
  if (typeof body !== "object" || body === null) throw invalidRecord("body is not an object");
  const record = body as Record<string, unknown>;

  const prefabRef = record.prefab_ref;
  if (typeof prefabRef !== "string") throw invalidRecord("prefab_ref is required and must be a string");
  if (prefabRef.length < 1 || prefabRef.length > 2048) {
    throw invalidRecord(`prefab_ref length ${prefabRef.length} is outside 1..2048`);
  }

  // `seq` and `wid` are server-stamped and READ-ONLY (§3.3). A body
  // naming either is refused rather than ignored: accepting a client's
  // `wid` hands back exactly the forgery authority-minting removes, and
  // silently dropping it would tell the client its value was taken.
  for (const stamped of ["wid", "seq"]) {
    if (record[stamped] !== undefined) {
      throw invalidRecord(`${stamped} is server-stamped and read-only`);
    }
  }

  // Optional HERE, because a prefab's `defaults.transform` may seed one
  // (§3.3). The pipeline refuses a placement that ends up with no pose at
  // all — a placement with no pose is not a placement, and defaulting to
  // the origin would put an object somewhere nobody asked for.
  if (record.transform !== undefined) checkTransform(record.transform);

  const overrides = record.overrides ?? {};
  if (typeof overrides !== "object" || overrides === null) {
    throw invalidRecord("overrides must be an object");
  }

  return {
    prefab_ref: prefabRef,
    transform: record.transform,
    overrides: overrides as Record<string, unknown>,
  };
}

/**
 * A transform is `veml-parse`'s `Vec3`/`Quat`, and that has to be CHECKED
 * rather than asserted by a cast.
 *
 * "One numeric vocabulary across VEML, the store and the wire" is only
 * true if the boundary enforces it. Without this, `{ foo: "bar" }` passes
 * validation, is stored, and comes back out through `publish` and
 * `resolve` as though it conformed — a malformed pose travelling the
 * whole pipeline wearing the type's name. Enforcing it at the type level
 * only is not enforcing it at all: types are erased before any of this
 * runs.
 */
function checkVec(value: unknown, field: string, keys: readonly string[]): void {
  if (typeof value !== "object" || value === null) {
    throw invalidRecord(`transform.${field} must be an object`);
  }
  const v = value as Record<string, unknown>;
  for (const k of keys) {
    if (typeof v[k] !== "number" || !Number.isFinite(v[k])) {
      throw invalidRecord(`transform.${field}.${k} must be a finite number`);
    }
  }
}

export function checkTransform(value: unknown): void {
  if (typeof value !== "object" || value === null) {
    throw invalidRecord("transform must be an object");
  }
  const t = value as Record<string, unknown>;
  checkVec(t.position, "position", ["x", "y", "z"]);
  checkVec(t.rotation, "rotation", ["x", "y", "z", "w"]);
  checkVec(t.scale, "scale", ["x", "y", "z"]);
}
