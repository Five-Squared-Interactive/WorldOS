// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * The names an owner knows the people they shared a world with by. The
 * store knows a person only by their principal, an opaque name of the pass
 * issuer's making, so the owner's page sends a label with each grant (the
 * name it looked the person up by) and the owner's list shows it. A label
 * is the owner's note, never an identity: the grant is the principal's.
 * Kept in `people.json` beside the store, by the host, as the owner's
 * reading aid; a grant taken away takes its label with it.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The longest label kept. */
export const LABEL_MAX = 80;

export interface Labels {
  get(principal: string): string | undefined;
  set(principal: string, label: string): void;
  remove(principal: string): void;
}

export function createLabels(dir: string): Labels {
  const file = join(dir, "people.json");
  let byPrincipal: Record<string, string> = existsSync(file) ? ((JSON.parse(readFileSync(file, "utf8")) as { labels?: Record<string, string> }).labels ?? {}) : {};

  // Written whole and renamed into place, so a crash leaves the old file or the new one.
  const save = (): void => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ labels: byPrincipal }, null, 2));
    renameSync(tmp, file);
  };

  return {
    get: (principal) => (Object.hasOwn(byPrincipal, principal) ? byPrincipal[principal] : undefined),
    set(principal, label) {
      byPrincipal = { ...byPrincipal, [principal]: label.slice(0, LABEL_MAX) };
      save();
    },
    remove(principal) {
      if (!Object.hasOwn(byPrincipal, principal)) return;
      const { [principal]: _gone, ...rest } = byPrincipal;
      byPrincipal = rest;
      save();
    },
  };
}
