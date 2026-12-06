// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Sidecars enrich the scanned palette (§3.4). `X.glb.veml` beside
 * `X.glb` gives the entry its label (`metadata/title`), its picture
 * (`metadata/preview@src`, relative to the sidecar) and its bindings
 * (every `<binding>` under `environment`). A sidecar that does not parse
 * enriches nothing and throws nothing (Principle 7); a sidecar whose glb
 * is absent contributes nothing.
 */
import { describe, expect, it } from "vitest";
import { synthesizePalette } from "../../src/palette.js";

const NS = "http://www.fivesqd.com/schemas/veml/4.0";

/** A directory held in memory: names under `assets/` and their text. */
function files(entries: Record<string, string>) {
  return {
    async list(prefix: string) {
      return Object.keys(entries).filter((k) => k.startsWith(`${prefix}/`)).map((k) => k.slice(prefix.length + 1));
    },
    async read(path: string) {
      return entries[path];
    },
  };
}

const sidecar = (body: string, meta = "<title>Door</title><preview src=\"door.png\"/>") =>
  `<veml xmlns="${NS}" version="4.0"><metadata>${meta}<profile>worldos-sidecar</profile></metadata><environment>${body}</environment></veml>`;

describe("a sidecar enriches its glb", () => {
  it("gives the label from metadata/title and the thumbnail resolved beside the sidecar", async () => {
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": sidecar("<entity tag=\"door\"/>") }));
    expect(prefabs).toHaveLength(1);
    expect(prefabs[0]).toMatchObject({ ref: "assets/door.glb", asset: "assets/door.glb", label: "Door", thumbnail: "assets/door.png" });
  });

  it("resolves a thumbnail in a folder beside the sidecar under assets/", async () => {
    const { prefabs } = await synthesizePalette(
      files({ "assets/door.glb": "", "assets/door.glb.veml": sidecar("<entity/>", "<title>Door</title><preview src=\"thumbs/door.webp\"/>") }),
    );
    expect(prefabs[0]!.thumbnail).toBe("assets/thumbs/door.webp");
  });

  it("reads every binding under environment, with loop as a boolean and unknown attributes kept as text", async () => {
    const body =
      '<entity tag="door"><binding on="click" animate="toggle" clip="Open" loop="false"/>' +
      '<binding on="place" action="door-placed" node="hinge" colour="red"/>' +
      '<binding on="touch" animate="play" clip="Wave" loop="true"/></entity>';
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": sidecar(body) }));
    expect(prefabs[0]!.bindings).toEqual([
      { on: "click", animate: "toggle", clip: "Open", loop: false },
      { on: "place", action: "door-placed", node: "hinge", colour: "red" },
      { on: "touch", animate: "play", clip: "Wave", loop: true },
    ]);
  });

  it("finds a binding nested deeper under the root entity", async () => {
    const body = '<entity tag="door"><entity tag="leaf"><binding on="click" animate="play" clip="Open"/></entity></entity>';
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": sidecar(body) }));
    expect(prefabs[0]!.bindings).toEqual([{ on: "click", animate: "play", clip: "Open" }]);
  });

  it("reads the client-hints profile's shape: a prefixed binding directly in environment", async () => {
    const text = `<veml xmlns="${NS}" xmlns:hints="http://www.fivesqd.com/schemas/veml/4.0/profiles/client-hints" version="4.0"><metadata><title>Door</title><preview src="door.png"/><profile>client-hints</profile></metadata><environment><hints:binding on="click" animate="toggle" clip="Open"/></environment></veml>`;
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": text }));
    expect(prefabs[0]).toMatchObject({ label: "Door", thumbnail: "assets/door.png", bindings: [{ on: "click", animate: "toggle", clip: "Open" }] });
  });

  it("reads a prefixed binding inside the root entity, with an XML declaration first", async () => {
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<veml xmlns="${NS}" xmlns:sidecar="http://www.fivesqd.com/schemas/veml/4.0/profiles/worldos-sidecar" version="4.0">
  <metadata>
    <title>Door</title>
    <preview src="door.png"/>
    <profile>worldos-sidecar</profile>
  </metadata>
  <environment>
    <entity tag="door">
      <sidecar:binding on="click" animate="toggle" clip="Open" loop="false"/>
    </entity>
  </environment>
</veml>`;
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": text }));
    expect(prefabs[0]).toMatchObject({ label: "Door", thumbnail: "assets/door.png", bindings: [{ on: "click", animate: "toggle", clip: "Open", loop: false }] });
  });

  it("keeps the stem as the label when the sidecar has no title", async () => {
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": sidecar("<entity/>", "") }));
    expect(prefabs[0]).toMatchObject({ label: "door", bindings: [] });
    expect(prefabs[0]!.thumbnail).toBeUndefined();
  });
});

describe("a sidecar that cannot be read enriches nothing", () => {
  it.each([
    ["malformed XML", "<veml><metadata><title>Door</title>"],
    ["not VEML", "<html><title>Door</title></html>"],
    ["empty", ""],
    ["binary noise", "\u0000\u0001glTF\u0002"],
  ])("%s: the bare synthesized entry stays, and nothing throws", async (_name, text) => {
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb": "", "assets/door.glb.veml": text }));
    expect(prefabs).toEqual([{ ref: "assets/door.glb", asset: "assets/door.glb", label: "door", defaults: {}, bindings: [] }]);
  });

  it("a host that cannot read files still lists bare entries", async () => {
    const { prefabs } = await synthesizePalette({ list: async () => ["door.glb", "door.glb.veml"] });
    expect(prefabs).toEqual([{ ref: "assets/door.glb", asset: "assets/door.glb", label: "door", defaults: {}, bindings: [] }]);
  });

  it("a sidecar whose glb is absent contributes no entry", async () => {
    const { prefabs } = await synthesizePalette(files({ "assets/door.glb.veml": sidecar("<entity/>"), "assets/bench.glb": "" }));
    expect(prefabs.map((p) => p.ref)).toEqual(["assets/bench.glb"]);
  });

  it("a sidecar binds by the whole filename: crate.veml does not enrich crate.glb", async () => {
    const { prefabs } = await synthesizePalette(files({ "assets/crate.glb": "", "assets/crate.veml": sidecar("<entity/>", "<title>Crate</title>") }));
    expect(prefabs[0]!.label).toBe("crate");
  });
});
