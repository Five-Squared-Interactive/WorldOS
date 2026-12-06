// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * WorldOS — the core, constructed over injected host capabilities (§7).
 *
 * `createWorldOS(host)` is the whole constructor. Nothing here reaches for
 * a filesystem, a clock or a random source directly; everything arrives
 * on the host, which is what lets the same core run in a tab and in a
 * process without a branch (§2.0).
 *
 * This is the Floor slice: the write pipeline, the snapshot, the
 * synthesized palette and the merge. Leases under contention, sidecars,
 * variants, the feed with a real subscriber, plugins and the worker host
 * are each additive on it, which is the point.
 */
import { conflict, forbidden, invalidRecord, WorldOSError } from "./errors.js";
import { route } from "./core/namespace.js";
import { checkId, checkRecord, checkTransform } from "./core/validate.js";
import { resolveEntity, seedTransform } from "./core/merge.js";
import { newPass, walkChain } from "./core/chain.js";
import { SNAPSHOT_TOMBSTONE_BUDGET, tombstoneFloor } from "./core/floors.js";
import type {
  Ack,
  AclRow,
  Host,
  Operation,
  PaletteManifest,
  PlacementRow,
  Precondition,
  PrefabDoc,
  ResolvedEntity,
  SnapshotPayload,
} from "./types.js";

export type {
  Ack,
  Host,
  Meter,
  MetricAttributes,
  Operation,
  PaletteManifest,
  PlacementRow,
  PlacementsStore,
  Precondition,
  PrefabDoc,
  ResolvedEntity,
  SnapshotPayload,
} from "./types.js";
export { WorldOSError } from "./errors.js";

export interface WorldOS {
  submit(op: Operation): Promise<Ack>;
  snapshot(): Promise<SnapshotPayload>;
  palette(): Promise<PaletteManifest>;
  /**
   * Make a principal's grants equal `scopes`. For the host, never an
   * ingress: a plugin host calls it with a plugin's manifest scopes.
   * Each row that changes is a stamped write (§5.3 puts grants inside the
   * guarantee): the next `world_seq`, persisted, then `acl-changed`.
   */
  setGrants(principal: string, scopes: AclRow["scope"][]): Promise<void>;
  /** The scopes `asker` holds, its own and, when signed in, the `signed-in` principal's: `acl/self`. */
  scopesOf(asker: Asker): Promise<AclRow["scope"][]>;
  /** Every live grant, by principal: `acl` read, which needs `owner`. */
  grants(asker: Asker): Promise<Array<{ principal: string; scopes: AclRow["scope"][] }>>;
  /**
   * Make `target`'s grants equal `scopes`: an `acl/<target>` write, which
   * needs `owner`. Only `placement` and `palette` are given this way, to
   * a verified principal or to `signed-in`; the owner's own row is the
   * host's, never changed through `acl/`.
   */
  grant(asker: Asker, target: string, scopes: AclRow["scope"][]): Promise<void>;
}

/** Who asks: a principal, and whether the host verified it from a pass. */
export interface Asker {
  principal: string;
  signedIn?: boolean;
}

/** The principal whose grants every verified principal also holds. */
export const SIGNED_IN = "signed-in";
/** The scopes `acl/<principal>` gives. `owner` and `checkpoints` are the host's to seed. */
const GRANTABLE = new Set<AclRow["scope"]>(["placement", "palette"]);

/** Whether `asker` holds `scope` among live `grants`. */
function holds(grants: AclRow[], asker: Asker, scope: AclRow["scope"]): boolean {
  return grants.some((g) => g.scope === scope && (g.principal === asker.principal || (asker.signedIn === true && g.principal === SIGNED_IN)));
}

/** Throws INVALID_RECORD unless `target` and `scopes` are a grant `acl/` may write. */
export function checkGrant(target: string, scopes: unknown): asserts scopes is AclRow["scope"][] {
  const named = target === SIGNED_IN || (target.includes("#") && target.length <= 512 && !/[^\x21-\x7e]/.test(target));
  if (!named) throw invalidRecord(`a grant goes to a verified principal (<issuer>#<sub>) or to "${SIGNED_IN}", not ${JSON.stringify(target.slice(0, 80))}`);
  if (!Array.isArray(scopes) || !scopes.every((s) => GRANTABLE.has(s as AclRow["scope"]))) {
    throw invalidRecord(`scopes are some of ${[...GRANTABLE].join(" and ")}`);
  }
}

