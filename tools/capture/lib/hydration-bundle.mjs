// WHERE THE HYDRATION BUNDLE IS — asked of the page or of the tree, never spelled
// out by a tool.
//
// The exporter publishes the bundle as `/_a/<hash>.js`, where the hash is the first
// 16 hex digits of the SHA-1 of the bytes that are served
// (`client/src/static_export.nim`'s `contentName`, the rule the stylesheet uses). So
// the URL changes with every build that changes a byte, and a tool that wrote one
// down would be right about a single build.

import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/** A publish-relative key of a hydration bundle. */
export const BUNDLE_KEY_RE = /^_a\/[0-9a-f]{16}\.js$/;

/** How a message or a committed map spells the URL without naming one build. */
export const BUNDLE_URL_PATTERN = "/_a/<hash>.js";

/** The name the exporter gives these bytes. */
export const bundleKeyFor = (bytes) =>
  `_a/${createHash("sha1").update(bytes).digest("hex").slice(0, 16)}.js`;

/** The URL a page's `<script>` names, or null when it hydrates nothing. */
export function bundleUrlOfPage(html) {
  const m = /<script\b[^>]*\ssrc="(\/_a\/[0-9a-f]{16}\.js)"/.exec(html);
  return m ? m[1] : null;
}

/** Every bundle key in a list of publish-relative keys, sorted. */
export const bundleKeysOf = (keys) => [...keys].filter((k) => BUNDLE_KEY_RE.test(k)).sort();

/** Every bundle key a publish tree holds, sorted. A whole-site export writes one. */
export function bundleKeysIn(root) {
  let names;
  try {
    names = readdirSync(join(root, "_a"));
  } catch {
    return [];
  }
  return bundleKeysOf(names.map((n) => `_a/${n}`));
}
