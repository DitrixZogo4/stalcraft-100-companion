/**
 * Minimal stderr-only structured logger. stdout is reserved for the JSONL
 * protocol, so every diagnostic goes to stderr as one JSON object per line.
 * Request/response payloads are never logged.
 */
export function logEvent(level, event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // stderr closed: nothing else we can do
  }
}
