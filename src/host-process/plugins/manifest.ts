// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Finding plugins (`worldos-plugin-hosting.md` §2).
 *
 * A plugin is a folder `<world-dir>/plugins/<name>/` holding a
 * `plugin.json` manifest (§8's `PluginManifest`). The operator's settings
 * for it sit beside the folder, in `plugins/<name>.config.json`, so that
 * replacing the folder keeps them. A plugin that fails a check is refused
 * with the reason, and the others still load.
 *
 * A `process:python` plugin also needs its own environment, made beforehand
 * by `worldos plugins setup` (python-env.ts): without one, or with one made
 * for other requirements, it is refused here.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { PluginManifest } from "../../plugin-api/index.js";
import { environmentProblem } from "./python-env.js";
import { checkVisitorOffer, type VisitorOffer } from "./visitors.js";

export interface LoadedPlugin {
  name: string;
  /** The manifest, with what it offers visitors (`requests`, `topics`) checked. */
  manifest: PluginManifest & VisitorOffer;
  folder: string;
  /** Absolute. */
  entry: string;
  config: Record<string, unknown>;
  startTimeoutMs?: number;
  stopGraceMs?: number;
  /** Names of the host's own environment variables the operator passes on to this plugin's process. */
  env: string[];
}

export interface Discovery {
  plugins: LoadedPlugin[];
  refused: Array<{ name: string; reason: string }>;
}

const NAME = /^[a-z0-9-]+$/;
const RUNS = new Set(["process:node", "process:binary", "process:python"]);
const NOT_YET = new Set(["ts"]);
const SCOPES = new Set(["placement", "palette"]);

export function discoverPlugins(worldDir: string): Discovery {
  const root = join(worldDir, "plugins");
  const out: Discovery = { plugins: [], refused: [] };
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root).sort()) {
    const folder = join(root, name);
    if (!statSync(folder).isDirectory()) continue;
    try {
      out.plugins.push(load(root, name, folder));
    } catch (e) {
      out.refused.push({ name, reason: (e as Error).message });
    }
  }
  return out;
}

function load(root: string, name: string, folder: string): LoadedPlugin {
  if (!NAME.test(name)) throw new Error(`the folder name ${JSON.stringify(name)} is not [a-z0-9-]+`);
  const file = join(folder, "plugin.json");
  if (!existsSync(file)) throw new Error("no plugin.json");
  const m = JSON.parse(readFileSync(file, "utf8")) as Partial<PluginManifest & VisitorOffer>;
  if (m.name !== name) throw new Error(`the manifest's name ${JSON.stringify(m.name)} does not match its folder`);
  if (typeof m.version !== "string") throw new Error("the manifest has no version");
  if (typeof m.runtime !== "string") throw new Error("the manifest has no runtime");
  if (NOT_YET.has(m.runtime)) throw new Error(`runtime ${m.runtime} is not supported by this host yet`);
  if (!RUNS.has(m.runtime)) throw new Error(`runtime ${JSON.stringify(m.runtime)} is not one a plugin may declare`);
  if (!Array.isArray(m.scopes)) throw new Error("the manifest has no scopes list");
  for (const s of m.scopes) if (!SCOPES.has(s)) throw new Error(`scope ${JSON.stringify(s)} is not one a plugin may hold`);
  checkVisitorOffer(m);
  if (typeof m.entry !== "string") throw new Error("the manifest has no entry");
  const entry = resolve(folder, m.entry);
  if (!entry.startsWith(folder + sep)) throw new Error("the entry is outside the plugin's folder");
  if (!existsSync(entry)) throw new Error(`the entry ${m.entry} does not exist`);
  // A Python plugin runs in an environment made for it beforehand; the host makes none and installs nothing.
  if (m.runtime === "process:python") {
    const problem = environmentProblem(resolve(root, ".."), name, folder);
    if (problem) throw new Error(problem);
  }

  const settingsFile = join(root, `${name}.config.json`);
  const settings = existsSync(settingsFile)
    ? (JSON.parse(readFileSync(settingsFile, "utf8")) as { config?: Record<string, unknown>; startTimeoutMs?: number; stopGraceMs?: number; env?: unknown })
    : {};
  return {
    name,
    manifest: m as PluginManifest & VisitorOffer,
    folder,
    entry,
    config: settings.config ?? {},
    startTimeoutMs: settings.startTimeoutMs,
    stopGraceMs: settings.stopGraceMs,
    env: Array.isArray(settings.env) ? settings.env.filter((n): n is string => typeof n === "string" && n !== "") : [],
  };
}
