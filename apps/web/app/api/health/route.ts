import { NextResponse } from "next/server";
import { checkDatabaseHealth } from "@stalcraft/db/client";
import { loadRootEnv } from "@/lib/auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/**
 * Public health-check endpoint (no session required, explicitly allowed by
 * `apps/web/proxy.ts` via `PUBLIC_HEALTH_PATH`).
 *
 * It performs a bounded real PostgreSQL check (`SELECT 1`) on a dedicated
 * short-lived connection with pg-native timeouts (`connectionTimeoutMillis`,
 * server-side `statement_timeout`, `query_timeout` + forced `client.end()` at
 * the overall deadline). A timeout cancels/destroys the connection instead of
 * leaving an orphaned pending query or occupying the shared pool.
 *
 * Responses are intentionally minimal and neutral:
 *   - 200 `{ "status": "ok" }` when the database is reachable;
 *   - 503 `{ "status": "error" }` on error or timeout.
 * Database address/name, SQL, exception text, stack traces, server versions,
 * secrets and any other internal diagnostics are never exposed in the body,
 * headers or logs. `Cache-Control: no-store` prevents caching of health state.
 */
export async function GET(): Promise<NextResponse> {
  try {
    loadRootEnv();
    await checkDatabaseHealth();
    return NextResponse.json({ status: "ok" }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "health_check_failed" }));
    return NextResponse.json({ status: "error" }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
