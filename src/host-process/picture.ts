// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A world's own picture: the view its owner took from inside it, kept in
 * the world's directory as `picture.<kind>`. A new picture replaces the
 * last, whatever its kind. A body is a PNG, JPEG or WebP picture by its
 * own bytes, at most 2 MB, and is written whole or not at all.
 */
import { existsSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PaletteRefusal, readBytes } from "./palette-write.js";

const LIMIT = 2 * 1024 * 1024;

const KINDS = [
  { ext: "png", type: "image/png", magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { ext: "jpg", type: "image/jpeg", magic: [0xff, 0xd8, 0xff] },
  { ext: "webp", type: "image/webp", magic: [0x52, 0x49, 0x46, 0x46] },
] as const;

/** What kind of picture these bytes are, or undefined. */
function kindOf(bytes: Buffer): (typeof KINDS)[number] | undefined {
  const starts = (magic: readonly number[], at = 0) => bytes.length >= at + magic.length && magic.every((b, i) => bytes[at + i] === b);
  return KINDS.find((k) => starts(k.magic) && (k.ext !== "webp" || starts([0x57, 0x45, 0x42, 0x50], 8)));
}

/** The world's picture file now, and its type, or undefined before there is one. */
export function worldPicture(dir: string): { file: string; type: string } | undefined {
  for (const k of KINDS) {
    const file = join(dir, `picture.${k.ext}`);
    if (existsSync(file)) return { file, type: k.type };
  }
  return undefined;
}

/** Reads, checks and writes the world's picture into `dir`, removing one of another kind; answers its type. */
export async function writeWorldPicture(dir: string, req: IncomingMessage): Promise<string> {
  const bytes = await readBytes(req, LIMIT);
  const kind = kindOf(bytes);
  if (!kind) throw new PaletteRefusal(415, "a world's picture is a PNG, JPEG or WebP image");
  const target = join(dir, `picture.${kind.ext}`);
  // A dot first, so nothing that lists the directory takes the temporary file for the picture.
  const temp = join(dir, `.picture.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, target);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
  for (const other of readdirSync(dir)) {
    if (/^picture\.(png|jpg|webp)$/.test(other) && other !== `picture.${kind.ext}`) unlinkSync(join(dir, other));
  }
  return kind.type;
}
