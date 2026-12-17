export type SourceErrorCode =
  | "invalid_config"
  | "invalid_url"
  | "blocked_destination"
  | "dns_error"
  | "network_error"
  | "timeout"
  | "too_many_redirects"
  | "response_too_large"
  | "unsupported_content_encoding"
  | "unsupported_content_type"
  | "empty_response"
  | "http_status"
  | "invalid_feed"
  | "unsupported_adapter"
  | "manual_source";

export interface SourceAdapterErrorOptions {
  readonly transient: boolean;
  readonly httpStatus?: number;
  readonly cause?: unknown;
}

/**
 * Safe error raised by source adapters and the HTTP client.
 *
 * Messages never include credentials, query strings or raw response bodies:
 * callers receive a code, HTTP status (when relevant) and a redacted URL.
 */
export class SourceAdapterError extends Error {
  readonly code: SourceErrorCode;
  readonly transient: boolean;
  readonly httpStatus: number | undefined;

  constructor(code: SourceErrorCode, message: string, options: SourceAdapterErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SourceAdapterError";
    this.code = code;
    this.transient = options.transient;
    if (options.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
  }
}

export function isTransientSourceError(error: unknown): boolean {
  if (error instanceof SourceAdapterError) {
    return error.transient;
  }
  return true;
}

/**
 * Returns a URL safe for logs and error messages: scheme, host, port and path
 * only. Credentials, query parameters and fragments are dropped.
 */
export function redactUrlForMessage(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return "[invalid-url]";
  }
}

export function transientError(
  code: SourceErrorCode,
  message: string,
  options: Omit<SourceAdapterErrorOptions, "transient"> = {},
): SourceAdapterError {
  return new SourceAdapterError(code, message, { ...options, transient: true });
}

export function permanentError(
  code: SourceErrorCode,
  message: string,
  options: Omit<SourceAdapterErrorOptions, "transient"> = {},
): SourceAdapterError {
  return new SourceAdapterError(code, message, { ...options, transient: false });
}
