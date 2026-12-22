# The plugin bus: wire convention

**Tier 1.** What a plugin in any language does on WorldOS's plugin bus in the
process host. A TypeScript plugin gets all of this from `ctx.bus` and
`ctx.world` and never sees it; a `process:binary` plugin implements it
itself.

The bus is MQTT 3.1.1, plugin IPC only. It never carries WorldSync traffic.

## Starting

The host starts the plugin and writes one line of JSON to its stdin:

```json
{ "name": "echo", "entry": "/abs/path", "config": {}, "bus": { "url": "mqtt://127.0.0.1:41883", "username": "plugin:echo", "password": "…" }, "launch": "…" }
```

- Keep reading stdin after the first line. **When stdin closes, exit**: the
  host has stopped or died.
- Connect with client id equal to `username`, that username and password,
  clean session, and no will. One connection at a time.
- Subscribe to your inbox `wos/reply/<me>/+` and your stop topic
  `wos/host/stop/<name>` **before anything else**, and wait for the SUBACK.
  `<me>` is your username with `:` replaced by `-`.
- When ready, publish `{ "body": null }` to `wos/host/ready/<name>`. Publish it
  only after every subscription you rely on is acknowledged.
- Do not wait for another plugin during start. To use a peer, subscribe to
  `wos/host/ready/+` and act when it announces itself.

A `process:node` plugin's entry module exports
`start(ctx: PluginContext): void | Promise<void>`, and may export
`stop(): void | Promise<void>`. The host's runner does the rest of this list.
This host serves the world to visitors, so the `ctx` it hands over is also a
`PluginVisitorContext` (`ctx.requests`, `ctx.visitors`, `ctx.files`, `ctx.data`): a plugin
that uses them types its `start` as `PluginContext & PluginVisitorContext`.

A `process:python` plugin's entry module defines `start(ctx)`, and may define
`stop()`. Its `ctx` has the members a Node plugin's has, under the same names:
`log`, `config`, `bus`, `world`, `requests`, `visitors`, `files` and `data`. A
handler is a plain function, and each call runs on a thread of its own, so one
that waits on a long computation does not hold up the next. The host runs the
entry with the interpreter of the plugin's own environment, which
`worldos plugins setup` makes from the plugin's `requirements.txt`; the host
itself never installs a package, and refuses a plugin whose environment is
missing or older than its requirements. The interpreter is started so that it
imports from that environment alone: nothing from `PYTHONPATH`, the user's own
packages or the working directory. A request and its answer are dictionaries
(`request["principal"]`, `{"status": 200, "body": …}`), and bytes are `bytes`.
A Python plugin that loses its connection to the bus exits, and the host
starts it again as it does after any crash.

## The manifest

`plugin.json` gives `name`, `version`, `entry`, `runtime` and `scopes`, and
optionally:

- `requests`: `{ "<verb>": { "who": "reader" | "placement" | "palette" | "owner" } }`,
  the verbs visitors may ask (**Requests from visitors**). A verb MAY add
  `"send": true`: it then also takes sends, requests a visitor wants no
  answer to, which the host answers itself and counts at their own rate.
- `topics`: `["<topic>", …]`, the topics the plugin may tell visitors on
  (**Telling visitors**).
- `data`: `{ "<name>": { "who": "reader" | "placement" | "palette" | "owner" } }`,
  the names the plugin holds bytes under for visitors, and who may read each
  (**Holding data for visitors**).

A verb, a topic or a name of data is lower-case letters, digits and `-`, 1 to 32 characters.
A manifest that breaks any of this is refused whole, with the reason.

## Messages

Every payload is a UTF-8 JSON object. No retained messages; QoS 0.

| Kind | Payload |
| --- | --- |
| publish | `{ "body": <any> }` |
| request | `{ "id": "<id>", "reply_to": "wos/reply/<me>/<id>", "body": <any> }` |
| reply | `{ "id": "<id>", "ok": true, "body": <any> }` or `{ "id": "<id>", "ok": false, "error": { "code": "<string>", "message": "<string>" } }` |