/**
 * Anything the store throws becomes STORE_FAILED, with the cause kept.
 *
 * The error set is closed (§5.4) and each code carries a defined shell
 * behaviour. A raw `Error: disk went away` arriving at a shell matches no
 * branch, so the shell has nothing to do with it — which is the failure
 * an enumerated error set exists to prevent.
 */
async function commitOrFail<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof WorldOSError) throw cause;
    throw new WorldOSError("STORE_FAILED", "persist failed after authorize", { cause });
  }
}

/**
 * The precondition, evaluated (§5.3). Throws `CONFLICT` or returns.
 *
 * Called from INSIDE the write's store transaction, reading through the
 * same `tx` — which is the requirement, not an implementation detail.
 * §5.3 works through the failure when the two are split: a client submits
 * `?if_absent=55`; the authority reads the floor, 55, and matches; a reap
 * then drops path P's tombstone and advances the floor to 60; the
 * authority reads "no tombstone at P", matches, and commits — silently
 * reverting a deliberate delete. "Evaluating in the other order merely
 * hides it."
 */
function checkPrecondition(
  precondition: Precondition | undefined,
  existing: PlacementRow | undefined,
  floor: string | undefined,
): void {
  if (precondition === undefined) return;

  // `{ match: seq }` — the row is at exactly this seq. An ABSENT row has
  // no seq at all, so it cannot match one: treating absence as a match
  // would let a client assert a version of something that was never
  // there. A tombstone likewise — it is not the live row being versioned.
  if ("match" in precondition) {
    if (existing === undefined || existing.deleted === 1) {
      throw conflict(`no live row to match seq ${precondition.match}`);
    }
    if (existing.seq !== precondition.match) {
      throw conflict(`seq is ${existing.seq}, not ${precondition.match}`);
    }
    return;
  }

  // `{ absent: floor | "none" }` — THREE terms, all of them:
  //   1. no live row,
  //   2. no tombstone,
  //   3. the quoted retention_floor is still the value the client saw.
  //
  // §5.3 spends four paragraphs on why any two is a guard that can be
  // walked through. Term 2 closes an ABA: absence alone is not a fence,
  // because a row's seq is what fences a window and absence has none —
  // the tombstone supplies it. Term 3 closes the case where reaping
  // REMOVED that tombstone mid-window: reaping bumps no seq, so it moves
  // nothing the tag compares against, and without the floor quoted "the
  // tombstone was the fence and reaping removed it".
  if ("absent" in precondition) {
    if (existing !== undefined && existing.deleted === 0) {
      throw conflict(`a live row exists at seq ${existing.seq}`);
    }
    if (existing !== undefined && existing.deleted === 1) {
      throw conflict(`a tombstone exists at seq ${existing.seq}`);
    }
    // The `"none"` sentinel is a PUBLICATION value from a tombstone-less
    // runtime (§3.5), never a stored meta key. It says "I keep no
    // tombstones at all", which short-circuits the term rather than
    // entering the comparison — comparing it as a number would coerce it
    // to NaN and fail every time.
    if (precondition.absent !== "none") {
      const current = Number(floor ?? "0");
      if (current !== precondition.absent) {
        throw conflict(
          `retention_floor moved from ${precondition.absent} to ${current} — absence was manufactured since you looked`,
        );
      }
    }
    return;
  }

  // `{ tombstone: seq }` — a tombstoned row at exactly this seq. The
  // loss branch of reconciliation: the client knows its item was
  // deleted and at which position, and writes against that fact.
  if (existing === undefined) throw conflict(`no tombstone at seq ${precondition.tombstone}`);
  if (existing.deleted === 0) {
    throw conflict(`the row is live at seq ${existing.seq}, not a tombstone`);
  }
  if (existing.seq !== precondition.tombstone) {
    throw conflict(`tombstone is at seq ${existing.seq}, not ${precondition.tombstone}`);
  }
}

