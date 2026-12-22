// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The files a plugin publishes for a world's visitors.
 *
 * The host decides everything about where a file lands: the folder is the
 * plugin's own, `assets/plugins/<name>/`, taken from the credential the
 * plugin is on the bus with, and the file's name is the SHA-256 of its
 * bytes with the extension of its type. Nothing the plugin says is used
 * as a path. So a published file never changes, the same bytes published
 * twice are one file, and one plugin cannot write over another's or over
 * anything else in the world's directory.
 *
 * The palette scan lists only the files directly in `assets/`, so a file
 * here is never a palette item, whatever its type.
 *
 * A file is taken for what its bytes are: a picture or a model by its
 * format's first bytes, text by being UTF-8. HTML, SVG and script are not
 * types at all, and the reads answer with `nosniff`, so a browser never
 * runs a published file as a page on the world's origin.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refuse, type PublishedFile } from "./visitors.js";

/** The largest file a plugin publishes. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** What one plugin's published files may take together, unless the world's settings say otherwise. */
export const DEFAULT_PLUGIN_FILE_BYTES = 256 * 1024 * 1024;

/** The types a plugin may publish, each with the content type it is served as. */
export const PUBLISHED_TYPES: Readonly<Record<string, string>> = {
  json: "application/json",
  csv: "text/csv; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  glb: "model/gltf-binary",
};

/** A published file's own name: 64 hex digits and one of the types. */
export const PUBLISHED_FILE = /^[0-9a-f]{64}\.(json|csv|txt|png|jpg|webp|glb)$/;

const starts = (bytes: Uint8Array, magic: number[], at = 0) => bytes.length >= at + magic.length && magic.every((b, i) => bytes[at + i] === b);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Throws unless `bytes` are what a file of `type` is. */
function checkBytes(type: string, bytes: Uint8Array): void {
  const wrong = (what: string) => refuse("INVALID_RECORD", `these bytes are not ${what}`);
  switch (type) {
    case "png":
      if (!starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) throw wrong("a PNG picture");
      return;
    case "jpg":
      if (!starts(bytes, [0xff, 0xd8, 0xff])) throw wrong("a JPEG picture");
      return;
    case "webp":
      if (!(starts(bytes, ascii("RIFF")) && starts(bytes, ascii("WEBP"), 8))) throw wrong("a WebP picture");
      return;
    case "glb":
      if (!starts(bytes, ascii("glTF"))) throw wrong("binary glTF");
      return;
    default: {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw wrong("UTF-8 text");
      }
      if (type === "json") {
        try {
          JSON.parse(text);
        } catch {
          throw wrong("JSON");
        }
      }
    }
  }
}

/** Bytes the files in `folder` take together. */
function bytesIn(folder: string): number {
  let total = 0;
  for (const e of readdirSync(folder, { withFileTypes: true })) if (e.isFile()) total += statSync(join(folder, e.name)).size;
  return total;
}

/**
 * Publishes one file for `plugin` in the world at `dir`. `plugin` is the
 * name the host knows the caller by, never one the caller gave. Throws a
 * coded refusal (`INVALID_RECORD`, `QUOTA_EXCEEDED`) and writes nothing.
 */
export function publishFile(dir: string, plugin: string, request: unknown, maxTotalBytes: number = DEFAULT_PLUGIN_FILE_BYTES): PublishedFile {
  const r = (request ?? {}) as { type?: unknown; bytes?: unknown };
  const type = typeof r.type === "string" && Object.hasOwn(PUBLISHED_TYPES, r.type) ? r.type : undefined;
  if (!type) throw refuse("INVALID_RECORD", `a published file's type is one of ${Object.keys(PUBLISHED_TYPES).join(", ")}`);
  if (!(r.bytes instanceof Uint8Array)) throw refuse("INVALID_RECORD", "a published file's bytes are a byte array");
  const bytes = r.bytes;
  if (bytes.length > MAX_FILE_BYTES) throw refuse("INVALID_RECORD", `a published file is at most ${MAX_FILE_BYTES} bytes`);
  checkBytes(type, bytes);

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = `${sha256}.${type}`;
  const folder = join(dir, "assets", "plugins", plugin);
  const published: PublishedFile = { ref: `assets/plugins/${plugin}/${file}`, sha256, size: bytes.length };
  const target = join(folder, file);
  // Already there: the same bytes are the same file, and take no more room.
  if (existsSync(target)) return published;

  mkdirSync(folder, { recursive: true });
  const used = bytesIn(folder);
  if (used + bytes.length > maxTotalBytes) {
    throw Object.assign(refuse("QUOTA_EXCEEDED", `this plugin's published files are full (${used} of ${maxTotalBytes} bytes)`), { detail: { limit: maxTotalBytes, used } });
  }
  // Whole or not at all: a reader never sees half a file under a name that promises its hash.
  const temp = join(folder, `.${file}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, target);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
  return published;
}
