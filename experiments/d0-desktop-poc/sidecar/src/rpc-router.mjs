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
 * timeout. Unknown methods / invalid frames produce structured errors.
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
  /** @type {Array<{ id: string | number, method: string, params: unknown, bytes: number }>} */
  const queue = [];
  const activeIds = new Set();
  /** @type {Set<Promise<unknown>>} */
  const running = new Set();
  let inflight = 0;
  let queuedBytes = 0;
  let paused = false;
  let stopped = false;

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
    if (queue.length >= limits.maxQueue) {
      log("warn", "rpc_request_rejected", { id, method, code: "OVERLOADED" });
      sendError(
        id,
        new AppError(
          "OVERLOADED",
          `request queue is full (${limits.maxQueue} pending); retry later`,
          { queue: queue.length },
        ),
      );
      return;
    }
    queue.push({ id, method, params: params ?? {}, bytes });
    queuedBytes += bytes;
    updatePaused();
    pump();
  }

  function pump() {
    if (stopped) return;
    while (inflight < limits.maxInflight && queue.length > 0) {
      const item = queue.shift();
      queuedBytes -= item.bytes;
      updatePaused();
      start(item);
    }
    updatePaused();
  }

  function start(item) {
    inflight += 1;
    activeIds.add(item.id);
    const startedAt = performance.now();
    let settled = false;

    const finish = (response, level = "info", extra = {}) => {
      if (settled) return;
      settled = true;
      activeIds.delete(item.id);
      inflight -= 1;
      sendResponse(response);
      log(level, "rpc", {
        id: item.id,
        method: item.method,
        ok: response.ok,
        ...(response.ok ? {} : { code: response.error?.code }),
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
        ...extra,
      });
      pump();
    };

    const handler = handlers[item.method];
    if (typeof handler !== "function") {
      finish(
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
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      finish(
        {
          id: item.id,
          ok: false,
          error: errorPayload(
            new AppError(
              "REQUEST_TIMEOUT",
              `request ${item.method} timed out after ${limits.timeoutMs}ms`,
              { method: item.method, timeoutMs: limits.timeoutMs },
            ),
          ),
        },
        "warn",
      );
    }, limits.timeoutMs);

    const promise = Promise.resolve().then(() =>
      handler(item.params, { id: item.id, method: item.method }),
    );
    running.add(promise);
    promise.then(
      (result) => {
        clearTimeout(timer);
        finish({ id: item.id, ok: true, result: result === undefined ? null : result });
        running.delete(promise);
      },
      (error) => {
        clearTimeout(timer);
        const app = toAppError(error);
        finish(
          { id: item.id, ok: false, error: errorPayload(app) },
          app.code === "INTERNAL_ERROR" ? "error" : "warn",
        );
        running.delete(promise);
      },
    );
  }

  rl.on("line", handleLine);
  rl.on("error", (error) =>
    log("error", "stdin_error", { message: String(error?.message ?? error) }),
  );

  return {
    /** Stops reading new requests (already queued/in-flight requests continue). */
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
    /** Resolves when every queued, in-flight and timed-out-but-running handler has settled. */
    async drain() {
      // Wait until queue empties and all running promises settle.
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
      };
    },
  };
}
