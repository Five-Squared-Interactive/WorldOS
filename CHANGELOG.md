# Changelog

## Unreleased

- Sends: a `POST <world>/plugins/<name>/<verb>` that carries
  `Prefer: return=minimal` is a send, for steering many times a second. The
  host decides it as it decides a request, answers `204` as soon as it has
  read it, and calls the verb's handler without waiting for it. Only a verb
  whose manifest says `"send": true` takes one. Sends have their own rates,
  by the second and apart from the requests': `plugins.sendsPerAskerPerSecond`
  (30) and `plugins.sendsPerSecond` (300) in `worldos.config.json`, where 0
  takes none; a send's body is at most 4 KiB.
- Telling visitors: a topic's notices in the changes room are now told up to
  thirty times a second, where they were told ten times.

## 3.1.0

Plugins can now serve a world's visitors: answer their requests over HTTP,
tell them things as they happen, and publish files for them. Plugins can
also be written in Python. Nothing in 3.0.0 is removed.

Action needed if your world has a placements `description` or `planets`:
add `documents` to its `worldos.config.json`, listing the world documents
the store is for (see the README, "Which worlds may edit a store"). A store
without it now says it vouches for no world, and a shell that checks offers
no editing in it. The store prints the line to add when it starts.

- Requests from visitors: `POST <world>/plugins/<name>/<verb>` asks a
  plugin a verb its manifest declares under `requests`, each with who may
  ask (`reader`, `placement`, `palette` or `owner`). The host checks the
  asker, the size, the rates and the requests in flight before the plugin
  hears anything, and hands the plugin the principal it verified itself.
- Who may ask: a world with an owner goes by the visitor's pass. A world
  with no owner answers programs and pages on the same machine, or the
  origins in `plugins.origins`, by its own address or a name in
  `plugins.hosts`, and never the origin `null`.
- Telling visitors: a plugin may tell visitors on the topics its manifest
  lists; the latest of each is at `GET <world>/plugins/<name>/topics/<topic>`,
  and a world with a changes room has its visitors told there too.
- Published files: a plugin may publish a file (`json`, `csv`, `txt`,
  `png`, `jpg`, `webp` or `glb`). It is kept under the hash of its bytes,
  never changes, and is served with the world's assets.
- Bytes on the bus: a message may carry bytes, as `{ "$bytes": "<base64>" }`,
  up to 12 MiB a message.
- Python plugins: `runtime: "process:python"` runs a plugin under its own
  virtual environment. `worldos plugins setup <dir>` makes it and installs
  the plugin's `requirements.txt`; `worldos serve` never installs anything
  and refuses a plugin whose environment is missing or out of date. Needs
  Python 3.11 or later; on Windows the `py` launcher is found too.
- Examples: `examples/plugins/py-sample` (Python) and
  `examples/plugins/job-runner` (long work answered with `202` and reported
  as it goes) ship in the package.
- Which worlds may edit a store: `documents` in `worldos.config.json`, and
  `plugins.documents` for the plugins when they need a different list. The
  vouching file (`/.well-known/placement-writes.json`) lists each
  description's documents and plugins. An entry that is not an address
  written in full (including one with a `#`) is ignored and said so at
  start. Under `serve --worlds`,
  two worlds that name the same description are an error, and the second
  is not vouched for.
- A host in front of many worlds can name, with the reader credential, the
  writer it vouches for; that writer is still held to the world's grants.

Plugin API changes (allowed in a minor release until the plugin API is a
versioned contract): `PluginVisitorContext` (`requests`, `visitors`,
`files`) is handed beside `PluginContext` by a host that serves visitors;
the manifest gains `requests` and `topics`; the bus carries bytes and
refuses a message over 12 MiB.

## 3.0.0

The first public release of the redesign. Not compatible with the earlier
generation of WorldOS, whose CLI, server and admin tools are retired. It is
numbered 3 so that no version number of the earlier generation is reused.

- The core: one pipeline (authorize, persist, publish) for every write,
  grants per principal, and a snapshot with tombstones and floors.
- `worldos serve`: one world or many (`--worlds`), JSON or SQLite stores,
  per-world limits, `/healthz` and `/readyz`, and a graceful stop.
- Identity: writers' tokens verified offline against any OpenID Connect
  issuer the world names.
- The plugin host: plugins in separate processes over a local bus, handed a
  `PluginContext`. The plugin API is not yet a versioned contract; see the
  README.
