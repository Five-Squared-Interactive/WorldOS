// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Backend routing: path -> backend + scope class (§2.1).
 *
 * The list is exhaustive on purpose: every operation passes here, so a
 * path missing from it is unreachable. The Floor routes the one prefix it
 * needs and refuses the rest loudly — an unrouted path is a shell bug,
 * not a silent no-op.
 */
import { unsupportedPath } from "../errors.js";

export interface Route {
  backend: "placements";
  scope: "placement";
  /** The id within the backend, already split from the prefix. */
  id: string;
}

/**
 * A block in a planet's region: `area/<region>/node/<x>_<y>_<z>`, the
 * block's position in whole blocks of that region's world. Its
 * backend is the plugin that answers for the planet's regions on the bus,
 * not the placements store, so it is routed by the ingress and never reaches
 * `route`. Null for any other path.
 */
export function blockRoute(path: string): { area: string; pos: { x: number; y: number; z: number } } | null {
  const m = /^area\/([a-z0-9-]+)\/node\/(-?\d+)_(-?\d+)_(-?\d+)$/.exec(path);
  return m ? { area: m[1]!, pos: { x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) } } : null;
}

/** An area's wake route, `area/<region>/wake`: the node route's shape with `wake` in place of the node. Null for any other path. */
export function wakeRoute(path: string): { area: string } | null {
  const m = /^area\/([a-z0-9-]+)\/wake$/.exec(path);
  return m ? { area: m[1]! } : null;
}

export function route(path: string): Route {
  const entities = /^entities\/(.*)$/.exec(path);
  if (entities) return { backend: "placements", scope: "placement", id: entities[1]! };
  throw unsupportedPath(path);
}
