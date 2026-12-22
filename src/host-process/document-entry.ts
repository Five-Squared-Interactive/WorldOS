// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * Whether `v` names a document, or an origin, as a shell will read it: an absolute http(s) address written the
 * way a browser writes one. A shell compares an entry as written, so one that only becomes an address once
 * tidied (dot segments, a default port, upper case, a name and password, a fragment) is not kept: two readers
 * could tidy it differently, and `https://host/w/..` tidies to the whole of `https://host`.
 */
export function isDocumentEntry(v: string): boolean {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  // The `#` is looked for in what was written: a fragment with nothing in it parses to no fragment at all, and
  // a shell refuses any entry that has the character.
  if (u.username !== "" || u.password !== "" || v.includes("#")) return false;
  // An origin may be written with or without its last slash; anything else is written whole.
  return u.href === v || (u.pathname === "/" && u.search === "" && u.href === `${v}/`);
}
