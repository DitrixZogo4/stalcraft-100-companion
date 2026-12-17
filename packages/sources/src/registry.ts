import { createFeedAdapter, createHttpAdapter } from "./adapter.ts";
import { permanentError } from "./errors.ts";
import type { AdapterId, ParsedFetchConfig, SourceAdapter } from "./types.ts";

export interface SourceAdapterRegistry {
  get(id: AdapterId): SourceAdapter | undefined;
  list(): readonly SourceAdapter[];
  /** Resolves the adapter configured for a source. Manual sources are rejected. */
  resolve(config: ParsedFetchConfig): SourceAdapter;
}

export function createSourceAdapterRegistry(
  adapters: readonly SourceAdapter[] = [createHttpAdapter(), createFeedAdapter()],
): SourceAdapterRegistry {
  const byId = new Map<AdapterId, SourceAdapter>();
  for (const adapter of adapters) {
    byId.set(adapter.id, adapter);
  }
  return {
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    resolve(config: ParsedFetchConfig): SourceAdapter {
      if (config.manual) {
        throw permanentError(
          "manual_source",
          "Manual observation sources are never polled over HTTP.",
        );
      }
      const id = config.adapter ?? "http";
      const adapter = byId.get(id);
      if (!adapter) {
        throw permanentError("unsupported_adapter", `No source adapter is registered for "${id}".`);
      }
      return adapter;
    },
  };
}

export const defaultSourceAdapterRegistry: SourceAdapterRegistry = createSourceAdapterRegistry();
