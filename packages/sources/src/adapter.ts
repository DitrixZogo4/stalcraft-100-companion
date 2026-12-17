import { permanentError, redactUrlForMessage } from "./errors.ts";
import { formatNormalizedFeed, parseFeedXml } from "./feed.ts";
import { httpGet } from "./http-client.ts";
import { normalizeResponseText, sha256Hex } from "./normalize.ts";
import type {
  AdapterFetchInput,
  AdapterFetchResult,
  AdapterId,
  AdapterRuntime,
  SourceAdapter,
} from "./types.ts";

async function performFetch(
  adapterId: AdapterId,
  input: AdapterFetchInput,
  runtime: AdapterRuntime,
  normalize: (rawBody: Buffer) => string,
): Promise<AdapterFetchResult> {
  const settings = runtime.http;
  const config = input.config;
  const redacted = redactUrlForMessage(input.url);

  const response = await httpGet({
    url: input.url,
    headers: config.headers,
    timeoutMs: config.timeoutMs ?? settings.timeoutMs,
    maxResponseBytes: config.maxResponseBytes ?? settings.maxResponseBytes,
    maxRedirects: config.maxRedirects ?? settings.maxRedirects,
    rateLimitPerMinute: config.rateLimitPerMinute ?? settings.rateLimitPerMinute,
    userAgent: settings.userAgent,
    runtime,
  });

  const fetchedAt = runtime.now();

  if (response.status === 304) {
    const cached = runtime.cache.get(input.url);
    if (!cached) {
      throw permanentError(
        "http_status",
        `Source ${redacted} answered HTTP 304 but no cached response exists.`,
        { httpStatus: 304 },
      );
    }
    return {
      adapter: adapterId,
      requestUrl: input.url,
      finalUrl: response.finalUrl,
      httpStatus: 304,
      fetchedAt,
      contentType: response.contentType ?? cached.contentType,
      etag: response.etag ?? cached.etag,
      lastModified: response.lastModified ?? cached.lastModified,
      rawBody: cached.rawBody,
      normalizedText: cached.normalizedText,
      contentHash: cached.contentHash,
      notModified: true,
    };
  }

  if (response.body.byteLength === 0) {
    throw permanentError("empty_response", `Source ${redacted} returned an empty response body.`, {
      httpStatus: response.status,
    });
  }

  const normalizedText = normalize(response.body);
  const contentHash = sha256Hex(normalizedText);

  runtime.cache.set(input.url, {
    url: input.url,
    etag: response.etag,
    lastModified: response.lastModified,
    contentType: response.contentType,
    rawBody: response.body,
    normalizedText,
    contentHash,
    httpStatus: response.status,
  });

  return {
    adapter: adapterId,
    requestUrl: input.url,
    finalUrl: response.finalUrl,
    httpStatus: response.status,
    fetchedAt,
    contentType: response.contentType,
    etag: response.etag,
    lastModified: response.lastModified,
    rawBody: response.body,
    normalizedText,
    contentHash,
    notModified: false,
  };
}

/** Plain HTTP adapter: stores the response body and its normalized text form. */
export function createHttpAdapter(): SourceAdapter {
  return {
    id: "http",
    fetch(input, runtime) {
      return performFetch("http", input, runtime, (rawBody) => normalizeResponseText(rawBody));
    },
  };
}

/** RSS/Atom adapter: fetches the feed and stores a normalized entry list. */
export function createFeedAdapter(): SourceAdapter {
  return {
    id: "feed",
    fetch(input, runtime) {
      return performFetch("feed", input, runtime, (rawBody) => {
        const xml = rawBody.toString("utf8");
        const feed = parseFeedXml(xml);
        return `${formatNormalizedFeed(feed)}\n`;
      });
    },
  };
}
