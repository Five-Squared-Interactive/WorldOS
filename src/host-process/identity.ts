// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Who a writer is, from a bearer token: an OIDC ID or access token, a JWT,
 * verified offline against the published keys of an issuer the world
 * trusts. Any issuer is verified the same way; none is special.
 *
 * Each rule below is here because a verifier without it accepts a forgery:
 * - the algorithm comes from the key, never from the token, and only RS256
 *   and ES256 are taken, so `none` and an HS256 "signed" with the public key
 *   fail;
 * - the issuer must be one the world names, matched exactly;
 * - the signature is checked with the key the issuer publishes under the
 *   token's `kid`, fetched by discovery (or from a named JWKS) and kept, and
 *   fetched again, at most every half minute, for a `kid` not yet seen;
 * - `exp` is required, and it and `nbf` are held to with a small skew;
 * - the token must have been issued to one of the world's own clients at the
 *   issuer: its `client_id`, else its `azp`, else one of its audiences.
 *   A token the issuer gave another site, or its own sign-in, is that site's
 *   and never writes here, so an issuer named without clients verifies
 *   nobody, whatever audience it names;
 * - where the world names an audience, the token must carry it too.
 *
 * Keys are fetched once however many tokens wait on them, and an issuer that
 * cannot be reached is asked again at most every half minute.
 *
 * The writer is named `<issuer>#<subject>`, so two issuers never name two
 * people alike.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";

export interface TrustedIssuer {
  /** The issuer's identifier, as its tokens' `iss` carries it. */
  issuer: string;
  /** Its JWKS, when not found by discovery at `<issuer>/.well-known/openid-configuration`. */
  jwks?: string;
  /** The audience a token must carry, when the world names one. */
  audience?: string;
  /** The world's own clients at the issuer: the ones its visitors sign in through. */
  clients?: string[];
}

const ALGORITHMS: Record<string, { kty: string; sign: { dsaEncoding?: "ieee-p1363" } }> = {
  RS256: { kty: "RSA", sign: {} },
  ES256: { kty: "EC", sign: { dsaEncoding: "ieee-p1363" } },
};
const SKEW_S = 30;
const REFETCH_MS = 30_000;
const KEEP_MS = 10 * 60_000;

async function fetchJsonDefault(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

const decode = (part: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const slash = (s: string) => (s.endsWith("/") ? s : `${s}/`);

/**
 * A verifier: a token in, the writer's name out, or null for any token that
 * is not good. It never throws; an issuer it cannot reach verifies nobody.
 */
export function createBearerVerifier(o: {
  issuers: TrustedIssuer[];
  fetchJson?: (url: string) => Promise<unknown>;
  now?: () => number;
}): (token: string) => Promise<string | null> {
  const fetchJson = o.fetchJson ?? fetchJsonDefault;
  const now = o.now ?? Date.now;
  const trusted = new Map(o.issuers.map((i) => [i.issuer, i]));
  const keys = new Map<string, { at: number; byKid: Map<string, { key: KeyObject; kty: string; alg?: string }> }>();
  // When each issuer's keys were last fetched for a kid they lacked: a forger naming made-up kids cannot make every request a fetch.
  const missed = new Map<string, number>();
  // A fetch in flight, shared by every token waiting on it, and when an issuer last failed to answer.
  const loading = new Map<string, Promise<void>>();
  const failed = new Map<string, number>();

  /** The issuer's JWKS address: OpenID Connect discovery, else OAuth authorization server metadata (RFC 8414). */
  const jwksOf = async (issuer: string): Promise<unknown> => {
    const u = new URL(issuer);
    const path = u.pathname.replace(/\/$/, "");
    for (const at of [`${slash(issuer)}.well-known/openid-configuration`, `${u.origin}/.well-known/oauth-authorization-server${path}`]) {
      try {
        const doc = (await fetchJson(at)) as { issuer?: unknown; jwks_uri?: unknown };
        if (doc.issuer === issuer && typeof doc.jwks_uri === "string") return doc.jwks_uri;
      } catch {
        // Not published here: try the next.
      }
    }
    return undefined;
  };

  const fetchKeys = async (i: TrustedIssuer) => {
    const jwksUrl = i.jwks ?? (await jwksOf(i.issuer));
    if (typeof jwksUrl !== "string") throw new Error(`${i.issuer} publishes no keys`);
    const set = (await fetchJson(jwksUrl)) as { keys?: Array<Record<string, unknown>> };
    const byKid = new Map<string, { key: KeyObject; kty: string; alg?: string }>();
    for (const k of set.keys ?? []) {
      if (typeof k.kid !== "string" || typeof k.kty !== "string") continue;
      try {
        byKid.set(k.kid, { key: createPublicKey({ key: k as never, format: "jwk" }), kty: k.kty, ...(typeof k.alg === "string" ? { alg: k.alg } : {}) });
      } catch {
        // A key this process cannot read verifies nothing.
      }
    }
    keys.set(i.issuer, { at: now(), byKid });
  };

  const load = (i: TrustedIssuer): Promise<void> => {
    const held = loading.get(i.issuer);
    if (held) return held;
    if (now() - (failed.get(i.issuer) ?? -Infinity) < REFETCH_MS) return Promise.reject(new Error(`${i.issuer} did not answer lately`));
    const p = fetchKeys(i)
      .catch((error: unknown) => {
        failed.set(i.issuer, now());
        throw error;
      })
      .finally(() => loading.delete(i.issuer));
    loading.set(i.issuer, p);
    return p;
  };

  /** Whether the token was issued to one of the world's clients. */
  const forClient = (i: TrustedIssuer, claims: Record<string, unknown>): boolean => {
    const clients = i.clients ?? [];
    const named = typeof claims.client_id === "string" ? claims.client_id : typeof claims.azp === "string" ? claims.azp : undefined;
    if (named !== undefined) return clients.includes(named);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    return aud.some((a) => typeof a === "string" && clients.includes(a));
  };

  const keyFor = async (i: TrustedIssuer, kid: string) => {
    let held = keys.get(i.issuer);
    const stale = !held || now() - held.at > KEEP_MS;
    const unseen = held && !held.byKid.has(kid) && now() - (missed.get(i.issuer) ?? -Infinity) > REFETCH_MS;
    if (unseen) missed.set(i.issuer, now());
    if (stale || unseen) {
      await load(i);
      held = keys.get(i.issuer);
    }
    return held?.byKid.get(kid);
  };

  return async (token) => {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const header = decode(parts[0]!), claims = decode(parts[1]!);
      if (!header || !claims) return null;
      const alg = ALGORITHMS[header.alg as string];
      if (!alg || typeof header.kid !== "string") return null;
      const i = typeof claims.iss === "string" ? trusted.get(claims.iss) : undefined;
      if (!i) return null;
      const t = now() / 1000;
      if (typeof claims.exp !== "number" || claims.exp + SKEW_S < t) return null;
      if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > t) return null;
      if (!forClient(i, claims)) return null;
      if (i.audience !== undefined) {
        const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!aud.includes(i.audience)) return null;
      }
      if (typeof claims.sub !== "string" || claims.sub === "") return null;
      const k = await keyFor(i, header.kid);
      // The key decides the algorithm: an RSA key verifies only RS256, an EC key only ES256.
      if (!k || k.kty !== alg.kty || (k.alg !== undefined && k.alg !== header.alg)) return null;
      const good = verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: k.key, ...alg.sign }, Buffer.from(parts[2]!, "base64url"));
      return good ? `${i.issuer}#${claims.sub}` : null;
    } catch {
      return null;
    }
  };
}
