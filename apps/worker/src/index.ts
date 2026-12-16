/**
 * Background worker entrypoint (skeleton only).
 * Queue (pg-boss), source monitoring and other jobs will be added in later stage 1+ tasks.
 */
const startedAt = new Date().toISOString();

console.log(
  JSON.stringify({
    service: "stalcraft-worker",
    event: "startup",
    startedAt,
  }),
);

// Keep the skeleton worker process alive so the container stays up until
// T-108 adds pg-boss workers. Handles SIGTERM/SIGINT for graceful container stop.
const keepAlive = setInterval(() => {}, 60_000);

function shutdown(signal: NodeJS.Signals): void {
  clearInterval(keepAlive);
  console.log(
    JSON.stringify({
      service: "stalcraft-worker",
      event: "shutdown",
      signal,
      stoppedAt: new Date().toISOString(),
    }),
  );
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
