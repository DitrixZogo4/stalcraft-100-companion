// Test-only preload hook: makes pg-boss stop() reject so shutdown error handling
// can be verified in a real worker process (used by the Docker Compose smoke test).
// The real stop() runs first so the injected failure does not leave pg-boss timers
// behind and the process can exit on its own with the non-zero exit code.
import { PgBoss } from "pg-boss";

const originalStop = PgBoss.prototype.stop;

PgBoss.prototype.stop = async function failPgBossStop(...args) {
  await originalStop.apply(this, args);
  throw new Error("simulated pg-boss stop failure");
};
