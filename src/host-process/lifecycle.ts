// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * What a supervisor (a container runtime, a proxy, an orchestrator) asks of
 * the process host, and how it stops.
 *
 *   GET /healthz   200 whenever the process answers. Touches no store, so a
 *                  host still opening one, or stopping, is alive.
 *   GET /readyz    200 when the host is accepting; 503 with a short reason
 *                  otherwise. What "accepting" means is the host's to say
 *                  (http.ts for one world, worlds.ts for many).
 *
 * Both answer `{ "status": ... }` JSON, never cached. Their names are
 * reserved: the many-world host serves no world called `healthz` or
 * `readyz`, so the paths can sit at the root the way every health check
 * expects them.
 *
 * A stop has three stages. While draining, a write is answered 503
 * UNAVAILABLE (retry elsewhere or later, with the same X-Rid) and every
 * request already admitted is finished; reads are still served. Once
 * closed, every request but `/healthz` is 503.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

/** The world names the health checks take. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(["healthz", "readyz"]);

/** How long a stop waits for admitted requests before closing the stores anyway. */
export const DRAIN_MS = 3_000;

/** Whether the host is accepting, and if not, why not in a few words. */
export type Readiness = { ready: true } | { ready: false; reason: string };

/** The methods that change a world. Every other method only reads. */
const WRITES = new Set(["PUT", "DELETE", "POST", "PATCH"]);

function answer(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * Answers `/healthz` and `/readyz` and returns true; returns false for any
 * other request. `path` has its leading slashes removed.
 */
export function answerHealth(req: IncomingMessage, res: ServerResponse, path: string, readiness: () => Readiness): boolean {
  if ((req.method !== "GET" && req.method !== "HEAD") || !RESERVED_NAMES.has(path)) return false;
  if (path === "healthz") {
    answer(res, 200, { status: "alive" });
    return true;
  }
  const r = readiness();
  if (r.ready) answer(res, 200, { status: "ready" });
  else answer(res, 503, { status: "not ready", reason: r.reason });
  return true;
}

export type Stage = "serving" | "draining" | "closed";

/** Admits requests while serving, refuses writes while draining, and counts what it admitted. */
export class Admission {
  stage: Stage = "serving";
  private inflight = 0;
  private idle: Array<() => void> = [];

  /**
   * Admit a request, or answer it 503 and return false. An admitted request
   * is counted until its response closes.
   */
  admit(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.stage === "closed" || (this.stage === "draining" && WRITES.has(req.method ?? ""))) {
      // A client on a kept-alive connection learns to go elsewhere.
      res.setHeader("connection", "close");
      answer(res, 503, { code: "UNAVAILABLE", message: "this host is stopping; retry with the same X-Rid" });
      return false;
    }
    this.inflight += 1;
    res.once("close", () => {
      this.inflight -= 1;
      if (this.inflight === 0) for (const done of this.idle.splice(0)) done();
    });
    return true;
  }

  /** Stop admitting writes, and resolve when every admitted request has finished or `ms` has passed. */
  drain(ms: number): Promise<void> {
    if (this.stage === "serving") this.stage = "draining";
    if (this.inflight === 0) return Promise.resolve();
    return new Promise<void>((ok) => {
      const timer = setTimeout(ok, ms);
      this.idle.push(() => {
        clearTimeout(timer);
        ok();
      });
    });
  }

  close(): void {
    this.stage = "closed";
  }
}
