import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getMonitoringOverview } from "@stalcraft/core";
import { getDb, validateSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/**
 * Private owner-only monitoring overview: summary metrics, sources, monitor
 * schedules and latest runs. Authentication is enforced here (in addition to
 * the optimistic cookie check in `proxy.ts`) against PostgreSQL.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  try {
    const session = await validateSessionToken(token);
    if (!session) {
      return NextResponse.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }
    const overview = await getMonitoringOverview(getDb());
    return NextResponse.json(overview, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "monitoring_overview_error" }));
    return NextResponse.json({ error: "internal" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
