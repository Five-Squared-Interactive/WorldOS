// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Writing a world's palette: the files under its `assets/` that the
 * palette scan reads. A model (`.glb`), its sidecar (`.glb.veml`) and its
 * picture (`.png`, `.jpg`, `.webp`), each under a plain file name with no
 * folder in it.
 *
 * A body is taken for what its bytes are, never for what its name says:
 * a glb starts with glTF's binary magic, a picture with its format's, and
 * a sidecar is a VEML 4.0 document. Each kind has its own size limit, and
 * a body past it is refused before it is read whole.
 *
 * A write lands whole or not at all: the bytes go to a temporary file
 * beside the target, which is then renamed over it.
 */
import { existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** A palette file's name: a letter or digit first, at most 64 characters before one of the palette's kinds. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(glb|glb\.veml|png|jpg|webp)$/;

type Kind = "glb" | "sidecar" | "picture";

const LIMIT: Record<Kind, number> = {
  glb: 25 * 1024 * 1024,
  sidecar: 64 * 1024,
  picture: 2 * 1024 * 1024,
};

/** A palette file name and what kind of file it is, or undefined when `name` is not one. */
export function paletteName(name: string): { name: string; kind: Kind } | undefined {
  const m = NAME.exec(name);
  if (!m) return undefined;
  const ext = m[1]!;
  return { name, kind: ext === "glb" ? "glb" : ext === "glb.veml" ? "sidecar" : "picture" };
}

/** Why a palette write was refused, as the status it answers with. */
export class PaletteRefusal extends Error {
  constructor(
    readonly status: 413 | 415,
    message: string,
  ) {
    super(message);
  }
}

/** The body, read whole, or a 413 once it passes `limit`; the rest is read and dropped so the refusal reaches a client still sending. */
export async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((ok, fail) => {
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else chunks.length = 0;
    });
    req.on("end", () => ok());
    req.on("error", fail);
  });
  if (size > limit) throw new PaletteRefusal(413, `this kind of palette file is at most ${limit} bytes`);
  return Buffer.concat(chunks);
}

const starts = (bytes: Buffer, magic: number[], at = 0) => bytes.length >= at + magic.length && magic.every((b, i) => bytes[at + i] === b);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Throws a 415 unless `bytes` are what a file of `kind` and this name is. */
async function checkBytes(kind: Kind, name: string, bytes: Buffer): Promise<void> {
  if (kind === "glb") {
    if (!starts(bytes, ascii("glTF"))) throw new PaletteRefusal(415, "a .glb is glTF binary, which starts with the bytes glTF");
    return;
  }
  if (kind === "picture") {
    const ok = name.endsWith(".png")
      ? starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      : name.endsWith(".jpg")
        ? starts(bytes, [0xff, 0xd8, 0xff])
        : starts(bytes, ascii("RIFF")) && starts(bytes, ascii("WEBP"), 8);
    if (!ok) throw new PaletteRefusal(415, `${name} is not the kind of picture its name says`);
    return;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new PaletteRefusal(415, "a sidecar is UTF-8 text");
  }
  // Loaded here: the VEML parser is needed only when a sidecar is written.
  const { readSidecar } = await import("../sidecar.js");
  if (!readSidecar(text, `assets/${name}`)) throw new PaletteRefusal(415, "a sidecar is a VEML 4.0 document");
}

/** Reads, checks and writes one palette file into `dir`'s assets/. */
export async function writePaletteFile(dir: string, target: { name: string; kind: Kind }, req: IncomingMessage): Promise<void> {
  const bytes = await readBytes(req, LIMIT[target.kind]);
  await checkBytes(target.kind, target.name, bytes);
  const assets = join(dir, "assets");
  mkdirSync(assets, { recursive: true });
  // A dot first, so a scan of assets/ never takes the temporary file for a palette file.
  const temp = join(assets, `.${target.name}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, join(assets, target.name));
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

/** Removes one palette file; false when there was none. */
export function removePaletteFile(dir: string, name: string): boolean {
  const file = join(dir, "assets", name);
  if (!existsSync(file) || !statSync(file).isFile()) return false;
  unlinkSync(file);
  return true;
}
