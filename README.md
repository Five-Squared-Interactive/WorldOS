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

## Which worlds may edit a store

A world's placements description (and a planet's description) is a public
file, so any world anywhere can name it. A store therefore says which
world documents its descriptions are for, and a shell uses a visitor's
pass at the store only for one of those. Without this, a world that named
your description could have your visitors edit your world from inside
its own.

In the world's `worldos.config.json`, beside `description` or `planets`:

```json
{
  "description": "https://worlds.example/w/garden/placements.json",
  "documents": ["https://worlds.example/w/garden/index.veml"]
}
```

- Each entry is one world document's address, or an origin
  (`https://worlds.example`) for every document on it. Nothing is a
  pattern or a prefix. Name an origin only if every document on it is
  yours.
- Write an address as a browser shows it: `https`, the host in lower
  case, no port it does not need, no `..`, nothing after a `#`. An entry
  written any other way is ignored, and said so at start.
- The address is the one the world's document is finally read from: after
  any redirect, and after a page's pointer to its document.
- The same list says which worlds may use the store's plugins, where it
  has any and names their address (`plugins.address`). Give
  `plugins.documents` only to make that list different: it then stands
  alone, and an empty one shuts the plugins to every world.
- The store reads this file when it opens the world, so restart it (or,
  under `serve --worlds`, restart the host) after changing it.
- Check it: `curl -s <the store's address>/.well-known/placement-writes.json`
  (or `planet-writes.json`) shows `"documents"` with your entries under
  your description.

A world that has a description or a planet and no `documents` vouches for
no world: a shell that checks offers no editing in it, and says
`veml:placements:document-not-vouched`. The store prints one line at start
when this is so, with the line to add. Under `serve --worlds`, two worlds
that name the same description are an error: the first by folder name
keeps it, and the other is not vouched for.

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

### Who may ask a world's plugins

A world with an owner goes by the visitor's pass, not by the page that
asks: any page is answered, a verb open to `reader` with no pass, and
every other verb only to a pass that holds its scope (401 with no pass,
403 without the scope).

A world with no owner, which is what `serve ./my-world` runs until its
config names one, has no passes to go by, so it goes by the page. It
answers a program that names no origin (`curl`, a script) and a page on
this machine (`http://localhost:5173`, say); once `plugins.origins` is
given, only the origins listed there. It answers only by the address it
listens on, or a name in `plugins.hosts`. It never takes the origin
`null`, listed or not: every sandboxed frame and every local file has
that origin, so it names no page.

The WebVerse app runs a world in a frame with no origin of its own, and
that frame's requests say `Origin: null`. So a world with no owner
answers none of its plugins' requests when it is opened in the app (each
is refused, 403), and a world with an owner answers them. To use a
world's plugins from the app, give it an owner in `worldos.config.json`
and restart the store:

```json
{
  "identity": { "issuers": [{ "issuer": "https://id.example", "clients": ["my-world-client"] }] },
  "owner": "https://id.example#<the owner's subject at that issuer>"
}
```

An owner changes the rest of the world too: it is no longer the Floor, so
placing and removing things need a pass with the scope, as the plugins'
verbs do.

## Versions

Semantic versioning, with the one exception above: a break anywhere but the
plugin API is a new major version, and every break is listed in the
CHANGELOG. It depends on
`@fivesqd/veml-parse` and `@fivesqd/worldsync`, released alongside it.

## Licence

MIT. See `LICENSE`. To report a security problem, see `SECURITY.md`.
