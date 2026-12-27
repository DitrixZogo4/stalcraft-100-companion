import http from "node:http";
import https from "node:https";
import { Transform, type Readable } from "node:stream";
import { permanentError, redactUrlForMessage, transientError } from "./errors.ts";
import { createPinnedLookup, resolveValidatedDestination } from "./ssrf.ts";
import type { AdapterRuntime, DnsAddress } from "./types.ts";

export interface HttpGetStreamOptions {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxRedirects: number;
  readonly rateLimitPerMinute: number;
  readonly userAgent: string;
  readonly runtime: AdapterRuntime;
}

export interface HttpGetStreamResult {
  readonly requestUrl: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** A byte-limited readable stream. The caller must consume or destroy it. */
  readonly body: Readable;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

type OpenResult =
  | { readonly kind: "redirect"; readonly status: number; readonly location: string }
  | {
      readonly kind: "stream";
      readonly status: number;
      readonly contentType: string | null;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly body: Readable;
    };

function openStreamOnce(
  url: URL,
  addresses: readonly DnsAddress[],
  headers: Readonly<Record<string, string>>,
  deadline: number,
  maxResponseBytes: number,
  userAgent: string,
): Promise<OpenResult> {
  return new Promise<OpenResult>((resolve, reject) => {
    const redacted = redactUrlForMessage(url.toString());
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(transientError("timeout", `Request to ${redacted} timed out.`));
      return;
    }

    let settled = false;
    let response: http.IncomingMessage | undefined;
    let stream: Transform | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const transport = url.protocol === "https:" ? https : http;

    const clearTimer = (): void => {
      clearTimeout(timer);
      timer = undefined;
    };

    const failBeforeHeaders = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimer();
      reject(error);
    };

    const request = transport.request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": userAgent,
          accept: "*/*",
          "accept-encoding": "identity",
          ...headers,
        },
        lookup: createPinnedLookup(addresses) as unknown as http.RequestOptions["lookup"],
        agent: false,
      },
      (incoming) => {
        response = incoming;
        const status = incoming.statusCode ?? 0;

        if (REDIRECT_STATUSES.has(status)) {
          const location = incoming.headers.location;
          if (typeof location !== "string" || location.trim().length === 0) {
            failBeforeHeaders(
              permanentError(
                "http_status",
                `Redirect response ${status} from ${redacted} has no Location header.`,
                { httpStatus: status },
              ),
            );
            incoming.destroy();
            return;
          }
          settled = true;
          clearTimer();
          incoming.destroy();
          resolve({ kind: "redirect", status, location });
          return;
        }

        if (status < 200 || status >= 300) {
          const message = `Source ${redacted} responded with HTTP ${status}.`;
          failBeforeHeaders(
            isTransientStatus(status)
              ? transientError("http_status", message, { httpStatus: status })
              : permanentError("http_status", message, { httpStatus: status }),
          );
          incoming.destroy();
          return;
        }

        const encoding = String(incoming.headers["content-encoding"] ?? "")
          .trim()
          .toLowerCase();
        if (encoding !== "" && encoding !== "identity") {
          failBeforeHeaders(
            permanentError(
              "unsupported_content_encoding",
              `Response from ${redacted} uses unsupported content-encoding "${encoding.slice(0, 32)}".`,
            ),
          );
          incoming.destroy();
          return;
        }

        let receivedBytes = 0;
        stream = new Transform({
          transform(chunk: Buffer | string, _encoding, callback) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            receivedBytes += buffer.byteLength;
            if (receivedBytes > maxResponseBytes) {
              callback(
                permanentError(
                  "response_too_large",
                  `Response from ${redacted} exceeded the ${maxResponseBytes} byte limit.`,
                ),
              );
              incoming.destroy();
              return;
            }
            callback(null, buffer);
          },
        });

        stream.on("end", clearTimer);
        stream.on("close", clearTimer);
        stream.on("error", clearTimer);
        incoming.on("aborted", () => {
          stream?.destroy(
            transientError("network_error", `Connection to ${redacted} was aborted.`),
          );
        });
        incoming.on("error", (error: unknown) => {
          stream?.destroy(
            transientError("network_error", `Failed to read response from ${redacted}.`, {
              cause: error,
            }),
          );
        });

        incoming.pipe(stream);
        settled = true;
        resolve({
          kind: "stream",
          status,
          contentType:
            typeof incoming.headers["content-type"] === "string"
              ? incoming.headers["content-type"]
              : null,
          etag: typeof incoming.headers.etag === "string" ? incoming.headers.etag : null,
          lastModified:
            typeof incoming.headers["last-modified"] === "string"
              ? incoming.headers["last-modified"]
              : null,
          body: stream,
        });
      },
    );

    timer = setTimeout(() => {
      const error = transientError(
        "timeout",
        `Request to ${redacted} timed out after the configured limit.`,
      );
      request.destroy();
      if (stream) {
        stream.destroy(error);
      } else {
        failBeforeHeaders(error);
        response?.destroy();
      }
    }, remaining);

    request.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) {
        if (stream && !stream.destroyed) {
          stream.destroy(
            transientError(
              "network_error",
              `Network error while fetching ${redacted}${error.code ? ` (${error.code})` : ""}.`,
              { cause: error },
            ),
          );
        }
        return;
      }
      failBeforeHeaders(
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
 * Performs an SSRF-safe HTTP GET and returns a bounded stream instead of
 * materializing the response body. Useful for large, pinned repository
 * archives. The total deadline and byte cap remain active until consumption
 * ends; redirect destinations are independently validated and DNS-pinned.
 */
export async function httpGetStream(options: HttpGetStreamOptions): Promise<HttpGetStreamResult> {
  const deadline = Date.now() + options.timeoutMs;
  let currentUrl = options.url;
  let redirects = 0;

  for (;;) {
    const destination = await resolveValidatedDestination(currentUrl, {
      allowPrivateNetwork: options.runtime.http.allowPrivateNetwork,
      ...(options.runtime.lookup ? { lookup: options.runtime.lookup } : {}),
    });
    await options.runtime.rateLimiter.acquire(destination.url.host, options.rateLimitPerMinute);

    const result = await openStreamOnce(
      destination.url,
      destination.addresses,
      options.headers,
      deadline,
      options.maxResponseBytes,
      options.userAgent,
    );

    if (result.kind === "stream") {
      return {
        requestUrl: options.url,
        finalUrl: destination.url.toString(),
        status: result.status,
        contentType: result.contentType,
        etag: result.etag,
        lastModified: result.lastModified,
        body: result.body,
      };
    }

    if (redirects >= options.maxRedirects) {
      throw permanentError(
        "too_many_redirects",
        `Request to ${redactUrlForMessage(options.url)} exceeded ${options.maxRedirects} redirects.`,
        { httpStatus: result.status },
      );
    }

    try {
      currentUrl = new URL(result.location, destination.url).toString();
    } catch {
      throw permanentError(
        "invalid_url",
        `Redirect from ${redactUrlForMessage(destination.url.toString())} pointed to an invalid URL.`,
        { httpStatus: result.status },
      );
    }
    redirects += 1;
  }
}