export function createWorldOS(host: Host): WorldOS {
  /**
   * `rid` is pure client-side correlation: echoed back, used to dedupe a
   * retry against THIS runtime, never stamped and never a wid source.
   * In-memory per runtime is therefore exactly the right lifetime — a
   * durable map would claim a guarantee the field does not make.
   *
   * Keyed by (attachment, rid) and NOT by rid alone. The rid is entirely
   * client-chosen: keyed on it alone, two visitors whose counters both
   * start at 1 — the ordinary way a client mints one — and the second
   * submitter gets the FIRST one's ack back, having never reached
   * validation, authorization or the store. A successful-looking ack
   * belonging to someone else's write, and their placement silently never
   * written. The Floor is precisely the many-visitors-one-principal case,
   * so that would be the default outcome rather than an edge.
   *
   * `attachment` is the right scope because §7 requires one attachment
   * per authenticated shell session, which is what makes "this caller"
   * well-defined. Keying on `principal` would collapse every visitor of
   * an open world into one bucket, since they share `open-world`.
   */
  const acksByRid = new Map<string, Ack>();
  // The separator is an escape SEQUENCE and is not optional. Written as a
  // raw byte it makes this file diff as BINARY; removed entirely it lets
  // {attachment:"ab", rid:"c"} and {attachment:"a", rid:"bc"} key the
  // same, which is the cross-visitor dedupe bug again. A test pins the
  // separator for exactly this reason.
  const ridKey = (op: Operation) => `${op.attachment}\u0000${op.rid}`;

  /**
   * The prefab chain a placement is against, for the SEED only.
   *
   * This call site follows `$prefab` edges with the SAME walker the
   * shell's resolve does (`core/chain.ts`). It does not grow its own: a
   * second walk here with its own seen-set and lookup strategy would
   * drift from the first, and a structural test keeps it to one.
   *
   * The authority's palette is local and already in memory, so the fetch
   * is a lookup and the budget will never bite here — but it walks under
   * the same guards regardless, because a world's own palette is authored
   * data too and a cycle in it must not hang the write path.
   */
  async function chainFor(ref: string): Promise<PrefabDoc[]> {
    const prefabs = host.prefabs?.() ?? [];
    const { chain } = await walkChain(ref, {
      pass: newPass(),
      fetchPrefab: async (r) => prefabs.find((p) => p.ref === r || p.label === r),
    });
    return chain;
  }

  /**
   * The total order (§2.1), and it has to be here rather than in a host.
   *
   * "One op's authorize→persist window admits no interleaving with
   * another op on any path — persist effects apply in op order, one at a
   * time, even over an async store (the host awaits each persist effect
   * before the core admits the next op). The §6 lease guarantee is
   * order-relative, and this serialization is what makes it structural
   * rather than hopeful."
   *
   * A store that commits synchronously — a JSON file, an in-memory map —
   * never lets two submits actually overlap, so it cannot reveal a core
   * that admits them concurrently. Against a store that settles on a
   * later turn, such a core lets two writes both read `world_seq` 0 and
   * both claim seq 1: a lost update, with two rows sharing a position and
   * the second silently overwriting the first's place in the order.
   *
   * A queue rather than a per-path lock, because the guarantee is stated
   * over ANY path. Per-path would satisfy a contended-row test and leave
   * §6's lease rule — which is order-relative across the world — resting
   * on nothing.
   */
  let tail: Promise<unknown> = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    // Chain onto the tail, and keep the tail unrejected so one failed op
    // cannot poison every op behind it.
    const next = tail.then(work, work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * The instruments, made once and only when the host gave a meter. Every
   * use below is behind `metrics?.`, so a host without one pays for
   * nothing but that check.
   */
  const metrics = host.meter
    ? {
        ops: host.meter.createCounter("worldos.ops", { description: "operations submitted, by op, outcome and refusal code" }),
        authorize: host.meter.createHistogram("worldos.authorize.duration", { unit: "ms", description: "reading grants and deciding a write" }),
        persist: host.meter.createHistogram("worldos.persist.duration", { unit: "ms", description: "committing a write to the store" }),
        snapshot: host.meter.createHistogram("worldos.snapshot.duration", { unit: "ms", description: "reading a snapshot" }),
        placements: host.meter.createHistogram("worldos.snapshot.placements", { description: "live placements in a snapshot" }),
      }
    : undefined;

  async function submit(op: Operation): Promise<Ack> {
    if (!metrics) return serialize(() => admit(op));
    try {
      const ack = await serialize(() => admit(op));
      metrics.ops.add(1, { op: op.op, outcome: "accepted" });
      return ack;
    } catch (error) {
      const code = error instanceof WorldOSError ? error.code : "STORE_FAILED";
      metrics.ops.add(1, { op: op.op, outcome: "refused", code });
      throw error;
    }
  }

  async function admit(op: Operation): Promise<Ack> {
    // 1. Route. Every operation passes here, so an unrouted path is
    //    unreachable rather than merely unhandled.
    const target = route(op.path);

    if (op.rid !== undefined) {
      const previous = acksByRid.get(ridKey(op));
      if (previous) return previous;
    }

    // 2. Grammar and shape, before authorization touches anything.
    //
    //    A DELETE carries no body: §3.2 makes a tombstone a stamp on the
    //    row that is already there, not a re-statement of it. So the
    //    record checks apply to a put and nothing else — running them on
    //    a delete would kill every body-less delete as INVALID_RECORD.
    checkId(target.id);
    const isDelete = op.op === "delete";

    let record: ReturnType<typeof checkRecord> | undefined;
    let transform: PlacementRow["transform"] | undefined;
    if (!isDelete) {
      record = checkRecord(op.body);

      // 2b. The prefab chain this placement is against, for the SEED only.
      //     §3.3: `defaults.transform` seeds a NEW placement at placement
      //     time and is never re-applied on resolve. The two halves of that
      //     rule live apart deliberately — see core/merge.ts.
      const chain = await chainFor(record.prefab_ref);
      transform = seedTransform(chain, record.transform);
      if (transform === undefined) {
        throw invalidRecord("transform is required and no prefab default seeds one");
      }
      // The SEED gets the same check the body got. A prefab default is as
      // capable of being malformed as a write, and it reaches the store by
      // the same path — checking only the half a client supplied would be
      // enforcing the vocabulary on the trusted input and not the other.
      checkTransform(transform);
    }

    // 3. Authorize. The Floor's open-world principal holds `placement`;
    //    no lease exists on the path, which is trivially true here
    //    because nothing takes one.
    const authorizing = metrics ? host.clock.now() : 0;
    const grants = await host.store.grants();
    if (!holds(grants, op, target.scope)) throw forbidden(op.principal, target.scope);
    metrics?.authorize.record(host.clock.now() - authorizing);

    // 4. Persist. ONE transaction: the precondition's evaluation, the
    //    row, the world_seq increment, the stamp — and, while sync is not
    //    attached, the retention floor.
    //
    //    The precondition is evaluated INSIDE the transaction and not
    //    before it. §5.3 is emphatic, with a worked example: "a
    //    check-then-act split by anything is not a check." Its case is a
    //    reap landing between the floor read and the commit; the same
    //    window admits any concurrent committer, so the guard reads
    //    through the same `tx` that writes.
    const wid = host.ids.random();
    const persisting = metrics ? host.clock.now() : 0;
    // §5.4: a persist that fails after authorize is STORE_FAILED —
    // "retry with backoff; nothing was published". A raw store error
    // reaching a shell gives it no defined behaviour to follow, and the
    // closed error set is the whole point of §5.4.
    const row = await commitOrFail(() => host.store.commit((tx) => {
      const existing = tx.placement(target.id);
      checkPrecondition(op.precondition, existing, tx.meta("retention_floor"));

      const seq = Number(tx.meta("world_seq") ?? "0") + 1;

      if (isDelete) {
        // §3.2: "A delete retains the row, sets this, and stamps wid/seq
        // like any other write." Deleting what is not there is a
        // CONFLICT rather than a silent success — a tombstone invented
        // for a row that never existed would fence a window nothing
        // ever occupied, and would tell the client its delete took
        // effect on state that was never real.
        if (existing === undefined) throw conflict(`nothing to delete at ${op.path}`);
        if (existing.deleted === 1) throw conflict(`${op.path} is already deleted`);

        const tombstone: PlacementRow = {
          ...existing,
          seq,
          wid,
          writer: op.attachment,
          deleted: 1,
          updated_at: new Date(host.clock.now()).toISOString(),
        };
        tx.putPlacement(tombstone);
        tx.setMeta("world_seq", String(seq));
        if (!host.syncAttached) tx.setMeta("retention_floor", String(seq));
        return tombstone;
      }

      const committed: PlacementRow = {
        id: target.id,
        prefab_ref: record!.prefab_ref,
        transform: transform!,
        overrides: record!.overrides,
        seq,
        wid,
        writer: op.attachment,
        // A put over a tombstone CLEARS the flag. A tombstone is not a
        // gravestone: re-placing an id has to work, and has to leave a
        // row that is live rather than one that is both.
        deleted: 0,
        updated_at: new Date(host.clock.now()).toISOString(),
      };
      tx.putPlacement(committed);
      tx.setMeta("world_seq", String(seq));
      // §5.1's standing invariant, in the commit's own transaction. Keyed
      // on the BIT, never on observing that some publish call did nothing
      // — publish is also a per-path no-op, and a rule reading the call
      // would fire where sync IS attached.
      if (!host.syncAttached) tx.setMeta("retention_floor", String(seq));
      return committed;
    }));
    metrics?.persist.record(host.clock.now() - persisting);

    // 5. Publish, strictly after persist. The ordering discipline holds
    //    even when nobody listens, which is the only way it can be relied
    //    on once somebody does.
    //    Shaped per §3.5's kind. A delete carries NO record and DOES carry
    //    the deleting write's identity: a tombstone published with its
    //    full record under the same shape as a put would make a
    //    subscriber applying the feed resurrect every deleted
    //    placement. `world_seq` and `seq` are both present
    //    and equal here: a placement write's row stamp IS the world
    //    position at commit, and the design carries both because the
    //    non-row kinds carry only the former.
    await host.publish(
      isDelete
        ? { kind: "placement-delete", world_seq: row.seq, id: target.id, wid: row.wid, seq: row.seq }
        : {
            kind: "placement-put",
            world_seq: row.seq,
            id: target.id,
            wid: row.wid,
            seq: row.seq,
            record: { prefab_ref: row.prefab_ref, transform: row.transform, overrides: row.overrides },
          },
    );

    // 6. Ack. `precondition` echoes what was ACTUALLY evaluated — null
    //    here, because a first write asserts none, and that is precisely
    //    the case the echo has to be able to say.
    const ack: Ack = { seq: row.seq, wid: row.wid, precondition: op.precondition ?? null };
    if (op.rid !== undefined) acksByRid.set(ridKey(op), ack);
    return ack;
  }

  async function setGrants(principal: string, scopes: AclRow["scope"][]): Promise<void> {
    return serialize(() => applyGrants(principal, scopes));
  }

  async function scopesOf(asker: Asker): Promise<AclRow["scope"][]> {
    const grants = await host.store.grants();
    return [...new Set(grants.filter((g) => holds([g], asker, g.scope)).map((g) => g.scope))].sort();
  }

  async function grants(asker: Asker): Promise<Array<{ principal: string; scopes: AclRow["scope"][] }>> {
    const rows = await host.store.grants();
    if (!holds(rows, asker, "owner")) throw forbidden(asker.principal, "owner");
    const by = new Map<string, AclRow["scope"][]>();
    for (const g of rows) by.set(g.principal, [...(by.get(g.principal) ?? []), g.scope].sort());
    return [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([principal, scopes]) => ({ principal, scopes }));
  }

  async function grant(asker: Asker, target: string, scopes: AclRow["scope"][]): Promise<void> {
    // Authorized inside the same queue as the change, so no grant lands
    // between the check and the write.
    return serialize(async () => {
      if (!holds(await host.store.grants(), asker, "owner")) throw forbidden(asker.principal, "owner");
      checkGrant(target, scopes);
      if (target === asker.principal) throw new WorldOSError("FORBIDDEN", "the owner's own grants are not changed through acl/");
      await applyGrants(target, scopes);
    });
  }

  async function applyGrants(principal: string, scopes: AclRow["scope"][]): Promise<void> {
    {
      const want = new Set(scopes);
      const changed = await commitOrFail(() =>
        host.store.commit((tx) => {
          const rows = tx.grantsOf(principal);
          let seq = Number(tx.meta("world_seq") ?? "0");
          const out: Array<{ seq: number; wid: string }> = [];
          // Sorted, so the stamps a set of changes takes are a function of
          // the change and not of row order.
          const scopesSeen = [...new Set([...rows.map((r) => r.scope), ...want])].sort();
          for (const scope of scopesSeen) {
            const row = rows.find((r) => r.scope === scope);
            const live = row !== undefined && row.deleted === 0;
            if (live === want.has(scope)) continue;
            seq += 1;
            const wid = host.ids.random();
            tx.putGrant({ principal, scope, seq, wid, deleted: want.has(scope) ? 0 : 1 });
            out.push({ seq, wid });
          }
          if (out.length > 0) {
            tx.setMeta("world_seq", String(seq));
            if (!host.syncAttached) tx.setMeta("retention_floor", String(seq));
          }
          return { out, mayRead: tx.meta("public_read") === "true" };
        }),
      );
      // Published strictly after persist, as every write is. §3.5:
      // `acl-changed` names the principal and the one bit `may_read`, and
      // deliberately not the scope.
      for (const c of changed.out) {
        await host.publish({ kind: "acl-changed", world_seq: c.seq, wid: c.wid, seq: c.seq, record: { principal, may_read: changed.mayRead } });
      }
    }
  }

  async function snapshot(): Promise<SnapshotPayload> {
    if (!metrics) return readSnapshot();
    const started = host.clock.now();
    const payload = await readSnapshot();
    metrics.snapshot.record(host.clock.now() - started);
    metrics.placements.record(payload.placements.length);
    return payload;
  }

  async function readSnapshot(): Promise<SnapshotPayload> {
    const rows = await host.store.placements();
    const retained = await host.store.tombstones();
    const retentionFloor = Number((await host.store.meta("retention_floor")) ?? "0");

    // Most recent first, then cut to the budget: "bounded recent
    // tombstones". Seq is unique per row, so the order is total and the
    // payload stays a function of state.
    const shipped = retained
      .slice()
      .sort((a, b) => b.seq - a.seq)
      .slice(0, SNAPSHOT_TOMBSTONE_BUDGET);

    return {
      world_seq: Number((await host.store.meta("world_seq")) ?? "0"),
      // Ordered by id so the payload is a function of state and not of
      // insertion order — a snapshot two readers can compare.
      placements: rows
        .slice()
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((r) => ({
          id: r.id,
          prefab_ref: r.prefab_ref,
          transform: r.transform,
          overrides: r.overrides,
          seq: r.seq,
          wid: r.wid,
        })),
      // §3.5's entry is exactly `{ id, wid, seq }`. Not the record — a
      // delete carries no record on either wire — and not
      // `writer`, which is INTERNAL and must reach no reader.
      tombstones: shipped.map((r) => ({ id: r.id, wid: r.wid, seq: r.seq })),
      tombstone_floor: tombstoneFloor({
        retentionFloor,
        oldestShipped: shipped.at(-1)?.seq,
        retained: retained.length,
        shipped: shipped.length,
      }),
      // The store's key, as-is. `"none"` is for a runtime that keeps no
      // tombstones (§3.5); this one keeps them, so it never says it.
      retention_floor: retentionFloor,
      // §3.5's block has one more field, `committed` (the sync checkpoint
      // window). It is a separate concern: the contract (plugin-api)
      // gains it first, then this emits it. The design-derived shape tests name that one exclusion.
    };
  }

  async function palette(): Promise<PaletteManifest> {
    // A host that HAS a parsed palette is asked first. §7 makes `files`
    // optional precisely because a host can publish a manifest instead of
    // owning a directory. Consulting only the directory would serve such
    // a host an empty palette while `resolve` happily found its prefabs:
    // two reads of the same thing disagreeing.
    const fromHost = host.prefabs?.() ?? [];
    if (fromHost.length > 0) return { prefabs: fromHost };
    if (!host.files) return { prefabs: [] };
    const { synthesizePalette } = await import("./palette.js");
    return synthesizePalette(host.files);
  }

  // No `resolve`. §2.1: "the authority never merges, it serves sparse
  // placements and prefab documents" — the merge is a client-side
  // library (`@fivesqd/worldos/resolve`) importable by any shell with no
  // core dependency. A method here would be the opposite, and would put
  // the merge on every host.
  return { submit, snapshot, palette, setGrants, scopesOf, grants, grant };
}
