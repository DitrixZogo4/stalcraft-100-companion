import { AppError, toAppError } from "./errors.mjs";
import { logEvent } from "./logger.mjs";

/**
 * JSONL stdio RPC router (D0b hardened input/output framing).
 *
 * Framing: one JSON object per line on stdin/stdout, UTF-8, LF-terminated.
 * Request:  {"id": <string|number>, "method": "<name>", "params": {...}}
 * Response: {"id": ..., "ok": true, "result": ...}
 *           {"id": ..., "ok": false, "error": {"code","message","details"?}}
 *
 * Input framing is a bounded streaming splitter: bytes are counted before a
 * line is assembled. A line may contain at most maxRequestBytes UTF-8 bytes
 * excluding the terminating LF; as soon as the limit is crossed the partial
 * line is dropped (no unbounded buffer growth), one REQUEST_TOO_LARGE error is
 * emitted and the remainder of that oversized line is discarded up to the next
 * LF, after which normal framing resumes. A request without terminating LF is
 * never executed; at stdin EOF it produces INVALID_REQUEST (missing_lf).
 *
 * Limits: request/response 4 MiB, bounded queue and in-flight count with
 * backpressure (stdin is paused while too many bytes are queued), per-request
 * response deadline. Unknown methods / invalid frames produce structured errors.
 *
 * REQUEST_TIMEOUT semantics (response deadline, not cancellation):
 * - When the timeout fires the router sends exactly one REQUEST_TIMEOUT error
 *   response (details.cancelled = false) while the handler keeps running.
 * - A timed-out handler keeps its in-flight slot, active id and running entry
 *   until its promise really settles; queued requests start only when a slot is
 *   genuinely free, so real concurrency never exceeds maxInflight.
 * - Late results/errors are suppressed (at most one response per request; the
 *   router logs `rpc_late_settle` instead). There are no automatic retries.
 */
export const PROTOCOL_VERSION = 1;

export const DEFAULT_LIMITS = Object.freeze({
  maxRequestBytes: 4 * 1024 * 1024,
  maxResponseBytes: 4 * 1024 * 1024,
  maxQueue: 256,
  maxQueuedBytes: 8 * 1024 * 1024,
  maxInflight: 64,
  pauseBytes: 1024 * 1024,
  resumeBytes: 256 * 1024,
  timeoutMs: 10000,
});

/**
 * @typedef {{
 *   input: NodeJS.ReadableStream & { pause?: () => unknown, resume?: () => unknown },
 *   output: { write: (chunk: string) => unknown },
 *   handlers: Record<string, (params: any, meta: { id: string | number, method: string }) => unknown>,
 *   limits?: Partial<typeof DEFAULT_LIMITS>,
 *   logger?: ((level: string, event: string, fields?: Record<string, unknown>) => void) | null,
 *   onInputEnd?: () => void,
 * }} RouterOptions
 */

