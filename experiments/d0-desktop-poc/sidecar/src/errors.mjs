/**
 * Application error type used across the D0a PoC sidecar.
 * The object shape is intentionally stable so it can be serialized over JSONL.
 */
export class AppError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details ?? undefined;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

/**
 * Maps unknown thrown values to a serializable AppError.
 * @param {unknown} error
 * @returns {AppError}
 */
export function toAppError(error) {
  if (error instanceof AppError) return error;
  if (error && typeof error === "object" && "code" in error) {
    const record = /** @type {{ code?: unknown, message?: unknown }} */ (error);
    const code = typeof record.code === "string" ? record.code : "INTERNAL_ERROR";
    const message = typeof record.message === "string" ? record.message : String(record.message);
    return new AppError(code, message);
  }
  return new AppError("INTERNAL_ERROR", error instanceof Error ? error.message : String(error));
}
