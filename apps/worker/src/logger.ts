export type LogLevel = "info" | "warn" | "error";

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  service?: string;
  sink?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

/**
 * Structured JSON logger for the worker. Callers must pass only safe fields
 * (never DATABASE_URL, credentials, tokens or raw job payloads). Error values
 * must be passed through `sanitizeErrorMessage` before logging.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const service = options.service ?? "stalcraft-worker";
  const now = options.now ?? (() => new Date());
  const sink =
    options.sink ??
    ((line: string, level: LogLevel) => {
      if (level === "error") {
        console.error(line);
      } else {
        console.log(line);
      }
    });

  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    const record: Record<string, unknown> = {
      service,
      event,
      timestamp: now().toISOString(),
      ...fields,
    };
    sink(JSON.stringify(record), level);
  };

  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}
