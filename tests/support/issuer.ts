// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT
/**
 * A pass issuer on loopback for the tests: OIDC discovery, one RSA key,
 * and tokens signed with it for any subject and client. What the block
 * edit tests built inline, shared so owner writes can use the same one.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");

export interface TestIssuer {
  url: string;
  /** A token for `sub`, issued to `client` (default "world-client"), from this issuer. */
  token(sub: string, client?: string): string;
  close(): Promise<void>;
}

export async function startIssuer(): Promise<TestIssuer> {
  const server: Server = createServer((req, res) => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    if (req.url === "/.well-known/openid-configuration") res.end(JSON.stringify({ issuer: url, jwks_uri: `${url}keys` }));
    else if (req.url === "/keys") res.end(JSON.stringify({ keys: [{ ...(rsa.publicKey.export({ format: "jwk" }) as object), kid: "k", alg: "RS256" }] }));
    else res.writeHead(404).end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  return {
    url,
    token(sub, client = "world-client") {
      const input = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: url, sub, exp: Math.floor(Date.now() / 1000) + 600, client_id: client })}`;
      return `${input}.${sign("sha256", Buffer.from(input), rsa.privateKey).toString("base64url")}`;
    },
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
