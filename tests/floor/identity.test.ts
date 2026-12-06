// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Who a writer is: a bearer token from any OIDC issuer the world trusts,
 * verified offline against that issuer's published keys. Every rule left out
 * of a verifier is a forgery, so each one has a test that a forged token
 * fails it.
 */
import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createBearerVerifier } from "../../src/host-process/identity.js";

const ISSUER = "https://id.example/";
/** The world's own client at the issuer: the one its visitors sign in through. */
const CLIENT = "planet-client";
const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

function jwk(key: KeyObject, kid: string, alg: string) {
  return { ...(key.export({ format: "jwk" }) as object), kid, alg, use: "sig" };
}

function token(o: { alg?: string; kid?: string; key?: KeyObject; claims?: Record<string, unknown>; ec?: boolean } = {}) {
  const alg = o.alg ?? (o.ec ? "ES256" : "RS256");
  const header = b64({ alg, kid: o.kid ?? (o.ec ? "e1" : "r1"), typ: "JWT" });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({ iss: ISSUER, sub: "visitor-1", iat: now, exp: now + 600, client_id: CLIENT, ...(o.claims ?? {}) });
  const input = `${header}.${payload}`;
  const key = o.key ?? (o.ec ? ec.privateKey : rsa.privateKey);
  const sig = o.ec ? sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }) : sign("sha256", Buffer.from(input), key);
  return `${input}.${sig.toString("base64url")}`;
}

/** An issuer that publishes its keys by discovery, counting the fetches. */
function issuer(keys: object[], o: { down?: boolean } = {}) {
  const fetched: string[] = [];
  const fetchJson = async (url: string) => {
    fetched.push(url);
    await new Promise((r) => setTimeout(r, 5));
    if (o.down) throw new Error("unreachable");
    if (url === `${ISSUER}.well-known/openid-configuration`) return { issuer: ISSUER, jwks_uri: `${ISSUER}keys` };
    if (url === `${ISSUER}keys`) return { keys };
    throw new Error(`no such ${url}`);
  };
  return { fetched, fetchJson };
}

const verifierFor = (keys: object[], extra: { audience?: string; clients?: string[] } = {}, o: { down?: boolean; now?: () => number } = {}) => {
  const i = issuer(keys, o);
  return { ...i, verify: createBearerVerifier({ issuers: [{ issuer: ISSUER, clients: [CLIENT], ...extra }], fetchJson: i.fetchJson, ...(o.now ? { now: o.now } : {}) }) };
};

