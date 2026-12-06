// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A browsable page for the Floor, served at `/` when the caller is a
 * browser. The same routes serve JSON to anything else, so this is a
 * VIEW over the namespace and never a second entrance — every write it
 * makes is an ordinary `PUT` through the same ingress.
 *
 * Deliberately one file with no build step and no dependencies. The
 * shell is not this package's job (that is WebVerse); this exists so the
 * Floor can be looked at, which until now required reading a test.
 */
export function floorPage(): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>WorldOS — the Floor</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 0 auto; max-width: 46rem; padding: 2rem 1.25rem 4rem; }
  h1 { font-size: 1.3rem; margin: 0 0 .25rem; }
  .sub { opacity: .7; margin: 0 0 2rem; }
  fieldset { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 8px; padding: 1rem 1.25rem; margin: 0 0 1.5rem; }
  legend { padding: 0 .4rem; opacity: .7; font-size: .85rem; text-transform: uppercase; letter-spacing: .06em; }
  label { display: block; margin: .6rem 0 .15rem; font-size: .85rem; opacity: .75; }
  input, select { font: inherit; padding: .4rem .5rem; width: 100%; box-sizing: border-box;
    border: 1px solid color-mix(in srgb, currentColor 25%, transparent); border-radius: 6px; background: transparent; color: inherit; }
  button { font: inherit; padding: .5rem 1rem; margin-top: 1rem; border-radius: 6px; cursor: pointer;
    border: 1px solid color-mix(in srgb, currentColor 35%, transparent); background: transparent; color: inherit; }
  button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
  table { border-collapse: collapse; width: 100%; font-size: .9rem; }
  th, td { text-align: left; padding: .35rem .5rem; border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
  th { opacity: .6; font-weight: 500; }
  code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85em; }
  .empty { opacity: .55; font-style: italic; }
  .note { font-size: .82rem; opacity: .65; margin-top: .6rem; }
  #err { color: #c0392b; margin-top: .75rem; font-size: .88rem; }
</style>

<h1>WorldOS — the Floor</h1>
<p class="sub">A bare <code>.glb</code> in a directory, placeable with zero ceremony.
  <span id="stat"></span></p>

<fieldset>
  <legend>Place something</legend>
  <label for="prefab">Prefab — synthesized from each bare <code>.glb</code></label>
  <select id="prefab"></select>
  <label for="id">Placement id</label>
  <input id="id" value="table-1">
  <label for="pos">Position — x, y, z</label>
  <input id="pos" value="0, 0, 0">
  <button id="go">PUT /entities/&lt;id&gt;</button>
  <div id="err"></div>
  <p class="note">Sent as your shell session
    <code id="att"></code> — §7 gives one attachment per session, and
    <code>rid</code> dedupe is scoped by it. Open a second tab and it gets its own.</p>
</fieldset>

<fieldset>
  <legend>The world</legend>
  <div id="rows"></div>
  <p class="note">Reload after a restart: it is still here. Persisted truth, no sync required.</p>
</fieldset>

<script type="module">
// One attachment per shell SESSION, so a second tab is a second shell.
const attachment = sessionStorage.getItem("attachment")
  ?? \`tab-\${Math.random().toString(36).slice(2, 8)}\`;
sessionStorage.setItem("attachment", attachment);
document.querySelector("#att").textContent = attachment;

const json = (path) => fetch(path, { headers: { accept: "application/json" } }).then((r) => r.json());

async function refresh() {
  const [palette, snapshot] = await Promise.all([json("/palette"), json("/entities")]);

  const select = document.querySelector("#prefab");
  select.innerHTML = palette.prefabs.length
    ? palette.prefabs.map((p) => \`<option>\${p.label}</option>\`).join("")
    : \`<option value="">(drop a .glb into assets/)</option>\`;

  document.querySelector("#stat").textContent =
    \`world_seq \${snapshot.world_seq}, \${snapshot.placements.length} placement\${snapshot.placements.length === 1 ? "" : "s"}\`;

  document.querySelector("#rows").innerHTML = snapshot.placements.length
    ? \`<table><tr><th>id</th><th>prefab</th><th>position</th><th>seq</th><th>wid</th></tr>\` +
      snapshot.placements.map((p) => \`<tr>
        <td class="mono">\${p.id}</td><td class="mono">\${p.prefab_ref}</td>
        <td class="mono">\${JSON.stringify(p.transform?.position ?? [])}</td>
        <td class="mono">\${p.seq}</td><td class="mono">\${p.wid}</td></tr>\`).join("") + \`</table>\`
    : \`<p class="empty">Nothing placed yet.</p>\`;
}

document.querySelector("#go").addEventListener("click", async () => {
  const err = document.querySelector("#err");
  err.textContent = "";
  const id = document.querySelector("#id").value.trim();
  const position = document.querySelector("#pos").value.split(",").map((n) => Number(n.trim()));
  const response = await fetch(\`/entities/\${encodeURIComponent(id)}\`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-attachment": attachment },
    body: JSON.stringify({
      prefab_ref: document.querySelector("#prefab").value,
      transform: { position },
    }),
  });
  const body = await response.json();
  // The error CODE is shown, not just the status: 404 covers both "no
  // such placement" and "no backend behind this prefix", and those are
  // different bugs.
  if (!response.ok) err.textContent = \`\${body.code} — \${body.message}\`;
  await refresh();
});

refresh();
</script>
`;
}