export function createRpcRouter({
  input,
  output,
  handlers,
  limits: limitOverrides = {},
  logger = logEvent,
  onInputEnd = null,
}) {
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs < 50)
    limits.timeoutMs = DEFAULT_LIMITS.timeoutMs;
  if (!Number.isSafeInteger(limits.maxQueuedBytes) || limits.maxQueuedBytes < 0)
    limits.maxQueuedBytes = DEFAULT_LIMITS.maxQueuedBytes;
  /** @type {Array<{ id: string | number, method: string, params: unknown, bytes: number }>} */
  const queue = [];
  const activeIds = new Set();
  const pendingIds = new Set();
  /** @type {Set<Promise<unknown>>} */
  const running = new Set();
  let inflight = 0;
  let timedOutPending = 0;
  let queuedBytes = 0;
  let paused = false;
  let stopped = false;
  let inputEnded = false;
  let pumping = false;

  // Streaming input state (bounded).
  /** @type {Buffer[]} */
  let parts = [];
  let lineBytes = 0;
  let discarding = false;
  /** @type {Buffer | null} */
  let carry = null;

  function log(level, event, fields) {
    if (logger) logger(level, event, fields);
  }

  function errorPayload(error) {
    const app = toAppError(error);
    return {
      code: app.code,
      message: app.message,
      ...(app.details === undefined ? {} : { details: app.details }),
    };
  }

  function sendResponse(response) {
    let text;
    try {
      text = JSON.stringify(response);
    } catch {
      text = JSON.stringify({
        id: response.id ?? null,
        ok: false,
        error: { code: "SERIALIZATION_ERROR", message: "response could not be serialized" },
      });
    }
    if (Buffer.byteLength(text, "utf8") > limits.maxResponseBytes) {
      text = JSON.stringify({
        id: response.id ?? null,
        ok: false,
        error: {
          code: "RESPONSE_TOO_LARGE",
          message: `response exceeds ${limits.maxResponseBytes} bytes`,
        },
      });
    }
    try {
      output.write(`${text}\n`);
    } catch {
      // parent gone; nothing useful left to do on stdout
    }
  }

  function sendError(id, error) {
    sendResponse({ id: id ?? null, ok: false, error: errorPayload(error) });
  }

  function flushCarrySoon() {
    queueMicrotask(() => {
      if (stopped || paused || !carry) return;
      const next = carry;
      carry = null;
      handleData(next);
    });
  }

  function updatePaused() {
    if (stopped) return;
    if (!paused && queuedBytes >= limits.pauseBytes && typeof input.pause === "function") {
      input.pause();
      paused = true;
    } else if (paused && queuedBytes <= limits.resumeBytes && typeof input.resume === "function") {
      input.resume();
      paused = false;
      if (carry) flushCarrySoon();
    }
  }

  function handleData(chunk) {
    if (stopped || inputEnded) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    let offset = 0;
    while (offset < buf.length) {
      if (paused) {
        const remaining = buf.subarray(offset);
        carry = carry && carry.length > 0 ? Buffer.concat([carry, remaining]) : remaining;
        return;
      }
      const lf = buf.indexOf(0x0a, offset);
      const end = lf === -1 ? buf.length : lf;
      const segLen = end - offset;
      if (discarding) {
        // Drop the rest of an oversized line without buffering it.
        if (lf !== -1) {
          discarding = false;
          parts = [];
          lineBytes = 0;
        }
      } else if (lineBytes + segLen > limits.maxRequestBytes) {
        const seenBytes = lineBytes + segLen;
        parts = [];
        lineBytes = 0;
        discarding = lf === -1;
        log("warn", "rpc_request_rejected", {
          code: "REQUEST_TOO_LARGE",
          bytes: seenBytes,
          limit: limits.maxRequestBytes,
        });
        sendError(
          null,
          new AppError(
            "REQUEST_TOO_LARGE",
            `request line is ${seenBytes} bytes; limit is ${limits.maxRequestBytes}`,
            { bytes: seenBytes, limit: limits.maxRequestBytes },
          ),
        );
      } else if (segLen > 0) {
        parts.push(buf.subarray(offset, end));
        lineBytes += segLen;
      }

      if (lf === -1) break;

      if (!discarding) {
        let lineBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes);
        const totalBytes = lineBytes;
        parts = [];
        lineBytes = 0;
        // Tolerate CRLF: strip one trailing CR before parsing (the CR still counted toward the limit).
        if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
          lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
        }
        handleLine(lineBuf.toString("utf8"), totalBytes);
      } else {
        discarding = false;
        parts = [];
        lineBytes = 0;
      }
      offset = lf + 1;
    }
  }

  function handleInputEnd() {
    if (inputEnded) return;
    inputEnded = true;
    if (paused) paused = false;
    const hasPartial = parts.length > 0 || lineBytes > 0 || (carry !== null && carry.length > 0);
    const partialBytes = lineBytes + (carry ? carry.length : 0);
    parts = [];
    lineBytes = 0;
    carry = null;
    const wasDiscarding = discarding;
    discarding = false;
    if (hasPartial && !wasDiscarding) {
      log("warn", "rpc_request_rejected", {
        code: "INVALID_REQUEST",
        reason: "missing_lf",
        bytes: partialBytes,
      });
      sendError(
        null,
        new AppError(
          "INVALID_REQUEST",
          "request line is missing the terminating LF; request was not executed",
          {
            reason: "missing_lf",
            bytes: partialBytes,
          },
        ),
      );
    }
    if (onInputEnd) onInputEnd();
  }

  function handleLine(line, knownBytes = null) {
    if (stopped) return;
    if (line.trim().length === 0) return;
    const bytes = knownBytes === null ? Buffer.byteLength(line, "utf8") : knownBytes;
    if (bytes > limits.maxRequestBytes) {
      log("warn", "rpc_request_rejected", { code: "REQUEST_TOO_LARGE", bytes });
      sendError(
        null,
        new AppError(
          "REQUEST_TOO_LARGE",
          `request line is ${bytes} bytes; limit is ${limits.maxRequestBytes}`,
          { bytes, limit: limits.maxRequestBytes },
        ),
      );
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      log("warn", "rpc_request_rejected", { code: "INVALID_JSON", bytes });
      sendError(null, new AppError("INVALID_JSON", "request line is not valid JSON"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      log("warn", "rpc_request_rejected", { code: "INVALID_REQUEST" });
      sendError(null, new AppError("INVALID_REQUEST", "request must be a JSON object"));
      return;
    }
    const { id, method, params } = parsed;
    const idValid =
      (typeof id === "string" && id.length > 0 && id.length <= 128) ||
      (typeof id === "number" && Number.isFinite(id));
    if (!idValid) {
      log("warn", "rpc_request_rejected", { code: "INVALID_REQUEST", reason: "id" });
      sendError(
        null,
        new AppError(
          "INVALID_REQUEST",
          "id must be a non-empty string (<=128 chars) or a finite number",
        ),
      );
      return;
    }
    if (typeof method !== "string" || method.length === 0 || method.length > 100) {
      sendError(
        id,
        new AppError("INVALID_REQUEST", "method must be a non-empty string (<=100 chars)"),
      );
      return;
    }
    if (
      params !== undefined &&
      params !== null &&
      (typeof params !== "object" || Array.isArray(params))
    ) {
      sendError(id, new AppError("INVALID_REQUEST", "params must be a JSON object when present"));
      return;
    }
    if (pendingIds.has(id)) {
      log("warn", "rpc_request_rejected", { id, method, code: "DUPLICATE_REQUEST_ID" });
      sendError(
        null,
        new AppError(
          "DUPLICATE_REQUEST_ID",
          "request id is already queued or running; ids must be unique among outstanding requests",
          { id },
        ),
      );
      return;
    }
    // A request that can start immediately consumes an in-flight slot and never
    // enters the queue. For queued requests enforce the item count and the hard
    // UTF-8 byte budget before reserving the id or storing params.
    const willQueue = pumping || inflight >= limits.maxInflight || queue.length > 0;
    if (
      willQueue &&
      (bytes > limits.maxQueuedBytes || queuedBytes > limits.maxQueuedBytes - bytes)
    ) {
      log("warn", "rpc_request_rejected", {
        id,
        method,
        code: "OVERLOADED",
        reason: "max_queued_bytes",
        queuedBytes,
        requestBytes: bytes,
        maxQueuedBytes: limits.maxQueuedBytes,
      });
      sendError(
        id,
        new AppError(
          "OVERLOADED",
          `request would exceed the queued byte budget (${limits.maxQueuedBytes} bytes); retry later`,
          {
            reason: "max_queued_bytes",
            queue: queue.length,
            queuedBytes,
            requestBytes: bytes,
            maxQueuedBytes: limits.maxQueuedBytes,
          },
        ),
      );
      return;
    }
    if (willQueue && queue.length >= limits.maxQueue) {
      log("warn", "rpc_request_rejected", { id, method, code: "OVERLOADED" });
      sendError(
        id,
        new AppError(
          "OVERLOADED",
          `request queue is full (${limits.maxQueue} pending); retry later`,
          { reason: "max_queue", queue: queue.length, maxQueue: limits.maxQueue },
        ),
      );
      return;
    }
    const item = { id, method, params: params ?? {}, bytes };
    if (!willQueue) {
      start(item);
      return;
    }
    pendingIds.add(id);
    queue.push(item);
    queuedBytes += bytes;
    updatePaused();
    pump();
  }

  function pump() {
    if (stopped || pumping) return;
    pumping = true;
    try {
      while (inflight < limits.maxInflight && queue.length > 0) {
        const item = queue.shift();
        queuedBytes -= item.bytes;
        start(item);
      }
    } finally {
      pumping = false;
      updatePaused();
    }
  }

  function start(item) {
    inflight += 1;
    activeIds.add(item.id);
    pendingIds.add(item.id);
    const startedAt = performance.now();
    /** @type {Promise<unknown> | null} */
    let promise = null;
    let responded = false;
    let released = false;
    let timedOut = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;

    const respond = (response, level = "info") => {
      if (responded) return false;
      responded = true;
      sendResponse(response);
      log(level, "rpc", {
        id: item.id,
        method: item.method,
        ok: response.ok,
        ...(response.ok ? {} : { code: response.error?.code }),
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      });
      return true;
    };

    const releaseSlot = () => {
      if (released) return;
      released = true;
      if (promise) running.delete(promise);
      activeIds.delete(item.id);
      pendingIds.delete(item.id);
      inflight -= 1;
      pump();
    };

    const handler = handlers[item.method];
    if (typeof handler !== "function") {
      respond(
        {
          id: item.id,
          ok: false,
          error: errorPayload(
            new AppError("METHOD_NOT_FOUND", `unknown method: ${item.method}`, {
              method: item.method,
            }),
          ),
        },
        "warn",
      );
      releaseSlot();
      return;
    }

    promise = Promise.resolve().then(() =>
      handler(item.params, { id: item.id, method: item.method }),
    );
    running.add(promise);

    timer = setTimeout(() => {
      timer = null;
      if (responded || released) return;
      timedOut = true;
      timedOutPending += 1;
      respond(
        {
          id: item.id,
          ok: false,
          error: errorPayload(
            new AppError(
              "REQUEST_TIMEOUT",
              `request ${item.method} exceeded the ${limits.timeoutMs}ms response deadline; it is NOT cancelled and may still complete (including writes)`,
              { method: item.method, timeoutMs: limits.timeoutMs, cancelled: false },
            ),
          ),
        },
        "warn",
      );
      log("warn", "rpc_timeout_pending", {
        id: item.id,
        method: item.method,
        timeoutMs: limits.timeoutMs,
        note: "handler still running; slot and active id retained until settlement",
      });
    }, limits.timeoutMs);

    const settle = (produceResponse) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const wasTimedOut = timedOut;
      produceResponse();
      if (wasTimedOut) {
        timedOutPending = Math.max(0, timedOutPending - 1);
        log("info", "rpc_late_settle", {
          id: item.id,
          method: item.method,
          durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
          responseSent: false,
          action: "slot_released_without_retry",
        });
      }
      releaseSlot();
    };

    promise.then(
      (result) =>
        settle(() =>
          respond({ id: item.id, ok: true, result: result === undefined ? null : result }),
        ),
      (error) => {
        const app = toAppError(error);
        settle(() =>
          respond(
            { id: item.id, ok: false, error: errorPayload(app) },
            app.code === "INTERNAL_ERROR" ? "error" : "warn",
          ),
        );
      },
    );
  }

  input.on("data", handleData);
  input.on("end", handleInputEnd);
  input.on("error", (error) =>
    log("error", "stdin_error", { message: String(error?.message ?? error) }),
  );

  return {
    /** Stops reading new requests (queued requests are rejected; running handlers finish). */
    stop() {
      if (stopped) return;
      stopped = true;
      if (typeof input.pause === "function") {
        try {
          input.pause();
        } catch {
          // ignore
        }
      }
      const dropped = queue.splice(0, queue.length);
      queuedBytes = 0;
      for (const item of dropped) {
        pendingIds.delete(item.id);
        sendError(
          item.id,
          new AppError("SHUTTING_DOWN", "sidecar is shutting down; queued request was not started"),
        );
      }
      paused = false;
    },
    /** Resolves when every queued request was handled and every started handler has settled. */
    async drain() {
      for (;;) {
        if (queue.length === 0 && running.size === 0) return;
        if (running.size > 0) await Promise.allSettled([...running]);
        else await new Promise((resolve) => setImmediate(resolve));
      }
    },
    stats() {
      return {
        inflight,
        activeIds: activeIds.size,
        queued: queue.length,
        queuedBytes,
        paused,
        running: running.size,
        timedOutPending,
      };
    },
  };
}
