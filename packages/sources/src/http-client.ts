import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { permanentError, redactUrlForMessage, transientError } from "./errors.ts";
import { createPinnedLookup, resolveValidatedDestination } from "./ssrf.ts";
import type { AdapterRuntime, DnsAddress } from "./types.ts";

export interface HttpGetOptions {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
  readonly rateLimitPerMinute: number;
  readonly userAgent: string;
  readonly runtime: AdapterRuntime;
}

export interface HttpGetResult {
  readonly requestUrl: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** Empty for `304 Not Modified`; callers reuse the cached body. */
  readonly body: Buffer;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

interface SingleResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

function requestOnce(
  url: URL,
  addresses: readonly DnsAddress[],
  headers: Record<string, string>,
  deadline: number,
  maxResponseBytes: number,
): Promise<SingleResponse> {
  return new Promise<SingleResponse>((resolve, reject) => {
    const redacted = redactUrlForMessage(url.toString());
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(transientError("timeout", `Request to ${redacted} timed out.`));
      return;
    }

    let settled = false;
    let timedOut = false;
    const timerState: { handle?: ReturnType<typeof setTimeout> } = {};
    const transport = url.protocol === "https:" ? https : http;

    const finish = (error: unknown, response?: SingleResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timerState.handle);
      if (error !== undefined) {
        reject(error);
      } else if (response) {
        resolve(response);
      }
    };

    const request = transport.request(
      url,
      {
        method: "GET",
        headers,
        lookup: createPinnedLookup(addresses) as unknown as http.RequestOptions["lookup"],
        agent: false,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status === 304) {
          response.resume();
          finish(undefined, { status, headers: response.headers, body: Buffer.alloc(0) });
          return;
        }

        const encoding = String(response.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        let stream: NodeJS.ReadableStream = response;
        if (encoding === "" || encoding === "identity") {
          stream = response;
        } else if (encoding === "gzip" || encoding === "x-gzip") {
          const gunzip = zlib.createGunzip();
          response.pipe(gunzip);
          stream = gunzip;
        } else if (encoding === "deflate") {
          const inflate = zlib.createInflate();
          response.pipe(inflate);
          stream = inflate;
        } else if (encoding === "br") {
          const brotli = zlib.createBrotliDecompress();
          response.pipe(brotli);
          stream = brotli;
        } else {
          finish(
            permanentError(
              "unsupported_content_encoding",
              `Response from ${redacted} uses unsupported content-encoding "${encoding.slice(0, 32)}".`,
            ),
          );
          response.destroy();
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;

        const fail = (error: unknown): void => {
          // Settle before destroying: `destroy()` may emit "aborted"/"error"
          // synchronously and would otherwise win the race with a
          // classification such as `response_too_large`.
          finish(error);
          response.destroy();
        };

        stream.on("data", (chunk: Buffer | string) => {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buffer.byteLength;
          if (total > maxResponseBytes) {
            fail(
              permanentError(
                "response_too_large",
                `Response from ${redacted} exceeded the ${maxResponseBytes} byte limit.`,
              ),
            );
            return;
          }
          chunks.push(buffer);
        });
        stream.on("end", () => {
          finish(undefined, { status, headers: response.headers, body: Buffer.concat(chunks) });
        });
        stream.on("error", (error: unknown) => {
          fail(
            transientError("network_error", `Failed to read response from ${redacted}.`, {
              cause: error,
            }),
          );
        });
        response.on("aborted", () => {
          fail(transientError("network_error", `Connection to ${redacted} was aborted.`));
        });
      },
    );

    timerState.handle = setTimeout(() => {
      timedOut = true;
      request.destroy();
      finish(
        transientError("timeout", `Request to ${redacted} timed out after the configured limit.`),
      );
    }, remaining);

    request.on("error", (error: NodeJS.ErrnoException) => {
      if (timedOut) {
        return;
      }
      finish(
        transientError(
          "network_error",
          `Network error while fetching ${redacted}${error.code ? ` (${error.code})` : ""}.`,
          { cause: error },
        ),
      );
    });

    request.end();
  });
}

