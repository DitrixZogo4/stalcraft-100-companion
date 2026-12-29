import { createHash } from "node:crypto";

/**
 * Shared content_hash algorithm for the D0a guides slice.
 *
 * `content_hash` is the integrity digest of the exact UTF-8 string stored in
 * `guide_versions.content_snapshot`: "sha256:" followed by 64 lowercase hex
 * characters of SHA-256(snapshot UTF-8 bytes). The guides service uses
 * computeContentHash() when writing versions and the DB actor's deferred
 * checks use the same helpers before COMMIT, so creation and verification can
 * never drift apart.
 */
export const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * @param {string} snapshotText exact `content_snapshot` string as stored in SQLite
 * @returns {string} `sha256:<64 lowercase hex>`
 */
export function computeContentHash(snapshotText) {
  if (typeof snapshotText !== "string") {
    throw new TypeError("content_snapshot must be a string");
  }
  return `sha256:${createHash("sha256").update(snapshotText, "utf8").digest("hex")}`;
}

/**
 * @param {unknown} contentHash
 * @returns {boolean} true when the value has the canonical digest format
 */
export function isContentHashFormat(contentHash) {
  return typeof contentHash === "string" && CONTENT_HASH_PATTERN.test(contentHash);
}

/**
 * @param {string} snapshotText
 * @param {unknown} contentHash
 * @returns {boolean} true only when contentHash is the canonical digest of snapshotText
 */
export function contentHashMatches(snapshotText, contentHash) {
  return isContentHashFormat(contentHash) && computeContentHash(snapshotText) === contentHash;
}
