# Changelog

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
