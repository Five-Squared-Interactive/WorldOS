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
- Bytes are not carried yet. A body is JSON.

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

A world write is made as principal `plugin:<name>`, from your credential and
never from the message, so it is authorized by your manifest's scopes.
Errors carry the core's codes (`FORBIDDEN`, `CONFLICT`, `INVALID_RECORD`, …).

If you do not exit within the grace period after a stop (5 s by default), the
host kills your whole process tree.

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
