import { NextResponse } from "next/server";
import { getDb } from "@/lib/auth";

export const dynamic = "force-dynamic";

const DB_HEALTH_TIMEOUT_MS = 3_000;
const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

async function checkDatabase(): Promise<void> {
  const db = getDb();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.pool.query("select 1"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("health_db_timeout")), DB_HEALTH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Public health-check endpoint (no session required, explicitly allowed by
 * `apps/web/proxy.ts` via `PUBLIC_HEALTH_PATH`).
 *
 * It checks a real PostgreSQL connection with `SELECT 1` through the shared DB
 * client. Responses are intentionally minimal and neutral:
 *   - 200 `{ "status": "ok" }` when the database is reachable;
 *   - 503 `{ "status": "error" }` otherwise.
 * Database address/name, SQL, exception text, stack traces, server versions,
 * secrets and any other internal diagnostics are never exposed in the body,
 * headers or logs. `Cache-Control: no-store` prevents caching of health state.
 */
export async function GET(): Promise<NextResponse> {
  try {
    await checkDatabase();
    return NextResponse.json({ status: "ok" }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "health_check_failed" }));
    return NextResponse.json({ status: "error" }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
