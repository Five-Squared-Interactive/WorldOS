// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

import { defineConfig } from "vitest/config";

/**
 * `node:sqlite` needs help from the test runner, and the cause is a real
 * quirk rather than a config oversight.
 *
 * Node lists it in `module.builtinModules` ONLY with its prefix:
 *
 *   builtinModules.includes("sqlite")       -> false
 *   builtinModules.includes("node:sqlite")  -> true
 *
 * Every other builtin appears bare. Vite's resolver strips the `node:`
 * prefix, asks whether the remainder is a builtin, gets `false`, and so
 * treats it as a package to fetch from disk — failing with "Failed to
 * load url sqlite", a message that names neither the module nor the
 * cause. Marking it external in `resolveId` is not enough: resolution was
 * never the failing step, the subsequent LOAD is.
 *
 * So the plugin answers the load itself, with a module that reaches the
 * builtin through Node's own loader. This lives in the test config and
 * not in `src/`, deliberately: the source keeps a plain
 * `import { DatabaseSync } from "node:sqlite"`, which is correct under
 * `tsc`, under plain `node`, and under anything that knows the builtin.
 * Only the bundler needs the accommodation, so only the bundler gets it.
 *
 * Delete this when the toolchain knows about `node:sqlite` on its own.
 */
export default defineConfig({
  plugins: [
    {
      name: "node-sqlite-builtin",
      enforce: "pre",
      resolveId(id) {
        return id === "node:sqlite" ? "\0node:sqlite" : null;
      },
      load(id) {
        if (id !== "\0node:sqlite") return null;
        return [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'const sqlite = require("node:sqlite");',
          "export const DatabaseSync = sqlite.DatabaseSync;",
          "export const StatementSync = sqlite.StatementSync;",
          "export default sqlite;",
        ].join("\n");
      },
    },
  ],
  test: {
    /**
     * `tests/**` is where tests live. `src/**` is the exception, and it
     * exists for exactly one reason: the public contract in
     * `src/plugin-api/` has to be able to carry its own tests.
     *
     * That contract changes on its own review track, separately from the
     * rest of the package. A test for it under `tests/` would tie every
     * contract change to a change elsewhere, so its tests sit beside it.
     *
     * Colocated tests are excluded from the BUILD in tsconfig.json, so
     * nothing reaches `dist/`.
     */
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    globals: true,
    // Patience, not a threshold under test: these tests do sqlite, HTTP
    // and filesystem work on shared CI runners, and none asserts on
    // elapsed time. Bounded, so a real hang still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