describe("a writer's bearer token", () => {
  it("names the writer by issuer and subject, for an RS256 or an ES256 token signed by the issuer's published key", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256"), jwk(ec.publicKey, "e1", "ES256")]);
    expect(await verify(token())).toBe(`${ISSUER}#visitor-1`);
    expect(await verify(token({ ec: true }))).toBe(`${ISSUER}#visitor-1`);
  });

  it("refuses a token signed by any other key, or with its claims changed after signing", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    expect(await verify(token({ key: other.privateKey }))).toBeNull();
    const [h, , s] = token().split(".");
    expect(await verify(`${h}.${b64({ iss: ISSUER, sub: "someone-else", exp: Math.floor(Date.now() / 1000) + 600 })}.${s}`)).toBeNull();
  });

  it("refuses an issuer the world does not trust, however well signed", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    expect(await verify(token({ claims: { iss: "https://elsewhere.example/" } }))).toBeNull();
  });

  it("never reads the algorithm from the token: none and HS256 are refused, an HS256 keyed with the public key included", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    const now = Math.floor(Date.now() / 1000);
    const claims = b64({ iss: ISSUER, sub: "visitor-1", exp: now + 600 });
    expect(await verify(`${b64({ alg: "none", kid: "r1" })}.${claims}.`)).toBeNull();
    const pem = rsa.publicKey.export({ type: "spki", format: "pem" });
    const input = `${b64({ alg: "HS256", kid: "r1" })}.${claims}`;
    expect(await verify(`${input}.${createHmac("sha256", pem).update(input).digest("base64url")}`)).toBeNull();
    // A key published for one algorithm does not verify the other's.
    expect(await verify(token({ alg: "ES256", key: rsa.privateKey }))).toBeNull();
  });

  it("refuses a token past its expiry, before its start, or with none", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    const now = Math.floor(Date.now() / 1000);
    expect(await verify(token({ claims: { exp: now - 120 } }))).toBeNull();
    expect(await verify(token({ claims: { nbf: now + 120 } }))).toBeNull();
    expect(await verify(token({ claims: { exp: undefined } }))).toBeNull();
  });

  it("holds a token to the world's audience when it names one", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")], { audience: "planet" });
    expect(await verify(token({ claims: { aud: "planet" } }))).toBe(`${ISSUER}#visitor-1`);
    expect(await verify(token({ claims: { aud: ["other", "planet"] } }))).toBe(`${ISSUER}#visitor-1`);
    expect(await verify(token({ claims: { aud: "other" } }))).toBeNull();
    expect(await verify(token())).toBeNull();
  });

  it("keeps the keys it fetched, and fetches them again for a key it has not seen", async () => {
    const keys: object[] = [jwk(rsa.publicKey, "r1", "RS256")];
    const { verify, fetched } = verifierFor(keys);
    await verify(token());
    await verify(token());
    const first = fetched.length;
    expect(fetched.filter((u) => u.endsWith("keys"))).toHaveLength(1);
    // The issuer rotates in a new key.
    keys.push(jwk(ec.publicKey, "e1", "ES256"));
    expect(await verify(token({ ec: true }))).toBe(`${ISSUER}#visitor-1`);
    expect(fetched.length).toBeGreaterThan(first);
  });

  it("takes only a token issued to one of the world's own clients: its client_id, else azp, else its audience", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    // Another site's client at the same issuer: a token another planet, or the issuer's own app, was given.
    expect(await verify(token({ claims: { client_id: "another-client" } }))).toBeNull();
    // The issuer's own first-party session: no client named, an audience every account shares.
    expect(await verify(token({ claims: { client_id: undefined, aud: "authenticated" } }))).toBeNull();
    expect(await verify(token({ claims: { client_id: undefined } }))).toBeNull();
    expect(await verify(token({ claims: { client_id: undefined, azp: CLIENT } }))).toBe(`${ISSUER}#visitor-1`);
    expect(await verify(token({ claims: { client_id: undefined, aud: ["x", CLIENT] } }))).toBe(`${ISSUER}#visitor-1`);
    // A client named in client_id wins over an audience that happens to match.
    expect(await verify(token({ claims: { client_id: "another-client", aud: CLIENT } }))).toBeNull();
  });

  it("verifies nobody for an issuer the world names without its clients, even with an audience: such a token could be any site's", async () => {
    const i = issuer([jwk(rsa.publicKey, "r1", "RS256")]);
    expect(await createBearerVerifier({ issuers: [{ issuer: ISSUER }], fetchJson: i.fetchJson })(token())).toBeNull();
    expect(await createBearerVerifier({ issuers: [{ issuer: ISSUER, audience: "planet" }], fetchJson: i.fetchJson })(token({ claims: { aud: "planet", client_id: "another-client" } }))).toBeNull();
  });

  it("fetches an issuer's keys once for many tokens at once", async () => {
    const { verify, fetched } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    const all = await Promise.all(Array.from({ length: 6 }, () => verify(token())));
    expect(all.every((w) => w === `${ISSUER}#visitor-1`)).toBe(true);
    expect(fetched.filter((u) => u.endsWith("keys"))).toHaveLength(1);
    expect(fetched.filter((u) => u.endsWith("openid-configuration"))).toHaveLength(1);
  });

  it("asks an issuer it cannot reach again at most every half minute, however many tokens come", async () => {
    let t = 1_000_000;
    const { verify, fetched } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")], {}, { down: true, now: () => t });
    expect(await verify(token())).toBeNull();
    // One attempt: discovery's places, each asked once.
    const once = fetched.length;
    expect(once).toBeGreaterThan(0);
    for (let n = 0; n < 5; n++) expect(await verify(token())).toBeNull();
    await Promise.all(Array.from({ length: 5 }, () => verify(token())));
    expect(fetched).toHaveLength(once);
    t += 31_000;
    await verify(token());
    expect(fetched).toHaveLength(2 * once);
  });

  it("finds the keys of an issuer that publishes only OAuth authorization server metadata, as a pass issuer does", async () => {
    const PASSES = "https://passes.example";
    const fetched: string[] = [];
    const fetchJson = async (url: string) => {
      fetched.push(url);
      if (url === `${PASSES}/.well-known/oauth-authorization-server`) return { issuer: PASSES, jwks_uri: `${PASSES}/.well-known/jwks.json` };
      if (url === `${PASSES}/.well-known/jwks.json`) return { keys: [jwk(ec.publicKey, "e1", "ES256")] };
      throw new Error(`no such ${url}`);
    };
    const verify = createBearerVerifier({ issuers: [{ issuer: PASSES, clients: ["planet-a"] }], fetchJson });
    expect(await verify(token({ ec: true, claims: { iss: PASSES, aud: "planet-a", client_id: undefined } }))).toBe(`${PASSES}#visitor-1`);
  });

  it("takes no pass made for another planet, and no token of an issuer it does not name, whatever it carries", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")], { clients: ["planet-b"] });
    // A pass for planet A, sent to planet B.
    expect(await verify(token({ claims: { aud: "planet-a", client_id: undefined } }))).toBeNull();
    expect(await verify(token({ claims: { aud: "planet-b", client_id: undefined } }))).toBe(`${ISSUER}#visitor-1`);
    // An account token of the upstream issuer, even naming this planet's client, from an issuer the planet does not name.
    expect(await verify(token({ claims: { iss: "https://proj.supabase.example/auth/v1", client_id: "planet-b", aud: "authenticated" } }))).toBeNull();
  });

  it("answers nothing, never a principal, for what is not a token at all", async () => {
    const { verify } = verifierFor([jwk(rsa.publicKey, "r1", "RS256")]);
    for (const t of ["", "a.b", "not.a.token", "...."]) expect(await verify(t)).toBeNull();
  });
});
