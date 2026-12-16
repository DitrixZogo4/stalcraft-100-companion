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
