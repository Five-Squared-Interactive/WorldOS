// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Meters for the process host: one scoped to a world, one that feeds two
 * at once, and a small registry that answers `/metrics` in the Prometheus
 * text format, so an operator can see every world's counts with no
 * dependency added to the package.
 *
 * An operator who already runs OpenTelemetry passes its `Meter` instead,
 * or as well; nothing here is needed then.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { WorldOSError } from "../errors.js";
import type { WorldOS } from "../index.js";
import type { Meter, MetricAttributes } from "../types.js";
import { storeBytesUsed } from "./limits.js";

/**
 * `wos`, with each write seen on its way out: after an accepted one the
 * world's store size is recorded, and each write, accepted or refused, is
 * one JSON line when there is a log. A line names the principal as the
 * core does (a verified id, or the open world's), never a credential.
 */
export function observeWrites(
  wos: WorldOS,
  o: { world: string; dir: string; now(): number; meter?: Meter; log?: (line: string) => void },
): WorldOS {
  if (!o.meter && !o.log) return wos;
  const size = o.meter?.createHistogram("worldos.store.bytes", { unit: "By", description: "the world's store on disk, after each accepted write" });
  const line = (fields: Record<string, unknown>) => o.log?.(JSON.stringify({ time: new Date(o.now()).toISOString(), ...fields }));
  return {
    ...wos,
    async submit(op) {
      const at = { event: "write", world: o.world, principal: op.principal, op: op.op, path: op.path };
      try {
        const ack = await wos.submit(op);
        line({ level: "info", ...at, outcome: "accepted", seq: ack.seq });
        if (size) {
          try {
            size.record(storeBytesUsed(o.dir));
          } catch {
            // a directory that cannot be walked just now is not the write's failure
          }
        }
        return ack;
      } catch (error) {
        line({ level: "warn", ...at, outcome: "refused", code: error instanceof WorldOSError ? error.code : "STORE_FAILED" });
        throw error;
      }
    },
  };
}

/** `meter`, with `scope` added to every value it is given. */
export function scopedMeter(meter: Meter, scope: MetricAttributes): Meter {
  return {
    createCounter(name, options) {
      const counter = meter.createCounter(name, options);
      return { add: (value, attributes) => counter.add(value, { ...scope, ...attributes }) };
    },
    createHistogram(name, options) {
      const histogram = meter.createHistogram(name, options);
      return { record: (value, attributes) => histogram.record(value, { ...scope, ...attributes }) };
    },
  };
}

/** One meter that feeds every meter given; undefined when none is. */
export function bothMeters(...meters: Array<Meter | undefined>): Meter | undefined {
  const given = meters.filter((m): m is Meter => m !== undefined);
  if (given.length <= 1) return given[0];
  return {
    createCounter(name, options) {
      const all = given.map((m) => m.createCounter(name, options));
      return { add: (value, attributes) => all.forEach((c) => c.add(value, attributes)) };
    },
    createHistogram(name, options) {
      const all = given.map((m) => m.createHistogram(name, options));
      return { record: (value, attributes) => all.forEach((h) => h.record(value, attributes)) };
    },
  };
}

export interface MetricsRegistry extends Meter {
  /** Every series, in the Prometheus text exposition format. */
  text(): string;
}

interface Series {
  kind: "counter" | "histogram";
  help: string;
  /** Label set (serialized) → value, or → count and sum. */
  values: Map<string, { count: number; sum: number }>;
}

/** Prometheus names: letters, digits and underscores. */
const promName = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_");
const escapeLabel = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labelsOf = (attributes: MetricAttributes = {}): string => {
  const keys = Object.keys(attributes).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${promName(k)}="${escapeLabel(String(attributes[k]))}"`).join(",")}}`;
};

/** A registry that keeps a count and a sum per series, and prints them. */
export function createRegistry(): MetricsRegistry {
  const series = new Map<string, Series>();
  const seriesFor = (name: string, kind: Series["kind"], help: string): Series => {
    let s = series.get(name);
    if (!s) series.set(name, (s = { kind, help, values: new Map() }));
    return s;
  };
  const add = (s: Series, value: number, attributes?: MetricAttributes) => {
    const key = labelsOf(attributes);
    const v = s.values.get(key) ?? { count: 0, sum: 0 };
    v.count += 1;
    v.sum += value;
    s.values.set(key, v);
  };
  return {
    createCounter(name, options) {
      const s = seriesFor(name, "counter", options?.description ?? name);
      return { add: (value, attributes) => add(s, value, attributes) };
    },
    createHistogram(name, options) {
      const s = seriesFor(name, "histogram", options?.description ?? name);
      return { record: (value, attributes) => add(s, value, attributes) };
    },
    text() {
      const out: string[] = [];
      for (const [name, s] of [...series].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const base = promName(name);
        const labelled = [...s.values].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        if (s.kind === "counter") {
          out.push(`# HELP ${base}_total ${s.help}`, `# TYPE ${base}_total counter`);
          for (const [labels, v] of labelled) out.push(`${base}_total${labels} ${v.sum}`);
        } else {
          out.push(`# HELP ${base} ${s.help}`, `# TYPE ${base} summary`);
          for (const [labels, v] of labelled) out.push(`${base}_count${labels} ${v.count}`, `${base}_sum${labels} ${v.sum}`);
        }
      }
      return out.join("\n") + "\n";
    },
  };
}

/** Answers `GET /metrics` from `registry`; false when the request is anything else. */
export function answerMetrics(req: IncomingMessage, res: ServerResponse, path: string, registry: MetricsRegistry | undefined): boolean {
  if (!registry || path !== "metrics" || (req.method !== "GET" && req.method !== "HEAD")) return false;
  const body = registry.text();
  res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}
