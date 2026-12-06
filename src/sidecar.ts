// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The sidecar profile (§3.4): what `X.glb.veml` adds to the palette entry
 * for `X.glb`. `metadata/title` is the label, `metadata/preview@src` the
 * thumbnail, and every `<binding>` under `environment` a binding.
 *
 * Tolerant throughout (Principle 7): a sidecar that does not parse as VEML
 * 4.0 enriches nothing, and a field it lacks is left to the synthesized
 * entry. A `<binding>` is unknown content to core VEML, so the parser
 * keeps it as an opaque node, which is where this reads it from.
 */
import { parseVeml, type EntityNode, type OpaqueNode } from "@fivesqd/veml-parse";
import type { PrefabBinding } from "./types.js";

/** The largest sidecar read; one past it is not a sidecar this store wrote. */
export const MAX_SIDECAR_BYTES = 64 * 1024;

export interface SidecarFields {
  label?: string;
  thumbnail?: string;
  bindings: PrefabBinding[];
}

/**
 * Reads one sidecar's text. `path` is the sidecar's own path from the
 * world's root (`assets/door.glb.veml`): a relative preview resolves
 * against it, as a link in any document does. Undefined when the text is
 * not a VEML 4.0 document.
 */
export function readSidecar(text: string, path: string): SidecarFields | undefined {
  if (text.length > MAX_SIDECAR_BYTES) return undefined;
  const parsed = parseVeml(text);
  if (!parsed.ok || !parsed.document) return undefined;
  const { metadata, environment } = parsed.document;
  const label = metadata.title?.trim();
  const thumbnail = metadata.preview ? resolveBeside(metadata.preview, path) : undefined;
  const bindings: PrefabBinding[] = [];
  const fromOpaque = (node: OpaqueNode): void => {
    if (node.tag === "binding") {
      const b = bindingOf(node.attributes);
      if (b) bindings.push(b);
    }
    node.children.forEach(fromOpaque);
  };
  const fromEntity = (entity: EntityNode): void => {
    entity.unknown.forEach(fromOpaque);
    entity.children.forEach(fromEntity);
    if (entity.kind === "lod") for (const level of entity.levels) level.children.forEach(fromEntity);
  };
  environment.entities.forEach(fromEntity);
  environment.unknown.forEach(fromOpaque);
  return { ...(label ? { label } : {}), ...(thumbnail ? { thumbnail } : {}), bindings };
}

/**
 * A binding's attributes as data. `loop` is a boolean when it says
 * "true" or "false"; every other attribute stays text. A binding with no
 * `on` says when nothing happens, so it is dropped.
 */
function bindingOf(attributes: Record<string, string>): PrefabBinding | undefined {
  const on = attributes.on;
  if (!on) return undefined;
  const out: PrefabBinding = { on };
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "on" || name === "xmlns" || name.startsWith("xmlns:")) continue;
    out[name] = name === "loop" && (value === "true" || value === "false") ? value === "true" : value;
  }
  return out;
}

/**
 * A preview's src as the palette names files: a relative one becomes a
 * path from the world's root (`door.png` beside `assets/door.glb.veml` is
 * `assets/door.png`); an absolute http(s) URL is kept; anything else is
 * no picture.
 */
function resolveBeside(src: string, path: string): string | undefined {
  try {
    const base = new URL(path, "file:///");
    const url = new URL(src, base);
    if (url.protocol === "file:") return decodeURIComponent(url.pathname.slice(1)) || undefined;
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    // Not a URL at all: no picture.
  }
  return undefined;
}
