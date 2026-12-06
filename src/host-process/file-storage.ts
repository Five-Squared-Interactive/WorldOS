// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A filesystem as a `KeyValueStorage` — the process host's binding.
 *
 * It lives HERE and not in the store because a store that imports
 * `node:fs` cannot be loaded by a browser, which made the worker host
 * unusable in the only place it exists to run. The durability is still
 * the store format's promise: temp file, fsync, rename, so a kill lands
 * before or after a commit and never inside one.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KeyValueStorage } from "../store/json-store.js";

/**
 * A filesystem as a `KeyValueStorage`, keeping the durability the process
 * host has always had: temp file, fsync, rename. A kill lands before or
 * after a commit and never inside one — the honest equivalent of the WAL
 * the SQLite binding gets free.
 *
 * This lives here rather than in host-process because the DURABILITY
 * belongs to the store's format, not to the platform. A second storage
 * that forgot the fsync would be a store with two reliability stories.
 */
export function fileStorage(dir: string): KeyValueStorage {
  return {
    async read(name) {
      const path = join(dir, name);
      if (!existsSync(path)) return undefined;
      const raw = readFileSync(path, "utf8");
      return raw.trim() === "" ? undefined : raw;
    },
    async write(name, body) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, body, "utf8");
      const fd = openSync(tmp, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    },
  };
}

