// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Palette synthesis (§3.3, walkthrough step 4).
 *
 * "The author drops `cafe-table.glb` into `assets/` — no sidecar, no
 * ceremony; nothing observes the drop, and nothing needs to." The palette
 * is a SCAN, not a registry, and that is what makes the zero-ceremony
 * claim true rather than aspirational: there is no state to get out of
 * sync with the directory, because there is no state.
 *
 * A sidecar (`X.glb.veml`, §3.4) beside a glb enriches its entry with a
 * label, a thumbnail and bindings. It binds by the whole filename, and one
 * whose glb is absent contributes nothing.
 */
import { readSidecar } from "./sidecar.js";
import type { PaletteFiles, PaletteManifest, PrefabDoc } from "./types.js";

const GLB = /\.glb$/i;

export async function synthesizePalette(files: PaletteFiles): Promise<PaletteManifest> {
  const entries = await files.list("assets");
  const present = new Set(entries);
  const prefabs: PrefabDoc[] = await Promise.all(
    entries
      .filter((name) => GLB.test(name))
      .sort()
      .map(async (name) => {
        const stem = name.replace(GLB, "");
        // §3.3's synthesized prefab: `{ ref, asset: ref, label: stem(X),
        // defaults: {}, bindings: [] }`. Defaults EMPTY rather than absent,
        // because the merge's first layer is defaults and an absent layer
        // would make that step conditional for no reason.
        const synthesized: PrefabDoc = {
          ref: `assets/${name}`,
          asset: `assets/${name}`,
          label: stem,
          defaults: {},
          bindings: [],
        };
        const sidecarName = `${name}.veml`;
        if (!files.read || !present.has(sidecarName)) return synthesized;
        let text: string | undefined;
        try {
          text = await files.read(`assets/${sidecarName}`);
        } catch {
          text = undefined;
        }
        const sidecar = text === undefined ? undefined : readSidecar(text, `assets/${sidecarName}`);
        if (!sidecar) return synthesized;
        return {
          ...synthesized,
          ...(sidecar.label ? { label: sidecar.label } : {}),
          ...(sidecar.thumbnail ? { thumbnail: sidecar.thumbnail } : {}),
          bindings: sidecar.bindings,
        };
      }),
  );
  return { prefabs };
}