- `<id>` is 128 random bits written in `[a-z0-9]`. It must be unguessable.
- A request's `reply_to` must be exactly `wos/reply/<me>/<id>`, naming its own
  publisher. The broker refuses any other.
- Bytes ride inside the JSON as `{ "$bytes": "<base64>" }`: an object with
  that one key, whose value is standard base64 with padding. The TypeScript
  and Python buses write a byte array that way and read one back as bytes.
- A message is at most 12 MiB, envelope included. The broker refuses a larger
  publish, which closes your connection.

## Answering

- **A request is answered only by a handler** (`ctx.bus.handle`). A plain
  subscriber of the topic never replies to a request.
- Reply to `reply_to` with the request's `id`. A failure is an error reply;
  relay a code you were given (a world error's `FORBIDDEN`, say) and use
  `PLUGIN_ERROR` for your own.
- Several plugins may handle one topic. The asker takes the first reply with
  its `id` and drops the rest, and drops a reply that comes after its
  timeout.

## Topics

| Topic | You may publish | You may subscribe |
| --- | --- | --- |
| `wos/host/world/<verb>` | requests | no |
| `wos/host/ready/<name>` | your own `<name>` only | `wos/host/ready/+` |
| `wos/host/stop/<name>` | no | your own only |
| `wos/reply/<client>/<id>` | replies | your own inbox only |
| `wos/plugin/<name>/request/<verb>` | no | your own `<name>` only, as one verb or `wos/plugin/<name>/request/+` |
| `wos/host/visitors/publish` | requests | no |
| `wos/host/files/put` | requests | no |
| `wos/host/data/put` | requests | no |
| any other `wos/…` | no | no |
| anything else | yes | yes, with a literal first segment that is not `wos` or `$SYS` |

A filter whose first segment is `+` or `#` is refused, because it would match
`wos/…` without naming it. A refused publish closes your connection.

## Host requests

| Topic | Body | Reply |
| --- | --- | --- |
| `wos/host/world/snapshot` | `{}` | the snapshot payload |
| `wos/host/world/put` | `{ "path", "record", "precondition"? }` | the ack `{ seq, wid, precondition }` |
| `wos/host/world/delete` | `{ "path", "precondition"? }` | the ack |
| `wos/host/world/take`, `refresh`, `release` | | `UNSUPPORTED`, until leases exist |
| `wos/host/stop/<name>` (from the host) | `null` | reply `ok`, then exit |
| `wos/plugin/<name>/request/<verb>` (from the host) | `{ "principal", "scopes", "body" }` | `{ "status", "body" }` |
| `wos/host/visitors/publish` | `{ "topic", "body" }` | `{ "n" }` |
| `wos/host/files/put` | `{ "name", "type", "bytes" }` | `{ "ref", "sha256", "size" }` |
| `wos/host/data/put` | `{ "name", "bytes" }` | `{ "size" }` |

A world write is made as principal `plugin:<name>`, from your credential and
never from the message, so it is authorized by your manifest's scopes.
Errors carry the core's codes (`FORBIDDEN`, `CONFLICT`, `INVALID_RECORD`, …).

If you do not exit within the grace period after a stop (5 s by default), the
host kills your whole process tree.

## What a plugin is trusted with

A process plugin is trusted code. It runs as the host's own user and can read
whatever that user can: the world's directory, its settings, and any
credential file the host was started with. The fences on the bus are about
what a plugin can say there, not what its process can do. Install a plugin as
you would install a program.

A plugin's process starts with a short list of the host's environment (where
programs and temporary files are, the user's home, the locale and the time
zone), and with the variables the operator names for it in
`plugins/<name>.config.json`, `"env": ["NAME", …]`. The rest of the host's
environment is not passed on, so a secret kept there is not handed to every
plugin by default.

## Requests from visitors

A plugin answers the world's visitors on the verbs its manifest declares. A
shell sends `POST <the world's address>/plugins/<name>/<verb>` with a JSON
body; the host decides who is asking and whether they may, and then asks the
plugin on `wos/plugin/<name>/request/<verb>`. The plugin answers as a handler
(`ctx.requests.handle`), as any request is answered.

- **Only the host publishes under `wos/plugin/`.** The broker refuses a
  plugin's publish there and closes its connection, so a request on that
  topic came from the host and from nothing else. A plugin subscribes to its
  own name's requests only.
- **`principal` is the name on a pass the host verified itself, or `null`**
  for a visitor who showed none. A `principal` inside `body` is the visitor's
  own text and means nothing.
- **`scopes`** are the scopes the asker holds in this world, as the host read
  them: some of `owner`, `palette` and `placement`.
- **`body`** is the visitor's JSON, unchecked, or `null`. A visitor's body
  never carries bytes: the host refuses one holding a `$bytes` key.
- **The reply** is `{ "status": <200–599>, "body": <any JSON> }`, and the
  host answers the visitor with exactly that. A `204` is answered with no
  body.
- **Who may ask** is the verb's `who`. `reader` is anyone who can read the
  world; a pass is optional, but one that does not verify is refused.
  `placement`, `palette` and `owner` need a pass whose holder has that scope
  in this world. In a world with no owner every visitor is the world's open
  principal, with the scopes that principal holds.
- **Long work.** A verb whose work may outlast the wait answers `202` with
  `{ "job": "<id>" }` at once, and reports through a topic (**Telling
  visitors**), naming the job in what it tells.
- **Never build a command line from a request.** What a visitor sends is
  data: hand it to a program on its standard input or in a file the plugin
  wrote, and start the program with arguments the plugin's own settings fix.

| Limit | Value |
| --- | --- |
| A visitor's request body | 64 KiB |
| A plugin's answer | 256 KiB |
| The wait for a request's body | 10 s |
| The wait for an answer | 5 s |
| Requests in flight, per plugin | 8 |
| Verbs a manifest declares | 64 |
| Topics a manifest declares | 16 |
| Requests a minute, per world and per asker | 600 and 60 by default; the world's settings may lower or raise them |

### What the host answers itself

Before a request reaches the bus, and when the plugin's answer cannot be
passed on:

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_RECORD` | A body that is not JSON, or one holding a `$bytes` key. |
| 401 | `UNAUTHENTICATED` | A pass that does not verify; or no pass, for a verb that needs a scope in a world with an owner. |
| 403 | `FORBIDDEN` | The asker lacks the verb's scope; or, in a world with no owner, the request's `Origin` is not one the operator lists (a page on the same machine, when none is listed; never `null`), it names no `Origin` and its browser says it came from another site, or its `Host` is neither the address the host listens on nor a name the operator lists. |
| 404 | `NOT_FOUND` | No such plugin, or a verb, a topic or a name of data its manifest does not declare; or data nothing was given under yet. Nothing is put on the bus. |
| 404 | `UNSUPPORTED_PATH` | A method other than `POST` or `OPTIONS` on a verb, or other than `GET` or `OPTIONS` on a topic or on data. |
| 408 | `UNAVAILABLE` | The body did not arrive within its wait. The connection is closed. A body is read before a place among the plugin's requests in flight is taken, so a slow client holds none. |
| 413 | `INVALID_RECORD` | The body is over the limit; refused before it is read whole. |
| 429 | `RATE_LIMITED` | Over the world's rate or the asker's, with `Retry-After`. |
| 502 | `BAD_PLUGIN_ANSWER` | The plugin's answer has no `status`, one outside 200–599, or is over the limit. |
| 503 | `UNAVAILABLE` | The plugin is not running, has too many requests in flight, or did not answer within the wait. |

The host answers an `OPTIONS` preflight for `POST` with `authorization` and
`content-type`. It tells a browser that a page on the public web may reach it
on a private network only for an origin in `plugins.origins`.

**Which worlds may ask.** A world's placements description is a public file,
so the host's vouching file (`.well-known/placement-writes.json`) says, for
the description, the one address its plugins are at and the documents they
are for. Both are the operator's, in `worldos.config.json`: `plugins.address`
(the public URL of `plugins/`) and `plugins.documents` (each a world
document's URL, or an origin for every document on it; when absent, the
world's own `documents`, the ones its placements may be edited from). An
entry is kept only as a browser writes an address, as for `documents`. With no address the
host vouches for no plugins, and with no documents for no document; a shell
then sends nothing.

**Telling visitors apart.** A visitor with no pass is counted by the address
the connection comes from. Where that is a proxy the operator names in
`plugins.trustedProxies`, the last address in `X-Forwarded-For` that is not
such a proxy is used; behind a proxy it does not name, they share one rate.

Each entry is one address, compared as an exact string with the address
the connection comes from (an IPv4 address the system reports inside an
IPv6 one, `::ffff:203.0.113.7`, is read as the IPv4 one). A range, a
prefix or a host name matches nothing. For one proxy at a fixed address
that is all there is to it. A CDN reaches the store from many addresses,
which change, so they cannot be listed this way. Behind one, either list
none, and every visitor without a pass shares one rate; or put a proxy
of the operator's own at a fixed address between the CDN and the store,
list that, and have it put the visitor's address last in
`X-Forwarded-For`. Never list an address that parties other than the
operator can send from: whoever sends from it chooses the address they
are counted as.

## Telling visitors

A plugin tells visitors by a request to `wos/host/visitors/publish` with
`{ "topic": "<one its manifest declares>", "body": <any JSON> }`
(`ctx.visitors.publish`). The plugin is known by its credential, never by
the message.

- The host keeps the latest body of each topic and answers
  `GET <the world's address>/plugins/<name>/topics/<topic>` with
  `{ "n": <n>, "body": <the latest> }`, or `{ "n": 0, "body": null }` before
  the first publish. `n` rises with every publish on the topic and never
  repeats, across restarts too; it is an order, not a count.
- Where the world has a changes room, the host tells it that the topic
  changed: a notice naming the plugin, the topic and `n`, and never the body.
  A shell reads the body from the host. Notices for one topic are spaced at
  least 100 ms apart, the last one always told, so a shell that reads on each
  notice ends on the latest body.
- What is told is as public as the world: anyone who can read the world can
  read every topic.
- The reply is `{ "n": <n> }`. An undeclared topic is refused `FORBIDDEN` and
  nothing is told; a body over the limit is refused `INVALID_RECORD`.

| Limit | Value |
| --- | --- |
| A body told to visitors | 64 KiB |

## Holding data for visitors

A plugin holds bytes for visitors by a request to `wos/host/data/put` with
`{ "name": "<one its manifest declares>", "bytes": { "$bytes": "…" } }`
(`ctx.data.put`; in Python, `ctx.data.put("<name>", <bytes>)`). It is for
what a plugin works out again and again and that is too large or too plain
for a topic's JSON: the heights of the ground round a visitor, a field of
samples.

Data is live, like the latest thing told on a topic, and is not an asset.
It is kept in memory and never written into the world's files. It has no
address of its own bytes: the same name answers the newest. It is gone when
the host stops. A world's models and pictures do not travel this way: they
are files the world names, and a file a plugin makes to be kept is
published (**Publishing files**).

- The host keeps the newest bytes under each name, in place of the last,
  and answers `GET <the world's address>/plugins/<name>/data/<data>` with
  them, as `Content-Type: application/octet-stream`, with
  `Cache-Control: no-store` because the bytes change under the one address,
  and `404` before the first. The bytes are whatever the plugin gave: the
  host reads nothing into them.
- A read is decided as a request is: the page it came from, the pass, and
  whether the asker is one the manifest's `who` for that name admits. Only
  then is it said whether anything is held, so a visitor who may not read
  learns nothing of it. `reader` data is read with no pass. Reads have a
  rate of their own, counted apart from requests.
- A plugin tells visitors that data changed on a topic of its own
  (**Telling visitors**); the host tells nobody.
- Bytes under a name the manifest does not declare are refused `FORBIDDEN`.
  Bytes over the limit for one name are refused `INVALID_RECORD` before they
  are sent: a message on this bus is at most 12 MiB and carries bytes as
  base64, so a larger put could not arrive, and a plugin told why can cut
  its data into names that fit. Bytes that would take the plugin's data
  past its total are refused `QUOTA_EXCEEDED`, and what was held stays.
  Writing a name again counts the new bytes in place of the old.

| Limit | Value |
| --- | --- |
| Names of data a manifest declares | 32 |
| Data under one name | 8 MiB |
| A plugin's data together | 64 MiB by default; the world's settings may change it |
| Reads of data a minute, per world and per reader | 2400 and 240 |

## Publishing files

A plugin publishes a file by a request to `wos/host/files/put` with
`{ "name": "<a label>", "type": "<a type below>", "bytes": { "$bytes": "…" } }`
(`ctx.files.put`).

- The host hashes the bytes itself and keeps the file at
  `assets/plugins/<name>/<sha256>.<ext>` under the world's address, where
  anyone who can read the world reads it. The reply is that `ref`, the
  `sha256` and the `size`.
- A published file never changes: the same bytes published again are the
  same file and the same `ref`. `name` is a label for the host's log and
  decides nothing about where the file is kept.
- The types are `json`, `csv`, `txt`, `png`, `jpg`, `webp`, `glb`, and never
  HTML, SVG or script. A picture or a model is checked by its bytes, and
  `json`, `csv` and `txt` must be UTF-8 text; `json` must parse.
- A type outside the list, bytes that are not the type, and a file over the
  limit are refused `INVALID_RECORD`. A file that would take the plugin's
  files past their total is refused `QUOTA_EXCEEDED`; the host removes
  nothing to make room, because a published file never changes.

| Limit | Value |
| --- | --- |
| A published file | 8 MiB |
| A plugin's published files together | 256 MiB by default; the world's settings may change it |

## Block edits

A planet's backend plugin answers block edits for its regions on
`planet/block-edit`, a topic like any other (**Topics**): the host, not a
plugin, publishes the request here, and a plugin that wants it answers as a
handler (`ctx.bus.handle`), as any request is.

| Topic | Body | Reply |
| --- | --- | --- |
| `planet/block-edit` | `{ "principal", "method", "area", "pos": { "x", "y", "z" }, "expect", "body" }` | `{ "status", "body" }` |

- **`principal`** is the writer's name. The host sets it from a bearer pass
  it has verified itself, never from the request it is about to publish. **A
  plugin MUST NOT trust a `principal` it did not get this way**: nothing on
  the bus stops another plugin from publishing its own request to this
  topic, so a plugin answering it is trusting the host's own deployment to
  be the only thing that does, the same way `wos/host/world/put`'s writer is
  trusted only because it comes from the host and never from a message.
- **`method`** is `"PUT"` (place) or `"DELETE"` (dig). **`area`** names the
  region the edit targets. **`pos`** is the node's position, in the area's
  own blocks. **`expect`** is the node name the writer's session expects to
  find there.
- **`body`** is the write's own JSON body: for a place,
  `{ "node": "<name>", "variant"?: <0–255>, "from": [x, y, z], "on"?: {
  "at": [x, y, z], "node": "<name>" } }`; for a dig, `{ "from": [x, y, z] }`.
  `from` is where the writer's eye was, in the area's own blocks. `on`,
  where given, names a part-block the place is built against, a face
  away, and the name the writer's shell saw there.
- **The reply** is `{ "status": <200–599>, "body": <any JSON> }`. The host
  answers the write with exactly that status and body. A reply with no
  `status`, or one outside 200–599, is answered **502** — a plugin bug, not
  a design error code.

### Errors the host gives itself

Before a write ever reaches the bus:

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_RECORD` | No quoted `If-Match`, or a body that is not JSON. |
| 401 | `UNAUTHENTICATED` | No bearer, or one that does not verify. |
| 404 | `UNSUPPORTED_PATH` | A method other than `PUT`, `DELETE` or `OPTIONS`. |
| 413 | `INVALID_RECORD` | The body is over the size limit; refused before it is read whole. |
| 503 | `UNAVAILABLE` | The world has no plugins, or the request failed or timed out (5 s) with no handler answering. |

### A planet's own answers

Past that, a planet's backend plugin decides the rest, replying with
`{ "reason" }` unless noted:

| Status | Reason | When |
| --- | --- | --- |
| 200 | `{ "applied": true, "node"?: "<name now there>", "filled"?: "<name>" }` | The region applied the edit; `filled` names the block `on` pointed at, once it was made whole. |
| 202 | `{ "accepted": true }` | The region didn't answer within the wait; the edit stays queued. |
| 400 | `invalid` | A malformed request; no integer `from`; a place without `node`; `variant` not an integer 0–255; or another method. |
| 403 | `not-allowed` | The planet's policy refused it. |
| 403 | `protected` | The region's own protection refused it. |
| 403 | `refused` | The region refused it, with no reason given. |
| 404 | `no-such-region` | No such region. |
| 412 | `{ "reason": "changed", "node"?: "<name there>" }` | The node there is not the one `expect` named. |
| 422 | `not-offered` | The block is `air`, `ignore`, or not on the planet's list. |
| 422 | `out-of-reach` | Out of reach of `from`; `from` is not on the area's own ground; or the writer moved faster than the planet believes possible since their last edit. |
| 429 | `rate` | Over the writer's own rate. |
| 503 | `region-not-running` | The region is not running; its orchestrator is asked to wake it. |
| 503 | `region-ground-unknown` | The region's own ground is not known yet. |

## Waking an area

A visitor with a writer's pass has arrived in an area, or is still there. The
same plugin that answers block edits answers this on `planet/wake`, as a
handler; the host publishes the request, as it does a block edit. A wake
starts the region if it is stopped and keeps it running. It changes no node
and fires no action.

| Topic | Body | Reply |
| --- | --- | --- |
| `planet/wake` | `{ "principal", "area" }` | `{ "status", "body" }` |

- **`principal`** is set by the host from a bearer pass it verified itself,
  exactly as for a block edit, and the same warning holds: **a plugin MUST
  NOT trust a `principal` it did not get this way.**
- **`area`** names the region the visitor is in.
- **The reply** is read as a block edit's is: the host answers with that
  status and body, and **502** for a reply with no `status` or one outside
  200–599. A **204** is answered with no body.

The host takes the request as `POST` on the area's `wake` path, and answers
an `OPTIONS` preflight for `POST` with `authorization` and `content-type`.
Before the bus it answers itself:

| Status | Code | When |
| --- | --- | --- |
| 401 | `UNAUTHENTICATED` | No bearer, or one that does not verify. |
| 404 | `UNSUPPORTED_PATH` | A method other than `POST` or `OPTIONS`. |
| 503 | `UNAVAILABLE` | The world has no plugins, or the request failed or timed out (5 s) with no handler answering. |

A planet's backend plugin answers the rest, with `{ "reason" }` unless noted:

| Status | Reason | When |
| --- | --- | --- |
| 202 | `{ "waking": true }` | The region has not been heard from lately; its orchestrator is asked to wake it. |
| 204 | none | The region is running; it is kept running. |
| 403 | `not-allowed` | The planet's policy refused the visitor. |
| 404 | `no-such-region` | No such region. |
| 429 | `rate` | Over the visitor's own rate, which wakes share with edits. |
| 503 | `region-ground-unknown` | The region's own ground is not known yet. |