/**
 * Performs a guarded HTTP GET:
 * - SSRF validation and pinned DNS addresses for the initial URL and every redirect;
 * - per-host rate limiting;
 * - a single total timeout budget across redirects;
 * - a decompressed response size limit;
 * - conditional request headers (ETag / Last-Modified) for the initial URL;
 * - explicit transient/permanent classification of HTTP statuses.
 */
export async function httpGet(options: HttpGetOptions): Promise<HttpGetResult> {
  const { runtime } = options;
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = options.url;
  let redirects = 0;

  for (;;) {
    const destination = await resolveValidatedDestination(currentUrl, {
      allowPrivateNetwork: runtime.http.allowPrivateNetwork,
      ...(runtime.lookup ? { lookup: runtime.lookup } : {}),
    });

    await runtime.rateLimiter.acquire(destination.url.host, options.rateLimitPerMinute);

    const requestHeaders: Record<string, string> = {
      "user-agent": options.userAgent,
      accept: "*/*",
      "accept-encoding": "gzip, deflate, br",
      ...options.headers,
    };

    if (redirects === 0) {
      const cached = runtime.cache.get(options.url);
      if (cached?.etag) {
        requestHeaders["if-none-match"] = cached.etag;
      }
      if (cached?.lastModified) {
        requestHeaders["if-modified-since"] = cached.lastModified;
      }
    }

    const response = await requestOnce(
      destination.url,
      destination.addresses,
      requestHeaders,
      deadline,
      options.maxResponseBytes,
    );

    const status = response.status;

    if (REDIRECT_STATUSES.has(status)) {
      const location = response.headers.location;
      if (typeof location !== "string" || location.trim().length === 0) {
        throw permanentError(
          "http_status",
          `Redirect response ${status} from ${redactUrlForMessage(destination.url.toString())} has no Location header.`,
          { httpStatus: status },
        );
      }
      if (redirects >= options.maxRedirects) {
        throw permanentError(
          "too_many_redirects",
          `Request to ${redactUrlForMessage(options.url)} exceeded ${options.maxRedirects} redirects.`,
          { httpStatus: status },
        );
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, destination.url).toString();
      } catch {
        throw permanentError(
          "invalid_url",
          `Redirect from ${redactUrlForMessage(destination.url.toString())} pointed to an invalid URL.`,
          { httpStatus: status },
        );
      }
      currentUrl = nextUrl;
      redirects += 1;
      continue;
    }

    if (status === 304) {
      return {
        requestUrl: options.url,
        finalUrl: destination.url.toString(),
        status,
        contentType:
          typeof response.headers["content-type"] === "string"
            ? response.headers["content-type"]
            : null,
        etag: typeof response.headers.etag === "string" ? response.headers.etag : null,
        lastModified:
          typeof response.headers["last-modified"] === "string"
            ? response.headers["last-modified"]
            : null,
        body: Buffer.alloc(0),
      };
    }

    if (status < 200 || status >= 300) {
      const message = `Source ${redactUrlForMessage(destination.url.toString())} responded with HTTP ${status}.`;
      if (isTransientStatus(status)) {
        throw transientError("http_status", message, { httpStatus: status });
      }
      throw permanentError("http_status", message, { httpStatus: status });
    }

    return {
      requestUrl: options.url,
      finalUrl: destination.url.toString(),
      status,
      contentType:
        typeof response.headers["content-type"] === "string"
          ? response.headers["content-type"]
          : null,
      etag: typeof response.headers.etag === "string" ? response.headers.etag : null,
      lastModified:
        typeof response.headers["last-modified"] === "string"
          ? response.headers["last-modified"]
          : null,
      body: response.body,
    };
  }
}
