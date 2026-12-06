# WorldOS

The authority for a world's live state. WorldOS keeps what is placed in a
world, who may change it, and in what order changes happened, and serves
that over plain HTTP and JSON. Shells (a browser client, a script, an agent)
read the world and write to it; WorldOS decides every write the same way,
whoever sends it.

It holds descriptions, not assets. A placement names a model by URL; the
model's bytes are served by whatever already serves them.

This is a redesign. An earlier generation of WorldOS (embedded MQTT,
process-isolated plugins, separate CLI, server and admin tools) is retired
and not compatible with this one.

## Run it

```
npx @fivesqd/worldos serve ./my-world           # one world, its directory over HTTP
npx @fivesqd/worldos serve --worlds ./worlds    # every world under ./worlds, at /<id>/...
```

It prints the address it listens on (`--port`, default 8792; `--host`,
default 127.0.0.1) and stays up until stopped. `--store json|sqlite` picks
the store (default `sqlite`, which needs a Node release that includes
`node:sqlite`; `json` needs nothing more). Every option, including
per-world limits on store size, write rate and plugin count, is listed at
the top of `bin/worldos.mjs`.

- `GET /healthz` answers 200 while the process runs; `GET /readyz` answers
  200 once it accepts writes, and 503 with a reason otherwise.
- SIGTERM or SIGINT stops it gracefully: new writes are refused with 503,
  requests already admitted finish, plugins stop, each store is
  checkpointed and closed, and it exits 0.

## The namespace

Each world is a small set of paths. Everything goes through one pipeline
(authorize, persist, publish), so there is no second way in.

- `GET entities` is the world's snapshot: every placement, the sequence
  number it is at, and its floors.
- `PUT entities/<id>` and `DELETE entities/<id>` change one placement.
  `If-Match` carries a precondition; `X-Rid` makes a retried write
  idempotent; `X-Attachment` names the shell session.
- `GET palette` lists what may be placed: the world's own items, then any
  shared library's.
- `GET acl/self` says what the caller may do; `acl` and `acl/<principal>`
  read and set grants, for the world's owner.

Errors are a closed set of codes, each with one HTTP status: for example
`FORBIDDEN` is 403, `CONFLICT` (a failed precondition) is 412,
`LEASE_HELD` is 423, `RATE_LIMITED` is 429 with `Retry-After`, and
`QUOTA_EXCEEDED` is 507.

With no identity configured a world is the Floor: anyone who can reach it
may read it and place things in it. A world that names an identity issuer
verifies each writer's token offline, against that issuer's published
keys; any OpenID Connect issuer is verified the same way, and none is
special.

## Use it as a library

```js
import { createWorldOS } from "@fivesqd/worldos";
import { createProcessHost } from "@fivesqd/worldos/host-process";
```

- `@fivesqd/worldos`: the core. `createWorldOS(host)` takes a host (a
  clock, a store, a publisher of change events, an id source) and returns
  `submit`, `snapshot`, `palette` and the grant calls.
- `@fivesqd/worldos/host-process`: the Node host, with JSON and SQLite
  stores and the HTTP namespace.
- `@fivesqd/worldos/host-worker`: a host that runs in a Web Worker.
- `@fivesqd/worldos/plugins`: the plugin host, which runs a world's plugins
  as separate processes over a local bus.
- `@fivesqd/worldos/resolve`: resolves placements against their prefabs.

## Plugins

A plugin is handed a `PluginContext`: a logger, its configuration, a clock,
a bus to talk to other plugins, and the world (snapshot, put, delete). A
TypeScript plugin gets all of it from the context; a plugin in another
language speaks the bus convention in `src/plugin-api/BUS.md`. The plugin
API is being made a versioned contract; until it is, a minor release may
change it, and the CHANGELOG says how.

## Versions

Semantic versioning, with the one exception above: a break anywhere but the
plugin API is a new major version, and every break is listed in the
CHANGELOG. It depends on
`@fivesqd/veml-parse` and `@fivesqd/worldsync`, released alongside it.

## Licence

MIT. See `LICENSE`. To report a security problem, see `SECURITY.md`.
