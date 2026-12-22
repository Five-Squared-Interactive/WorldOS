// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A Python plugin's own environment.
 *
 * Each `process:python` plugin runs under an interpreter of its own, in a
 * virtual environment at `plugin-data/<name>/.venv`, so what one plugin
 * needs never meets what another needs or what the machine has installed.
 *
 * Making the environment and running the plugin are two different acts by
 * two different commands. `worldos plugins setup <dir>` makes it and
 * installs the plugin's `requirements.txt`, which runs code from the
 * network and is the operator's decision, made once and on purpose.
 * `worldos serve` never installs anything: a plugin whose environment is
 * missing, or was made for other requirements than the ones it has now, is
 * refused, and the refusal names the command.
 *
 * The environment records the SHA-256 of the requirements it was made for
 * (of nothing, for a plugin with none), which is how a change is noticed.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file inside an environment that says which requirements it was made for. */
const MARKER = "worldos-requirements.sha256";

/** Where a plugin's environment is kept. */
export function venvDir(worldDir: string, name: string): string {
  return join(worldDir, "plugin-data", name, ".venv");
}

/** The environment's own interpreter. */
export function venvPython(venv: string): string {
  return process.platform === "win32" ? join(venv, "Scripts", "python.exe") : join(venv, "bin", "python");
}

/** The SHA-256 of a plugin's requirements, or of nothing when it has none. */
export function requirementsHash(pluginFolder: string): string {
  const file = join(pluginFolder, "requirements.txt");
  return createHash("sha256")
    .update(existsSync(file) ? readFileSync(file) : Buffer.alloc(0))
    .digest("hex");
}

/** Why a plugin's environment cannot be used, or undefined when it can. */
export function environmentProblem(worldDir: string, name: string, pluginFolder: string): string | undefined {
  const venv = venvDir(worldDir, name);
  const fix = `run: worldos plugins setup ${worldDir}`;
  if (!existsSync(venvPython(venv))) return `it has no Python environment yet; ${fix}`;
  let made = "";
  try {
    made = readFileSync(join(venv, MARKER), "utf8").trim();
  } catch {
    return `its Python environment was not finished; ${fix}`;
  }
  if (made !== requirementsHash(pluginFolder)) return `its requirements changed since its Python environment was made; ${fix}`;
  return undefined;
}

export interface SetupResult {
  name: string;
  ok: boolean;
  /** What was done, or why not. */
  detail: string;
}

/** The Python that makes environments: the one given, or the first of `python3`, `python` and `py` (the Windows launcher) that runs. */
function basePython(given: string | undefined): string | undefined {
  for (const candidate of given ? [given] : ["python3", "python", "py"]) {
    const r = spawnSync(candidate, ["-c", "import sys, venv; sys.exit(0 if sys.version_info >= (3, 11) else 1)"], { stdio: "ignore", windowsHide: true });
    if (r.status === 0) return candidate;
  }
  return undefined;
}

/**
 * Makes the environment of every `process:python` plugin in a world
 * directory: a fresh one where there is none or the requirements changed,
 * with `requirements.txt` installed when the plugin has one. A plugin with
 * no requirements needs no network. Never called by `serve`.
 */
export function setupPythonPlugins(worldDir: string, o: { python?: string; log?: (line: string) => void } = {}): SetupResult[] {
  const log = o.log ?? (() => {});
  const root = join(worldDir, "plugins");
  const results: SetupResult[] = [];
  if (!existsSync(root)) return results;
  let python: string | undefined;
  for (const name of readdirSync(root).sort()) {
    const folder = join(root, name);
    if (!statSync(folder).isDirectory()) continue;
    let runtime: unknown;
    try {
      runtime = (JSON.parse(readFileSync(join(folder, "plugin.json"), "utf8")) as { runtime?: unknown }).runtime;
    } catch {
      continue;
    }
    if (runtime !== "process:python" || !/^[a-z0-9-]+$/.test(name)) continue;
    if (environmentProblem(worldDir, name, folder) === undefined) {
      results.push({ name, ok: true, detail: "already set up" });
      continue;
    }
    python ??= basePython(o.python);
    if (!python) {
      results.push({ name, ok: false, detail: "no Python 3.11 or later was found; install one, or name it with --python" });
      continue;
    }
    const venv = venvDir(worldDir, name);
    const requirements = join(folder, "requirements.txt");
    const wanted = existsSync(requirements);
    rmSync(venv, { recursive: true, force: true });
    mkdirSync(join(worldDir, "plugin-data", name), { recursive: true });
    log(`${name}: making its Python environment`);
    // Without pip where nothing is to be installed: quicker, and nothing in the environment that can install later.
    const made = spawnSync(python, ["-m", "venv", ...(wanted ? [] : ["--without-pip"]), venv], { encoding: "utf8", windowsHide: true });
    if (made.status !== 0) {
      results.push({ name, ok: false, detail: `python -m venv failed: ${(made.stderr || made.stdout || String(made.error ?? "")).trim().slice(-400)}` });
      continue;
    }
    if (wanted) {
      log(`${name}: installing its requirements`);
      // The file's path is the plugin's own, fixed by the folder scan; nothing from a request reaches this line.
      const installed = spawnSync(venvPython(venv), ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "-r", requirements], { encoding: "utf8", windowsHide: true });
      if (installed.status !== 0) {
        results.push({ name, ok: false, detail: `pip install failed: ${(installed.stderr || installed.stdout || String(installed.error ?? "")).trim().slice(-400)}` });
        continue;
      }
    }
    // Written last: an environment without it was not finished.
    writeFileSync(join(venv, MARKER), `${requirementsHash(folder)}\n`);
    results.push({ name, ok: true, detail: wanted ? "environment made, requirements installed" : "environment made" });
  }
  return results;
}
