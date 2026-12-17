import {
  DEFAULT_CACHE_MAX_TOTAL_BYTES,
  type CachedResponseEntry,
  type ResponseCacheLike,
} from "./types.ts";

/**
 * Bounded LRU cache of previous HTTP responses used for conditional requests
 * (ETag / Last-Modified) and for reusing the cached body on `304 Not Modified`.
 * Bounded both by entry count and by total body bytes.
 */
export function createResponseCache(
  maxEntries: number,
  maxTotalBytes: number = DEFAULT_CACHE_MAX_TOTAL_BYTES,
): ResponseCacheLike {
  const entries = new Map<string, CachedResponseEntry>();
  let totalBytes = 0;

  function remove(key: string): void {
    const existing = entries.get(key);
    if (existing) {
      entries.delete(key);
      totalBytes -= existing.rawBody.byteLength;
    }
  }

  return {
    get(key: string): CachedResponseEntry | undefined {
      const entry = entries.get(key);
      if (!entry) {
        return undefined;
      }
      // Refresh recency.
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key: string, entry: CachedResponseEntry): void {
      remove(key);
      if (entry.rawBody.byteLength > maxTotalBytes) {
        return;
      }
      entries.set(key, entry);
      totalBytes += entry.rawBody.byteLength;
      while (entries.size > Math.max(1, maxEntries) || totalBytes > maxTotalBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        remove(oldestKey);
      }
    },
  };
}
