import readline from "node:readline";
import { AppError, toAppError } from "./errors.mjs";
import { logEvent } from "./logger.mjs";

/**
 * JSONL stdio RPC router.
 *
 * Framing: one JSON object per line on stdin/stdout, UTF-8.
 * Request:  {"id": <string|number>, "method": "<name>", "params": {...}}
 * Response: {"id": ..., "ok": true, "result": ...}
 *           {"id": ..., "ok": false, "error": {"code","message","details"?}}
 *
 * Limits: request/response 4 MiB, bounded queue and in-flight count with
 * backpressure (stdin is paused while too many bytes are queued), per-request
 * response deadline. Unknown methods / invalid frames produce structured errors.
 *
 * REQUEST_TIMEOUT semantics (important):
 * - The timeout is a *response deadline*, not a cancellation. When it fires the
 *   router sends exactly one REQUEST_TIMEOUT error response to the caller
 *   (details.cancelled = false), while the handler keeps running.
 * - A timed-out handler keeps its in-flight slot, its active request id and its
 *   `running` entry until its promise actually settles. The next queued request
 *   is not started until then, so real concurrency never exceeds maxInflight,
 *   even after a burst of timeouts.
 * - A late result/error from a timed-out handler is suppressed (at most one
 *   response per request; the router logs `rpc_late_settle` instead). There are
 *   no automatic retries: a timed-out write can still commit later, so callers
 *   must not blindly retry non-idempotent operations.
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
 * }} RouterOptions
 */

export function createRpcRouter({
  input,
  output,
  handlers,
  limits: limitOverrides = {},
  logger = logEvent,
}) {
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  if (!Number.isInteger(limits.timeoutMs) || limits.timeoutMs < 50)
    limits.timeoutMs = DEFAULT_LIMITS.timeoutMs;
  if (!Number.isSafeInteger(limits.maxQueuedBytes) || limits.maxQueuedBytes < 0)
    limits.maxQueuedBytes = DEFAULT_LIMITS.maxQueuedBytes;
  /** @type {Array<{ id: string | number, method: string, params: unknown, bytes: number }>} */
  const queue = [];
  /** Ids of handlers currently running (including timed-out handlers that have not settled). */
  const activeIds = new Set();
  /** Ids of queued + active requests; an id stays reserved until its handler really settles. */
  const pendingIds = new Set();
  /** @type {Set<Promise<unknown>>} */
  const running = new Set();
  /** Started handlers whose promise has not settled yet (timed-out handlers included). */
  let inflight = 0;
  /** Handlers that already received a REQUEST_TIMEOUT response but are still running. */
  let timedOutPending = 0;
  let queuedBytes = 0;
  let paused = false;
  let stopped = false;
  let pumping = false;

  const rl = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });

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

  function updatePaused() {
    if (stopped) return;
    if (!paused && queuedBytes >= limits.pauseBytes && typeof rl.pause === "function") {
      rl.pause();
      paused = true;
    } else if (paused && queuedBytes <= limits.resumeBytes && typeof rl.resume === "function") {
      rl.resume();
      paused = false;
    }
  }

  function handleLine(rawLine) {
    if (stopped) return;
    const line = typeof rawLine === "string" ? rawLine : String(rawLine);
    if (line.trim().length === 0) return;
    const bytes = Buffer.byteLength(line, "utf8");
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
      log("warn", "rpc_request_rejected", { code: "INVALID_JSON" });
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
    // An id stays reserved while its request is queued or running, including
    // after a timeout. A duplicate id is rejected without touching the original
    // request (id=null response, so it cannot be mistaken for the original's reply).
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
    // A request that can start immediately consumes an in-flight slot and
    // never enters the queue. For queued requests, enforce both the item count
    // and the hard UTF-8 byte budget before reserving the id or storing params.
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

    // Sends at most one response per request; later calls are ignored.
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

    // Real slot release happens exactly once, when the handler promise settles.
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
      // Only the response is sent here. The slot, active id and running entry
      // stay occupied until the handler promise settles.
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
      // No-op when the timeout already answered; suppresses late responses.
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

  rl.on("line", handleLine);
  rl.on("error", (error) =>
    log("error", "stdin_error", { message: String(error?.message ?? error) }),
  );

  return {
    /** Stops reading new requests (already queued requests are rejected; running handlers finish). */
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        rl.close();
      } catch {
        // already closed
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
      if (paused && typeof rl.resume === "function") {
        paused = false;
        try {
          rl.resume();
        } catch {
          // ignore
        }
      }
    },
    /** Resolves when every queued request was handled and every started handler (including timed-out ones) has settled. */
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
